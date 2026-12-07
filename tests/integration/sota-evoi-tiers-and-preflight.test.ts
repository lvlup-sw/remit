/**
 * End-to-end integration tests for SOTA Priorities 2, 3, 4a, 4b, and 5 through real dispatch and CLI calls.
 * Exercises `analyze-design`, symmetry tier enforcement (`fork` against `recommended`), `validate-plan`,
 * `verify-claim`, and `[AUTHORITATIVE DECISION OVERRIDE]` packet synthesis against a real store and git repo.
 * @oracle-sources: ../../src/verbs/analyze/handler.ts, ../../src/verbs/preflight/validate-plan.ts, ../../src/verbs/preflight/verify-claim.ts, ../../src/verbs/prepare/packet-synthesis.ts, ../../.remit/invariants.md
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildCli, runCli } from '../../src/adapters/cli/cli.js';
import { invokeContractAction } from '../../src/contract/cli/generated-client.js';
import { RemitCapsuleV1Schema, type RemitCapsuleV1 } from '../../src/contract/capsule/remit-capsule.js';
import { deriveLocalOperatorIdentity } from '../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../src/dispatch/core/dispatch.js';
import { EventStore } from '../../src/events/store.js';
import { toEnvelope } from '../../src/format.js';
import { dispatch as testgen } from '../../src/testgen/contract/operations.js';
import { qualifiedVersions } from '../../src/testgen/contract/targets.js';
import { AnalyzeDesignDataSchema, type AnalyzeDesignData } from '../../src/verbs/analyze/schemas.js';
import { FORK_DIVERGENCE_THRESHOLD } from '../../src/verbs/analyze/evoi-ranker.js';
import {
  AUTHORITATIVE_DECISION_OVERRIDE_HEADER,
  MAX_RAW_RATIONALE_BYTES,
} from '../../src/verbs/prepare/packet-synthesis.js';
import { PreparedCapsuleReceiptData, type PreparedCapsuleReceipt } from '../../src/verbs/prepare/schemas.js';
import {
  ValidatePlanOutputSchema,
  VerifyClaimOutputSchema,
  type ValidatePlanOutput,
  type VerifyClaimOutput,
} from '../../src/verbs/preflight/schemas.js';
import { computeGitBlobDigest } from '../../src/verbs/preflight/verify-claim.js';
import { SettlementReceiptData } from '../../src/verbs/settle/schemas.js';
import { createInMemoryResolver } from '../../src/workflow/capabilities/resolver.js';
import { rmrfAsync } from '../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../helpers/capsule/prepared-authority.js';
import { scopedRepository, type ScopedRepository } from '../helpers/scoped-repository.js';

const FULL_CAPS = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'admission:issue-gate-evidence'] as const;
const INTEGRATION_BRANCH = 'feat/sota-integration';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) {
    await close();
  }
});

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function createHarness(extraFiles: Record<string, string> = {}): Promise<{
  readonly stateDir: string;
  readonly store: EventStore;
  readonly repo: ScopedRepository;
  readonly ctx: DispatchContext;
}> {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'sota-e2e-state-'));
  cleanup.push(() => rmrfAsync(stateDir));

  const store = new EventStore(stateDir);
  await store.initialize();
  cleanup.push(() => store.close());

  const repo = await scopedRepository({
    integrationBranch: INTEGRATION_BRANCH,
    files: {
      'package.json': JSON.stringify({
        name: 'sota-e2e-fixture',
        private: true,
        scripts: {
          test: 'vitest run',
          'test:files': 'node verify.cjs',
          'test:run': 'node verify.cjs',
          lint: 'node verify.cjs',
          typecheck: 'node verify.cjs',
        },
      }),
      '.remit.yml': [
        'verification:',
        '  tests:',
        '    globs:',
        '      - "tests/**/*.test.ts"',
        '    probe:',
        '      command: "node verify.cjs"',
        '      files: as-arguments',
        '      failureExitCodes: [1]',
        '  staticAnalysis:',
        '    lint: "node verify.cjs"',
        '  integration:',
        '    command: "node verify.cjs"',
        '    failureExitCodes: [1]',
      ].join('\n'),
      'verify.cjs': 'process.exit(0);\n',
      'src/profile.ts': [
        "import { readFile } from 'node:fs/promises';",
        "export type ProfileStatus = 'active' | 'suspended' | 'archived';",
        'export interface ProfilePatch {',
        '  displayName?: string;',
        '  role?: string;',
        '}',
        'export async function updateProfile(patch: ProfilePatch, limit: number): Promise<unknown> {',
        '  void readFile;',
        '  return { patch, limit };',
        '}',
      ].join('\n'),
      'src/badge.ts': 'export function formatBadge(count: number): string { return count >= 100 ? "99+" : String(count); }\n',
      'src/sibling.ts': 'export function siblingHelper(): string { return "ok"; }\n',
      'docs/profile-mockup.html': [
        '<form id="profile-form">',
        '  <input name="displayName" required />',
        '  <button type="button" id="archiveBtn">Archive Account</button>',
        '</form>',
      ].join('\n'),
      ...extraFiles,
    },
  });
  cleanup.push(() => rmrfAsync(repo.root));

  const ctx: DispatchContext = {
    stateDir,
    eventStore: store,
    enableTelemetry: false,
    cwd: repo.checkout,
    callerIdentity: deriveLocalOperatorIdentity(stateDir),
    capabilityResolver: createInMemoryResolver([...FULL_CAPS]),
  };

  return { stateDir, store, repo, ctx };
}

