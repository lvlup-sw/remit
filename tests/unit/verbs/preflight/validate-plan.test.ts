/**
 * Stateless pre-approval design validator (`validate-plan`, P4a).
 * @oracle-sources: ../../../../src/verbs/preflight/validate-plan.ts, ../../../../.remit/invariants.md
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { contentDigest } from '../../../../src/contract/capsule/capsule-digest.js';
import {
  handleValidatePlan,
  validatePlanBytes,
  ValidatePlanOutputSchema,
  type ValidatePlanOutput,
} from '../../../../src/verbs/preflight/validate-plan.js';
import { rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';
import { nodeTestProfile } from '../../../helpers/verification-profile.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rmrfAsync(tempDirs.pop()!);
  }
});

function baseTask(patch: Record<string, unknown> = {}) {
  return {
    id: 'T-01',
    title: 'Implement truncation',
    implements: ['DR-1'],
    blockedBy: [],
    files: ['src/truncate.ts'],
    testFiles: ['tests/truncate.test.ts'],
    riskTier: 'medium',
    boundaryTouching: false,
    testLayer: 'unit',
    acceptance: ['Strings longer than 140 chars truncate to 140 chars with ellipsis.'],
    instructions: 'Implement deterministic truncation.',
    parallelizable: false,
    ...patch,
  };
}

function buildDesign(options: {
  readonly closingHeading?: string;
  readonly dr1Prose?: string;
  readonly requirements?: readonly unknown[];
  readonly tasks?: readonly unknown[];
  readonly decisions?: readonly unknown[];
} = {}): string {
  const plan = {
    version: 1,
    requirements: options.requirements ?? ['DR-1'],
    tasks: options.tasks ?? [baseTask()],
    ...(options.decisions === undefined ? {} : { decisions: options.decisions }),
  };
  const closing = options.closingHeading === undefined ? '' : `${options.closingHeading}\n`;
  return [
    '## Design & Rationale',
    '### DR-1: Truncation rule',
    options.dr1Prose ?? 'Truncate strings cleanly at 140 characters.',
    `${closing}\`\`\`remit-plan-v1`,
    JSON.stringify(plan, null, 2),
    '```',
    '',
  ].join('\n');
}

describe('stateless pre-approval validator (validate-plan, P4a)', () => {
  /** A route file with brackets in its name is an exact path, not a pattern. */
  it('ValidatePlan_ABracketedRouteFile_IsAnExactPath', () => {
    const draft = buildDesign({ tasks: [baseTask({ files: ['src/routes/[id].ts'] })] });
    const result = validatePlanBytes(Buffer.from(draft, 'utf8'), 'draft.md');
    expect(result.issues.filter((issue) => issue.code === 'FILE_ENTRY_NOT_EXACT')).toEqual([]);
  });

  /** A directory or a pattern in files or testFiles fails before approval, and the repair states what each list changes. */
  it('ValidatePlan_ADirectoryOrPatternEntry_FailsBeforeApproval', async () => {
    const draft = buildDesign({ tasks: [baseTask({ files: ['src/feature/', 'src/kept.ts'], testFiles: ['tests/**/*.test.ts'] })] });
    const result = validatePlanBytes(Buffer.from(draft, 'utf8'), 'draft.md');
    const found = result.issues.filter((issue) => issue.code === 'FILE_ENTRY_NOT_EXACT');
    expect(found.map((issue) => issue.path)).toEqual(['src/feature/', 'tests/**/*.test.ts']);
    expect(found[0]?.message).toContain('a directory');
    expect(found[1]?.message).toContain('a pattern');
    expect(found[0]?.fix).toContain('Only files decides which parallel tasks overlap');
    expect(result.valid).toBe(false);

    const repoRoot = await mkdtemp(path.join(tmpdir(), 'validate-plan-dir-'));
    tempDirs.push(repoRoot);
    await mkdir(path.join(repoRoot, 'src', 'feature'), { recursive: true });
    await writeFile(path.join(repoRoot, 'src', 'kept.ts'), 'export {};\n');
    await writeFile(path.join(repoRoot, 'draft.md'), buildDesign({ tasks: [baseTask({ files: ['src/feature', 'src/kept.ts'] })] }));
    const handled = await handleValidatePlan({ repoRoot, designRef: 'draft.md' }, repoRoot);
    const data = handled.data as { issues: { code: string; path?: string }[] };
    expect(data.issues.filter((issue) => issue.code === 'FILE_ENTRY_NOT_EXACT').map((issue) => issue.path)).toEqual(['src/feature']);
  });

  /** A task that lists more than 64 files, or more than 64 testFiles, fails before approval. */
  it('ValidatePlan_ATaskOverTheFileCap_FailsBeforeApproval', () => {
    const over = Array.from({ length: 65 }, (_item, index) => `src/file-${index}.ts`);
    const tooMany = validatePlanBytes(Buffer.from(buildDesign({ tasks: [baseTask({ files: over })] }), 'utf8'), 'draft.md');
    expect(tooMany.valid).toBe(false);
    expect(tooMany.issues).toContainEqual(expect.objectContaining({
      code: 'TASK_FILE_CAP',
      unitId: 'T-01',
      severity: 'error',
    }));
    expect(tooMany.issues.find((issue) => issue.code === 'TASK_FILE_CAP')?.message).toContain('65');
    expect(tooMany.issues.find((issue) => issue.code === 'TASK_FILE_CAP')?.fix).toContain('testFiles');

    const tests = over.map((file) => file.replace('src/', 'tests/'));
    const atCap = validatePlanBytes(Buffer.from(buildDesign({
      tasks: [baseTask({ files: over.slice(0, 64), testFiles: tests.slice(0, 64) })],
    }), 'utf8'), 'draft.md');
    expect(atCap.issues.filter((issue) => issue.code === 'TASK_FILE_CAP')).toEqual([]);

    const tooManyTests = validatePlanBytes(Buffer.from(buildDesign({
      tasks: [baseTask({ files: over.slice(0, 1), testFiles: tests })],
    }), 'utf8'), 'draft.md');
    expect(tooManyTests.issues.find((issue) => issue.code === 'TASK_FILE_CAP')?.message).toContain('65 paths in testFiles');
  });

  it('validates a conformant draft and computes exact approval and profile digests without writing events', async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), 'validate-plan-ok-'));
    tempDirs.push(repoRoot);
    await writeFile(path.join(repoRoot, 'package.json'), JSON.stringify({
      name: 'validate-plan-fixture',
      scripts: { test: 'vitest run', 'test:files': 'vitest run' },
      devDependencies: { vitest: '^3.2.7' },
    }));
    const design = buildDesign({
      closingHeading: '## Tasks',
      requirements: [
        {
          id: 'DR-1',
          check: {
            kind: 'testgen',
            domain: {
              input: { kind: 'integer', min: '0', max: '100' },
              expected: { kind: 'boolean' },
            },
            cases: [
              { input: '0', expected: false },
              { input: '1', expected: false },
              { input: '99', expected: false },
              { input: '100', expected: true },
            ],
          },
        },
      ],
      decisions: [
        {
          id: 'D-cap',
          question: 'Cap at 100?',
          default: 'Cap at 100.',
          status: 'answered',
          answer: 'Cap at 100 inclusive.',
          tier: 'fork',
          contrast: {
            input: '100',
            optionA: 'True at 100',
            optionB: 'False at 100',
            frame: 'Upper threshold inclusivity',
          },
          appliesTo: ['DR-1'],
          round: 1,
        },
      ],
    });
    await writeFile(path.join(repoRoot, 'draft.md'), design);

    const result = await handleValidatePlan({ repoRoot, designRef: 'draft.md' }, repoRoot);
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    const data = ValidatePlanOutputSchema.parse(result.data) as ValidatePlanOutput;
    expect(data.valid).toBe(true);
    expect(data.issues).toEqual([]);
    expect(data.computedApprovalDigest).toBe(createHash('sha256').update(design, 'utf8').digest('hex'));
    expect(data.verificationProfileDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(data.byteSpans.map((s) => `${s.kind}:${s.id}`)).toEqual([
      'plan:remit-plan-v1',
      'requirement:DR-1',
      'task:T-01',
      'decision:D-cap',
    ]);
  });

  it('catches fenced remit-plan-v1 blocks bleeding into the last DR section 4096-byte rationale span', () => {
    const bleeding = buildDesign({
      closingHeading: undefined,
      tasks: [baseTask({ instructions: 'Detailed steps. '.repeat(250).trim() })],
    });
    const output = validatePlanBytes(Buffer.from(bleeding, 'utf8'), 'draft.md');
    expect(output.valid).toBe(false);
    const bleedIssue = output.issues.find((i) => i.code === 'PLAN_FENCE_BLEEDS_INTO_RATIONALE');
    expect(bleedIssue).toBeDefined();
    expect(bleedIssue?.unitId).toBe('DR-1');
    expect(bleedIssue?.fix).toContain('## Tasks');
    expect(output.byteSpans.find((s) => s.kind === 'requirement' && s.id === 'DR-1')?.overlapsPlan).toBe(true);
  });

  it('catches oversized DR rationale prose even when a closing heading is present', () => {
    const oversized = buildDesign({
      closingHeading: '## Tasks',
      dr1Prose: 'a'.repeat(4100),
    });
    const output = validatePlanBytes(Buffer.from(oversized, 'utf8'), 'draft.md');
    expect(output.valid).toBe(false);
    expect(output.issues.some((i) => i.code === 'RATIONALE_EXCEEDS_BYTE_LIMIT' && i.unitId === 'DR-1')).toBe(true);
  });

  it('catches tier: fork blanket approval, CheckDomain limit violations, and uncovered boundary limits', () => {
    const invalidDraft = buildDesign({
      closingHeading: '## Tasks',
      requirements: [
        {
          id: 'DR-1',
          check: {
            kind: 'testgen',
            domain: {
              input: { kind: 'integer', min: '0', max: '100' },
              expected: { kind: 'boolean' },
            },
            cases: [
              { input: '0', expected: false },
              { input: '100', expected: true },
            ],
          },
        },
      ],
      decisions: [
        {
          id: 'D-fork',
          question: 'Strict or lenient?',
          default: 'Strict.',
          status: 'approved',
          tier: 'fork',
          appliesTo: ['DR-1'],
          round: 1,
        },
        {
          id: 'D-nested',
          question: 'Deep domain?',
          default: 'Shallow.',
          status: 'approved',
          appliesTo: ['DR-1'],
          round: 1,
          check: {
            kind: 'testgen',
            domain: {
              input: {
                kind: 'nullable',
                value: {
                  kind: 'nullable',
                  value: {
                    kind: 'nullable',
                    value: {
                      kind: 'nullable',
                      value: {
                        kind: 'nullable',
                        value: {
                          kind: 'nullable',
                          value: { kind: 'nullable', value: { kind: 'boolean' } },
                        },
                      },
                    },
                  },
                },
              },
              expected: { kind: 'boolean' },
            },
            cases: [
              { input: true, expected: true },
              { input: false, expected: false },
            ],
          },
        },
      ],
    });

    const output = validatePlanBytes(Buffer.from(invalidDraft, 'utf8'), 'draft.md');
    expect(output.valid).toBe(false);
    expect(output.issues.some((i) => i.unitId === 'D-fork' && i.fix.includes('answered'))).toBe(true);
    expect(output.issues.some((i) => i.unitId === 'D-nested' && i.message.includes('nesting'))).toBe(true);
    const boundaryIssue = output.issues.find((i) => i.unitId === 'DR-1' && i.message.includes('Uncovered boundary limits'));
    expect(boundaryIssue).toBeDefined();
    expect(boundaryIssue?.fix).toContain('input="1"');
    expect(boundaryIssue?.fix).toContain('input="99"');
  });

  it('validates declared task testFiles against .remit.yml verification profile globs', async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), 'validate-plan-profile-'));
    tempDirs.push(repoRoot);
    await writeFile(path.join(repoRoot, 'package.json'), JSON.stringify({
      name: 'validate-plan-profile',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '^3.2.7' },
    }));
    await writeFile(
      path.join(repoRoot, '.remit.yml'),
      [
        'verification:',
        '  tests:',
        '    globs:',
        '      - "tests/unit/**/*.test.ts"',
        '    probe:',
        '      command: "npx vitest run"',
        '      files: as-arguments',
      ].join('\n'),
    );

    const badTestFileDraft = buildDesign({
      closingHeading: '## Tasks',
      tasks: [baseTask({ testFiles: ['src/not-a-test.ts'] })],
    });
    await writeFile(path.join(repoRoot, 'bad.md'), badTestFileDraft);

    const res = await handleValidatePlan({ repoRoot, designRef: 'bad.md' }, repoRoot);
    expect(res.success).toBe(true);
    const out = ValidatePlanOutputSchema.parse(res.data);
    expect(out.valid).toBe(false);
    expect(out.issues.some((i) => i.code === 'INVALID_TEST_FILE' && i.path === 'src/not-a-test.ts')).toBe(true);

    const profile = nodeTestProfile();
    profile.tests.probe.globs = ['tests/unit/**/*.test.ts'];
    expect(contentDigest(profile)).toMatch(/^[0-9a-f]{64}$/);
    const probeMismatch = validatePlanBytes(
      Buffer.from(buildDesign({ closingHeading: '## Tasks', tasks: [baseTask({ testFiles: ['tests/other.test.ts'] })] }), 'utf8'),
      'probe.md',
      { verificationProfile: profile },
    );
    expect(probeMismatch.valid).toBe(false);
    expect(probeMismatch.issues.some((i) => i.code === 'TEST_FILE_NOT_IN_PROBE_GLOBS')).toBe(true);
  });
});