async function runCliJson(
  ctx: DispatchContext,
  argv: readonly string[],
): Promise<{ readonly exitCode: number; readonly envelope: Record<string, unknown> }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const prevExitCode = process.exitCode;
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
    stdoutChunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  });
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown): boolean => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  });
  try {
    const program = buildCli(ctx);
    await runCli(program, ['node', 'remit', ...argv, '--json']);
    const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
    const rawStdout = stdoutChunks.join('').trim();
    const envelope = JSON.parse(rawStdout) as Record<string, unknown>;
    return { exitCode, envelope };
  } finally {
    process.exitCode = prevExitCode;
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

async function writeCheckoutFile(repo: ScopedRepository, relPath: string, content: string): Promise<void> {
  const absPath = path.join(repo.checkout, relPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, content, 'utf8');
}

function buildEmittedPropertyTest(
  request: Record<string, unknown>,
): string {
  const result = testgen('generate_property_tests', {
    ...request,
    framework: 'vitest',
    frameworkVersion: qualifiedVersions.vitest[0],
    target: { path: 'tests/badge.test.ts', bindingModule: 'src/badge-binding.ts' },
  });
  if (!result.ok) {
    throw new Error(`testgen failed: ${JSON.stringify(result)}`);
  }
  const lines = result.patch.split('\n');
  const hunkStart = lines.findIndex((line) => line.startsWith('@@'));
  return `${lines
    .slice(hunkStart + 1)
    .filter((line) => line.startsWith('+'))
    .map((line) => line.slice(1))
    .join('\n')}\n`;
}

describe('SOTA Priorities 2, 3, 4a, 4b, and 5 integration', () => {
  it('P2: analyze-design extracts all 4 lenses, prunes settled design precedents, classifies fork tiers, and selects diverse top-K via submodular EVOI', async () => {
    const priorFeature = 'prior-profile';
    const priorDesign = [
      '# Prior Profile Patch Contract',
      '## Design & Rationale',
      '### DR-1: Profile service contract',
      'Support profile endpoint updates in the service.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify({
        version: 1,
        requirements: ['DR-1'],
        tasks: [
          task('T-prior', {
            title: 'Implement profile patch preservation',
            implements: ['DR-1'],
            files: ['src/profile.ts'],
            testFiles: ['tests/profile-prior.test.ts'],
            riskTier: 'low',
            boundaryTouching: false,
          }),
        ],
        decisions: [
          {
            id: 'D-prior-patch',
            question: 'During an update or patch operation, must unmentioned sibling fields remain preserved unchanged?',
            default: 'Preserve all unmentioned sibling fields verbatim.',
            status: 'answered',
            answer: 'Always preserve all unmentioned sibling fields verbatim during update or patch.',
            tier: 'recommended',
            appliesTo: ['DR-1'],
            round: 1,
          },
        ],
      }, null, 2),
      '```',
      '',
    ].join('\n');
    const { store, repo, ctx } = await createHarness({ 'docs/prior-profile.md': priorDesign });

    const priorPrep = await invokeContractAction(
      'prepare',
      {
        featureId: priorFeature,
        repoRoot: repo.checkout,
        intent: {
          mode: 'bootstrap',
          workflowType: 'feature',
          baseRef: repo.integrationBranch,
          designRef: 'docs/prior-profile.md',
          approval: {
            decision: 'approved',
            designDigest: sha256Hex(priorDesign),
            verificationProfileDigest: approvedProfileDigest(repo.checkout),
          },
        },
      },
      ctx,
    );
    expect(priorPrep.success, JSON.stringify(priorPrep.error)).toBe(true);
    const priorReceipt = PreparedCapsuleReceiptData.parse(priorPrep.data);

    const priorWt = await repo.worktreeFor('T-prior', {
      'src/profile.ts': [
        "import { readFile } from 'node:fs/promises';",
        "export type ProfileStatus = 'active' | 'suspended' | 'archived';",
        'export interface ProfilePatch {',
        '  displayName?: string;',
        '  role?: string;',
        '}',
        'export async function updateProfile(patch: ProfilePatch, limit: number): Promise<unknown> {',
        '  void readFile;',
        '  return { patch, limit };',
        '}',
        'export const preserved = true;',
      ].join('\n'),
    });
    await repo.land('T-prior');
    const priorSettle = await invokeContractAction(
      'settle',
      {
        featureId: priorFeature,
        capsuleVersion: priorReceipt.capsuleVersion,
        batchId: 'b-prior',
        claims: [
          {
            taskId: 'T-prior',
            fields: { worktreePath: priorWt },
            evidence: [],
          },
        ],
      },
      ctx,
    );
    expect(priorSettle.success, JSON.stringify(priorSettle.error)).toBe(true);
    const settledReceipt = SettlementReceiptData.parse(priorSettle.data);
    expect(settledReceipt.acceptedTasks, JSON.stringify(settledReceipt)).toEqual(['T-prior']);

    const designRead = await invokeContractAction('design', { current: true, path: 'src/profile.ts' }, ctx);
    expect(designRead.success, JSON.stringify(designRead.error)).toBe(true);

    const draftDesign = [
      '# Profile Query, Sorting, and Patch v2',
      '',
      'The profile endpoint supports filtering, sorting with ties, pagination with limit up to 50, retry idempotency, and patching profile fields.',
      'The UI displays loading and error states while fetching records.',
      '',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify({
        version: 1,
        requirements: ['DR-1', 'DR-2'],
        tasks: [
          task('T-query', {
            title: 'Filter, sort, and paginate profile list',
            implements: ['DR-1'],
            files: ['src/profile.ts'],
            testFiles: ['tests/profile-query.test.ts'],
            riskTier: 'medium',
            boundaryTouching: true,
          }),
          task('T-audit', {
            title: 'Patch and persist profile updates',
            implements: ['DR-2'],
            files: ['src/profile.ts'],
            testFiles: [],
            riskTier: 'high',
            boundaryTouching: true,
          }),
        ],
      }, null, 2),
      '```',
      '',
    ].join('\n');
    await writeCheckoutFile(repo, 'docs/profile-v2.md', draftDesign);

    const streamSnapshotBeforeAnalyze = await Promise.all(
      store.listStreams().map(async (id) => [id, await store.query(id)] as const),
    );
    const { exitCode, envelope } = await runCliJson(ctx, [
      'analyze-design',
      '--artifact-path', 'docs/profile-v2.md',
      '--mockup-paths', JSON.stringify(['docs/profile-mockup.html']),
      '--target-paths', JSON.stringify(['src/profile.ts']),
      '--repo-root', repo.checkout,
      '--budget-k', '8',
    ]);
    expect(exitCode).toBe(0);
    expect(envelope.success).toBe(true);

    const analysis = AnalyzeDesignDataSchema.parse(envelope.data) as AnalyzeDesignData;
    expect(analysis.modelUsed).toBe(false);
    expect(analysis.counts.byLens.boundary).toBeGreaterThan(0);
    expect(analysis.counts.byLens.frame).toBeGreaterThan(0);
    expect(analysis.counts.byLens['cross-artifact']).toBeGreaterThan(0);
    expect(analysis.counts.byLens.constructive).toBeGreaterThan(0);

    expect(analysis.settledPrecedents.some((p) => p.reference === `${priorFeature}#D-prior-patch@1`)).toBe(true);
    expect(
      analysis.pruned.some(
        (p) => p.reason === 'settled-precedent' && p.evidence === `${priorFeature}#D-prior-patch@1`,
      ),
    ).toBe(true);

    expect(analysis.counts.forks).toBeGreaterThan(0);
    expect(analysis.counts.recommended).toBeGreaterThan(0);
    for (const card of analysis.candidates) {
      if (card.tier === 'fork') {
        expect(card.priorDivergence).toBeGreaterThanOrEqual(FORK_DIVERGENCE_THRESHOLD);
      } else {
        expect(card.priorDivergence).toBeLessThan(FORK_DIVERGENCE_THRESHOLD);
      }
    }

    expect(analysis.candidates.length).toBe(8);
    expect(analysis.omittedCount).toBeGreaterThan(0);
    const coveredTargets = new Set(analysis.candidates.flatMap((c) => c.appliesTo));
    expect(coveredTargets.has('T-query')).toBe(true);
    expect(coveredTargets.has('T-audit')).toBe(true);
    const streamSnapshotAfterAnalyze = await Promise.all(
      store.listStreams().map(async (id) => [id, await store.query(id)] as const),
    );
    expect(streamSnapshotAfterAnalyze).toEqual(streamSnapshotBeforeAnalyze);
  });

  it('P3: refuses blanket approval on tier fork in both validate-plan and prepare while allowing recommended approval and answered fork', async () => {
    const { store, repo, ctx } = await createHarness();
    const featureId = 'feat-fork-tiers';

    const buildTierDraft = (forkStatus: 'approved' | 'answered', forkAnswer?: string): string => [
      '# Badge Display Specification',
      '## Design & Rationale',
      '### DR-1: Badge overflow threshold',
      'Render badge count cleanly for counts 0 through 200.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify({
        version: 1,
        requirements: ['DR-1'],
        tasks: [
          task('T-badge', {
            title: 'Format badge text',
            implements: ['DR-1'],
            files: ['src/badge.ts'],
            testFiles: ['tests/badge.test.ts'],
            riskTier: 'medium',
            boundaryTouching: true,
          }),
        ],
        decisions: [
          {
            id: 'D-rec-type',
            question: 'Return a structured string rather than throwing on 0?',
            default: 'Return "0" string for count 0.',
            status: 'approved',
            tier: 'recommended',
            appliesTo: ['DR-1'],
            round: 1,
          },
          {
            id: 'D-fork-cap',
            question: 'At what threshold must badge overflow show 99+?',
            default: 'Show 999+ above 999.',
            status: forkStatus,
            ...(forkAnswer === undefined ? {} : { answer: forkAnswer }),
            tier: 'fork',
            contrast: {
              input: 100,
              optionA: 'Show "99+" when count >= 100',
              optionB: 'Show "100" up to 999',
              frame: 'Counts 0..99 render identically as digits',
            },
            appliesTo: ['DR-1'],
            round: 1,
          },
        ],
      }, null, 2),
      '```',
      '',
    ].join('\n');

    const refusedText = buildTierDraft('approved');
    await writeCheckoutFile(repo, 'docs/fork-refused.md', refusedText);

    const validateRefused = await invokeContractAction(
      'validate_plan',
      { repoRoot: repo.checkout, designRef: 'docs/fork-refused.md' },
      ctx,
    );
    expect(validateRefused.success).toBe(true);
    const valOut = ValidatePlanOutputSchema.parse(validateRefused.data) as ValidatePlanOutput;
    expect(valOut.valid).toBe(false);
    expect(
      valOut.issues.some(
        (issue) =>
          issue.code === 'INVALID_DECISION_STRUCTURE' &&
          issue.unitId === 'D-fork-cap' &&
          issue.message.includes('fork'),
      ),
    ).toBe(true);
    expect(valOut.issues.some((issue) => issue.unitId === 'D-rec-type')).toBe(false);

    const prepareRefused = await invokeContractAction(
      'prepare',
      {
        featureId,
        repoRoot: repo.checkout,
        intent: {
          mode: 'bootstrap',
          workflowType: 'feature',
          baseRef: repo.integrationBranch,
          designRef: 'docs/fork-refused.md',
          approval: {
            decision: 'approved',
            designDigest: sha256Hex(refusedText),
            verificationProfileDigest: approvedProfileDigest(repo.checkout),
          },
        },
      },
      ctx,
    );
    expect(prepareRefused.success).toBe(false);
    expect(prepareRefused.error?.code).toBe('PLAN_UNSOUND');
    const findings = (prepareRefused.error as { planFindings?: Array<{ decisionIds?: string[]; code: string }> })
      .planFindings;
    expect(findings?.some((f) => f.code === 'INVALID_DECISION_STRUCTURE' && f.decisionIds?.includes('D-fork-cap'))).toBe(
      true,
    );
    expect(await store.query(featureId)).toEqual([]);

    const answeredText = buildTierDraft('answered', 'Cap at 99+ when count >= 100.');
    await writeCheckoutFile(repo, 'docs/fork-answered.md', answeredText);

    const validateOk = await invokeContractAction(
      'validate_plan',
      { repoRoot: repo.checkout, designRef: 'docs/fork-answered.md' },
      ctx,
    );
    expect(validateOk.success).toBe(true);
    const okOut = ValidatePlanOutputSchema.parse(validateOk.data) as ValidatePlanOutput;
    expect(okOut.valid).toBe(true);
    expect(okOut.issues).toEqual([]);
    expect(okOut.computedApprovalDigest).toBe(sha256Hex(answeredText));
    expect(okOut.verificationProfileDigest).toBe(approvedProfileDigest(repo.checkout));

    const prepareOk = await invokeContractAction(
      'prepare',
      {
        featureId,
        repoRoot: repo.checkout,
        intent: {
          mode: 'bootstrap',
          workflowType: 'feature',
          baseRef: repo.integrationBranch,
          designRef: 'docs/fork-answered.md',
          approval: {
            decision: 'approved',
            designDigest: okOut.computedApprovalDigest!,
            verificationProfileDigest: okOut.verificationProfileDigest!,
          },
        },
      },
      ctx,
    );
    expect(prepareOk.success, JSON.stringify(prepareOk.error)).toBe(true);
    const prepared = PreparedCapsuleReceiptData.parse(prepareOk.data);
    expect(prepared.decisions?.approved).toBe(1);
    expect(prepared.decisions?.answered).toBe(1);
  });

  it('P4a: validate-plan catches Markdown fence bleed (> 4096 bytes), invalid CheckDomain limits, and missing testFiles with 0 ledger events', async () => {
    const { store, repo, ctx } = await createHarness();
    const streamsBefore = await Promise.all(
      store.listStreams().map(async (id) => [id, await store.query(id)] as const),
    );

    const oversizedPlanPayload = JSON.stringify(
      {
        version: 1,
        requirements: ['DR-1'],
        tasks: [
          task('T-popover', {
            title: 'Implement event popover',
            implements: ['DR-1'],
            files: ['src/profile.ts'],
            testFiles: ['tests/popover.test.ts'],
            instructions: 'Preserve keyboard focus and popover dismissal invariants. '.repeat(90).trim(),
          }),
        ],
      },
      null,
      2,
    );
    expect(Buffer.byteLength(oversizedPlanPayload, 'utf8')).toBeGreaterThan(MAX_RAW_RATIONALE_BYTES);

    const bleedingDraft = [
      '# Event Popover Specification',
      '## Design & Rationale',
      '### DR-1: Event Popover Dismissal',
      'Clicking outside the popover dismisses it cleanly.',
      '```remit-plan-v1',
      oversizedPlanPayload,
      '```',
      '',
    ].join('\n');
    await writeCheckoutFile(repo, 'docs/bleeding.md', bleedingDraft);

    const bleedCli = await runCliJson(ctx, [
      'validate-plan',
      '--repo-root', repo.checkout,
      '--design-ref', 'docs/bleeding.md',
    ]);
    expect(bleedCli.exitCode).toBe(0);
    expect(bleedCli.envelope.success).toBe(true);
    const bleedOut = ValidatePlanOutputSchema.parse(bleedCli.envelope.data) as ValidatePlanOutput;
    expect(bleedOut.valid).toBe(false);
    const bleedIssue = bleedOut.issues.find((i) => i.code === 'PLAN_FENCE_BLEEDS_INTO_RATIONALE');
    expect(bleedIssue).toBeDefined();
    expect(bleedIssue?.unitId).toBe('DR-1');
    expect(bleedIssue?.fix).toContain('## Tasks');
    const dr1Span = bleedOut.byteSpans.find((s) => s.kind === 'requirement' && s.id === 'DR-1');
    expect(dr1Span?.overlapsPlan).toBe(true);
    expect(dr1Span?.bytes).toBeGreaterThan(MAX_RAW_RATIONALE_BYTES);

    const invalidDomainAndTestGlobs = [
      '# Domain and TestFiles Validation',
      '## Design & Rationale',
      '### DR-1: Bounded string check',
      'Validate bounded input strings.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify(
        {
          version: 1,
          requirements: [
            {
              id: 'DR-1',
              check: {
                kind: 'testgen',
                domain: {
                  input: { kind: 'integer', min: '20', max: '10' },
                  expected: { kind: 'boolean' },
                },
                cases: [{ input: '15', expected: true }],
              },
            },
          ],
          tasks: [
            task('T-bad-glob', {
              title: 'Task with non-test file in testFiles',
              implements: ['DR-1'],
              files: ['src/sibling.ts'],
              testFiles: ['src/not-a-test.ts'],
              riskTier: 'medium',
              boundaryTouching: false,
            }),
          ],
        },
        null,
        2,
      ),
      '```',
      '',
    ].join('\n');
    await writeCheckoutFile(repo, 'docs/invalid-domain-tests.md', invalidDomainAndTestGlobs);

    const domainRes = await invokeContractAction(
      'validate_plan',
      { repoRoot: repo.checkout, designRef: 'docs/invalid-domain-tests.md' },
      ctx,
    );
    expect(domainRes.success).toBe(true);
    const domainOut = ValidatePlanOutputSchema.parse(domainRes.data) as ValidatePlanOutput;
    expect(domainOut.valid).toBe(false);
    expect(domainOut.issues.some((i) => i.code === 'INVALID_REQUIREMENT_CHECK' && i.unitId === 'DR-1')).toBe(true);
    expect(
      domainOut.issues.some(
        (i) => i.code === 'INVALID_TEST_FILE' && i.unitId === 'T-bad-glob' && i.path === 'src/not-a-test.ts',
      ),
    ).toBe(true);

    const missingHighRiskTests = [
      '# Missing TestFiles Validation',
      '## Design & Rationale',
      '### DR-1: High-risk requirement',
      'Require test files on high-risk tasks.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify(
        {
          version: 1,
          requirements: ['DR-1'],
          tasks: [
            task('T-high-no-tests', {
              title: 'High-risk task missing testFiles',
              implements: ['DR-1'],
              files: ['src/profile.ts'],
              testFiles: [],
              riskTier: 'high',
              boundaryTouching: true,
            }),
          ],
        },
        null,
        2,
      ),
      '```',
      '',
    ].join('\n');
    await writeCheckoutFile(repo, 'docs/missing-test-files.md', missingHighRiskTests);

    const missingRes = await invokeContractAction(
      'validate_plan',
      { repoRoot: repo.checkout, designRef: 'docs/missing-test-files.md' },
      ctx,
    );
    expect(missingRes.success).toBe(true);
    const missingOut = ValidatePlanOutputSchema.parse(missingRes.data) as ValidatePlanOutput;
    expect(missingOut.valid).toBe(false);
    expect(
      missingOut.issues.some(
        (i) => i.code === 'INVALID_DESIGN_RECORD' && i.message.includes('High-risk tasks require test files'),
      ),
    ).toBe(true);
    const streamsAfter = await Promise.all(
      store.listStreams().map(async (id) => [id, await store.query(id)] as const),
    );
    expect(streamsAfter).toEqual(streamsBefore);
  });

  it('P4b & P5: prepared task packets inline [AUTHORITATIVE DECISION OVERRIDE] on target requirements, and verify-claim catches tampered cases + vacuous checks locally with 0 ledger writes before passing once fixed', async () => {
    const { store, repo, ctx } = await createHarness();
    const featureId = 'feat-p4b-p5';

    const badgeDomain = {
      input: { kind: 'integer', min: '0', max: '200' },
      expected: { kind: 'string', alphabet: '0123456789+', minLength: 1, maxLength: 3 },
    };
    const approvedCases = [
      { input: '0', expected: '0' },
      { input: '1', expected: '1' },
      { input: '99', expected: '99' },
      { input: '100', expected: '99+' },
      { input: '199', expected: '99+' },
      { input: '200', expected: '99+' },
    ];

    const dr1Prose = 'Format badge counts. Stale prose previously suggested showing 999+ at overflow.';
    const dr2Prose = 'Sibling helper stays independent of badge formatting.';
    const designText = [
      '# Badge Overflow and Sibling Helper',
      '## Design & Rationale',
      '### DR-1: Badge overflow display',
      dr1Prose,
      '### DR-2: Sibling helper behavior',
      dr2Prose,
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify(
        {
          version: 1,
          requirements: ['DR-1', 'DR-2'],
          tasks: [
            task('T-badge', {
              title: 'Implement badge formatter',
              implements: ['DR-1'],
              files: ['src/badge.ts'],
              testFiles: ['tests/badge.test.ts'],
              riskTier: 'medium',
              boundaryTouching: true,
            }),
            task('T-sibling', {
              title: 'Implement sibling helper',
              implements: ['DR-2'],
              files: ['src/sibling.ts'],
              testFiles: ['tests/sibling.test.ts'],
              riskTier: 'low',
              boundaryTouching: false,
            }),
          ],
          decisions: [
            {
              id: 'D-badge-cap',
              question: 'What is the badge overflow threshold?',
              default: 'Cap at 999+ above 999.',
              status: 'answered',
              answer: 'Cap at 99+ above 99.',
              tier: 'fork',
              contrast: {
                input: 100,
                optionA: 'Render "99+" when count >= 100',
                optionB: 'Render "100" up to 999',
                frame: 'Badge overflow display threshold',
              },
              appliesTo: ['DR-1'],
              round: 1,
              check: {
                kind: 'testgen',
                domain: badgeDomain,
                cases: approvedCases,
              },
            },
          ],
        },
        null,
        2,
      ),
      '```',
      '',
    ].join('\n');
    await writeCheckoutFile(repo, 'docs/p5-design.md', designText);

    const prepRes = await invokeContractAction(
      'prepare',
      {
        featureId,
        repoRoot: repo.checkout,
        intent: {
          mode: 'bootstrap',
          workflowType: 'feature',
          baseRef: repo.integrationBranch,
          designRef: 'docs/p5-design.md',
          approval: {
            decision: 'approved',
            designDigest: sha256Hex(designText),
            verificationProfileDigest: approvedProfileDigest(repo.checkout),
          },
        },
      },
      ctx,
    );
    expect(prepRes.success, JSON.stringify(prepRes.error)).toBe(true);
    const prepared: PreparedCapsuleReceipt = PreparedCapsuleReceiptData.parse(prepRes.data);
    const capsule: RemitCapsuleV1 = RemitCapsuleV1Schema.parse(prepared.capsule);

    const detailRes = await invokeContractAction(
      'read_prepared_capsule',
      { streamId: featureId, capsuleVersion: prepared.capsuleVersion },
      ctx,
    );
    expect(detailRes.success, JSON.stringify(detailRes.error)).toBe(true);

    const tBadgeKnowledge = capsule.graph.tasks.find((t) => t.taskId === 'T-badge')?.taskContext?.boundKnowledge;
    const tSiblingKnowledge = capsule.graph.tasks.find((t) => t.taskId === 'T-sibling')?.taskContext?.boundKnowledge;
    expect(tBadgeKnowledge?.rationale).toHaveLength(1);
    expect(tSiblingKnowledge?.rationale).toHaveLength(1);

    const dr1Statement = tBadgeKnowledge!.rationale[0]!.statement;
    expect(dr1Statement).toContain(dr1Prose);
    expect(dr1Statement).toContain(AUTHORITATIVE_DECISION_OVERRIDE_HEADER);
    expect(dr1Statement).toContain('Decision D-badge-cap (answered, tier=fork)');
    expect(dr1Statement).toContain('Authoritative ruling: Cap at 99+ above 99.');
    expect(dr1Statement).toContain('Supersedes prior default: Cap at 999+ above 999.');
    expect(dr1Statement).toContain('Contrast table (input -> expected | frame):');
    expect(dr1Statement).toContain('("100" -> "99+" | Badge overflow display threshold)');

    const dr2Statement = tSiblingKnowledge!.rationale[0]!.statement;
    expect(dr2Statement).toContain(dr2Prose);
    expect(dr2Statement).not.toContain(AUTHORITATIVE_DECISION_OVERRIDE_HEADER);

    const boundRequest = tBadgeKnowledge!.checks![0]!.request;
    const validEmittedTest = buildEmittedPropertyTest(boundRequest);
    const tamperedCasesOnly = validEmittedTest.replace('\\"expected\\":\\"99+\\"', '\\"expected\\":\\"100\\"');
    expect(tamperedCasesOnly).not.toBe(validEmittedTest);
    const tamperedAndVacuousTest = `${tamperedCasesOnly}\nit.skip('vacuous skip', () => { expect(true).toBe(true); });\n`;

    const workerTree = await repo.worktreeFor('T-badge', {
      'src/badge.ts': 'export function formatBadge(count: number): string { return count >= 100 ? "99+" : String(count); }\n',
      'tests/badge.test.ts': tamperedAndVacuousTest,
    });
    const probeArgv = ['node', 'verify.cjs', 'tests/badge.test.ts'];
    const eventsBeforeVerify = await store.query(featureId);

    const badVerify = await invokeContractAction(
      'verify_claim',
      {
        featureId,
        capsuleVersion: prepared.capsuleVersion,
        taskId: 'T-badge',
        worktreePath: workerTree,
        changedFiles: ['src/badge.ts', 'tests/badge.test.ts'],
        claim: {
          fields: { worktreePath: workerTree },
          evidence: [],
          baseRuns: [
            {
              decisionId: 'D-badge-cap',
              baseCommit: repo.baseCommit,
              testBlob: computeGitBlobDigest(tamperedAndVacuousTest),
              argv: probeArgv,
              exitCode: 1,
              output: 'AssertionError: expected "99+"',
              baseFailureKind: 'assertion-failed',
            },
          ],
        },
      },
      ctx,
    );
    expect(badVerify.success, JSON.stringify(badVerify.error)).toBe(true);
    const badOut = VerifyClaimOutputSchema.parse(toEnvelope(badVerify).data) as VerifyClaimOutput;
    expect(badOut.passed).toBe(false);
    expect(badOut.checks.checkTablesOk).toBe(false);
    expect(badOut.checks.perturbationOk).toBe(false);
    expect(badOut.issues.some((i) => i.code === 'CHECK_TABLE_MISMATCH' && i.unitId === 'D-badge-cap')).toBe(true);
    expect(badOut.issues.some((i) => i.code === 'TAUTOLOGICAL_TEST' && i.unitId === 'D-badge-cap')).toBe(true);
    expect(await store.query(featureId)).toEqual(eventsBeforeVerify);

    await repo.commitIn('T-badge', { 'tests/badge.test.ts': validEmittedTest });
    const fixedClaim = {
      fields: { worktreePath: workerTree },
      evidence: [],
      baseRuns: [
        {
          decisionId: 'D-badge-cap',
          baseCommit: repo.baseCommit,
          testBlob: computeGitBlobDigest(validEmittedTest),
          argv: probeArgv,
          exitCode: 1,
          output: 'AssertionError: expected "99+"',
          baseFailureKind: 'assertion-failed',
          perturbation: {
            totalCases: approvedCases.length,
            killedCases: approvedCases.length,
            passed: true,
          },
        },
      ],
    };

    const goodCli = await runCliJson(ctx, [
      'verify-claim',
      '-f', featureId,
      '--capsule-version', String(prepared.capsuleVersion),
      '-t', 'T-badge',
      '--worktree-path', workerTree,
      '--changed-files', JSON.stringify(['src/badge.ts', 'tests/badge.test.ts']),
      '--claim', JSON.stringify(fixedClaim),
    ]);
    expect(goodCli.exitCode).toBe(0);
    expect(goodCli.envelope.success).toBe(true);
    const goodOut = VerifyClaimOutputSchema.parse(goodCli.envelope.data) as VerifyClaimOutput;
    expect(goodOut.passed).toBe(true);
    expect(goodOut.issues).toEqual([]);
    expect(goodOut.checks).toEqual({
      scopeOk: true,
      contractsOk: true,
      checkTablesOk: true,
      baseRunsOk: true,
      perturbationOk: true,
    });
    expect(goodOut.perturbationSummaries).toEqual([
      {
        unitKind: 'decision',
        unitId: 'D-badge-cap',
        totalCases: approvedCases.length,
        killedCases: approvedCases.length,
        passed: true,
      },
    ]);
    expect(await store.query(featureId)).toEqual(eventsBeforeVerify);
  });
});
