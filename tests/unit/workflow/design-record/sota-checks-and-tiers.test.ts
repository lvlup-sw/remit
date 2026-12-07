/**
 * Requirement checks (P1a), expanded CheckDomain ceilings, boundaryLengths, metamorphic specs,
 * boundary-coverage enforcement (P1c), and epistemic symmetry tiers with contrastive frames (P3).
 * @oracle-sources: ../../../../src/workflow/design-record/validate.ts, ../../../../.remit/invariants.md
 */
import { describe, expect, it } from 'vitest';
import {
  boundaryCoverageProblems,
  checkDomainProblem,
  CheckDomainSchema,
  checkTestgenRequest,
  enforceBoundaryCoverage,
  requirementCheckProblems,
  uncoveredCheckLimits,
  unitCheckProblems,
  unitCheckTestgenRequest,
  type CheckDomain,
  type RequirementCheck,
  type TestgenDecisionCheck,
} from '../../../../src/workflow/design-record/decision-check.js';
import { readDesignRecord } from '../../../../src/workflow/design-record/read.js';
import {
  DesignDecisionSchema,
  requirementReachesTask,
  unitReachesTask,
  type DesignRecordSnapshot,
} from '../../../../src/workflow/design-record/schema.js';
import { validateDesignRecord } from '../../../../src/workflow/design-record/validate.js';

const baseTask = {
  id: 'T-01',
  title: 'Truncate summary',
  implements: ['DR-1'],
  blockedBy: [],
  files: ['src/summary.ts'],
  testFiles: ['tests/unit/summary.test.ts'],
  riskTier: 'medium',
  boundaryTouching: false,
  testLayer: 'unit',
  acceptance: ['Summaries longer than 140 chars are truncated.'],
  instructions: 'Implement deterministic truncation.',
  parallelizable: false,
};

function makePlanSource(options: {
  readonly requirements?: readonly unknown[];
  readonly decisions?: readonly unknown[];
  readonly tasks?: readonly unknown[];
  readonly headings?: string;
} = {}): string {
  const plan = {
    version: 1,
    requirements: options.requirements ?? ['DR-1'],
    tasks: options.tasks ?? [baseTask],
    ...(options.decisions === undefined ? {} : { decisions: options.decisions }),
  };
  const headings = options.headings ?? '### DR-1: Summary truncation';
  return `## Design & Rationale\n${headings}\n## Tasks\n\`\`\`remit-plan-v1\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;
}

function readTyped(source: string): DesignRecordSnapshot {
  const result = readDesignRecord(Buffer.from(source, 'utf8'), 'plan.md');
  if (result.kind !== 'typed') throw new Error(`Expected typed plan, got: ${JSON.stringify(result)}`);
  return result.snapshot;
}

describe('checked requirements (P1a)', () => {
  it('accepts requirement test and testgen checks and validates them identically to decisions', () => {
    const reqCheck: RequirementCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'integer', min: '0', max: '10' },
        expected: { kind: 'boolean' },
      },
      cases: [
        { input: '0', expected: false },
        { input: '10', expected: true },
      ],
    };
    const snapshot = readTyped(makePlanSource({
      requirements: [
        { id: 'DR-1', check: reqCheck },
        { id: 'DR-2', supersedes: ['prior#DR-1@1'], check: { kind: 'test', path: 'tests/unit/export.test.ts' } },
      ],
      tasks: [
        baseTask,
        { ...baseTask, id: 'T-02', implements: ['DR-2'], files: ['src/export.ts'] },
      ],
      headings: '### DR-1: Summary\n### DR-2: Export',
    }));

    expect(snapshot.requirements).toEqual(['DR-1', 'DR-2']);
    expect(snapshot.requirementSupersedes).toEqual([{ id: 'DR-2', supersedes: ['prior#DR-1@1'] }]);
    expect(snapshot.requirementChecks).toEqual([
      { id: 'DR-1', check: reqCheck },
      { id: 'DR-2', check: { kind: 'test', path: 'tests/unit/export.test.ts' } },
    ]);
    expect(validateDesignRecord(snapshot)).toEqual({ passed: true, findings: [] });
    expect(requirementCheckProblems(reqCheck)).toEqual([]);
    expect(unitCheckProblems(reqCheck)).toEqual([]);
    expect(unitCheckTestgenRequest('summary#DR-1@1', reqCheck)).toEqual(checkTestgenRequest('summary#DR-1@1', reqCheck));
  });

  it('preserves backward compatibility when requirements omit checks', () => {
    const snapshot = readTyped(makePlanSource({ requirements: ['DR-1'] }));
    expect('requirementChecks' in snapshot).toBe(false);
    expect(validateDesignRecord(snapshot)).toEqual({ passed: true, findings: [] });
  });

  it('refuses invalid requirement testgen domains, cases, and oversized unit references', () => {
    const badCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'integer', min: '0', max: '10' },
        expected: { kind: 'boolean' },
      },
      cases: [
        { input: '11', expected: true },
        { input: '11', expected: false },
      ],
    };
    const snapshot = readTyped(makePlanSource({
      requirements: [{ id: 'DR-1', check: badCheck }],
    }));
    const result = validateDesignRecord(snapshot);
    expect(result.passed).toBe(false);
    expect(result.findings).toMatchObject([
      {
        code: 'INVALID_REQUIREMENT_CHECK',
        requirementIds: ['DR-1'],
        message: 'Requirement DR-1 check: Case 1: the input is outside the input domain.',
      },
      {
        code: 'INVALID_REQUIREMENT_CHECK',
        requirementIds: ['DR-1'],
        message: 'Requirement DR-1 check: Case 2 repeats the input of case 1.',
      },
      {
        code: 'INVALID_REQUIREMENT_CHECK',
        requirementIds: ['DR-1'],
        message: 'Requirement DR-1 check: Case 2: the input is outside the input domain.',
      },
    ]);

    const goodSnapshot = readTyped(makePlanSource({
      requirements: [{
        id: 'DR-1',
        check: {
          kind: 'testgen',
          domain: { input: { kind: 'boolean' }, expected: { kind: 'boolean' } },
          cases: [{ input: true, expected: true }, { input: false, expected: false }],
        },
      }],
    }));
    const oversizedRef = validateDesignRecord(goodSnapshot, {
      unitReference: () => 'x'.repeat(251),
    });
    expect(oversizedRef.passed).toBe(false);
    expect(oversizedRef.findings[0]).toMatchObject({
      code: 'INVALID_REQUIREMENT_CHECK',
      requirementIds: ['DR-1'],
    });
  });

  it('computes unified unit reachability for decisions and requirements', () => {
    expect(requirementReachesTask('DR-1', baseTask)).toBe(true);
    expect(requirementReachesTask('DR-2', baseTask)).toBe(false);
    expect(unitReachesTask({ kind: 'requirement', id: 'DR-1' }, baseTask)).toBe(true);
    expect(unitReachesTask({ kind: 'decision', appliesTo: ['T-01'] }, baseTask)).toBe(true);
    expect(unitReachesTask({ kind: 'decision', appliesTo: ['DR-9'] }, baseTask)).toBe(false);
  });
});

describe('expanded CheckDomain, metamorphic properties, and boundary coverage (P1c)', () => {
  it('lifts string maxLength ceiling to 4096 and validates boundaryLengths', () => {
    const truncationDomain: CheckDomain = {
      kind: 'string',
      alphabet: 'ab',
      minLength: 0,
      maxLength: 200,
      boundaryLengths: [0, 1, 139, 140, 141],
    };
    expect(CheckDomainSchema.safeParse(truncationDomain).success).toBe(true);
    expect(checkDomainProblem(truncationDomain)).toBeUndefined();

    const maxAllowed: CheckDomain = { kind: 'string', alphabet: 'a', minLength: 0, maxLength: 4096 };
    expect(CheckDomainSchema.safeParse(maxAllowed).success).toBe(true);
    expect(checkDomainProblem(maxAllowed)).toBeUndefined();

    const overMax = { kind: 'string', alphabet: 'a', minLength: 0, maxLength: 4097 };
    expect(CheckDomainSchema.safeParse(overMax).success).toBe(false);

    const outOfRangeBoundary: CheckDomain = {
      kind: 'string',
      alphabet: 'ab',
      minLength: 0,
      maxLength: 140,
      boundaryLengths: [0, 140, 141],
    };
    expect(checkDomainProblem(outOfRangeBoundary)).toBe('Boundary lengths must stay within [minLength, maxLength].');

    const duplicateBoundary: CheckDomain = {
      kind: 'array',
      element: { kind: 'boolean' },
      minLength: 0,
      maxLength: 10,
      boundaryLengths: [1, 1],
    };
    expect(checkDomainProblem(duplicateBoundary)).toBe('Boundary lengths must be unique.');

    const check: TestgenDecisionCheck = {
      kind: 'testgen',
      domain: { input: truncationDomain, expected: { kind: 'string', alphabet: 'ab.', minLength: 0, maxLength: 140 } },
      cases: [
        { input: '', expected: '' },
        { input: 'a'.repeat(200), expected: `${'a'.repeat(137)}...` },
      ],
    };
    expect(uncoveredCheckLimits(check)).toEqual([
      { path: 'input', length: 1 },
      { path: 'input', length: 139 },
      { path: 'input', length: 140 },
      { path: 'input', length: 141 },
    ]);
  });

  it('supports metamorphic specs with concrete cases, binds them into testgen requests, and rejects zero-case metamorphic checks', () => {
    const metaCheck: TestgenDecisionCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'string', alphabet: 'abc', minLength: 0, maxLength: 200, boundaryLengths: [0, 1, 139, 140, 141] },
        expected: { kind: 'string', alphabet: 'abc', minLength: 0, maxLength: 200 },
      },
      cases: [
        { input: 'a', expected: 'a' },
        { input: 'ab', expected: 'ab' },
      ],
      waiveBoundaryCoverage: true,
      metamorphic: ['idempotent', 'preserves-unmentioned-keys'],
    };
    expect(unitCheckProblems(metaCheck)).toEqual([]);
    expect(unitCheckProblems({ ...metaCheck, cases: [] })).toEqual([
      'A testgen check needs at least two cases. A decision that fixes one value takes a test check or no check.',
    ]);
    expect(checkTestgenRequest('feat#D-1@1', metaCheck)).toEqual({
      contractVersion: 2,
      propertyRef: 'feat#D-1@1',
      assumptions: [],
      domain: { kind: 'record', fields: { input: metaCheck.domain.input, expected: metaCheck.domain.expected } },
      cases: [
        { input: 'a', expected: 'a' },
        { input: 'ab', expected: 'ab' },
      ],
      metamorphic: ['idempotent', 'preserves-unmentioned-keys'],
    });

    const snapshot = readTyped(makePlanSource({
      decisions: [{
        id: 'D-1',
        question: 'Idempotent normalization?',
        default: 'Normalize idempotently.',
        status: 'approved',
        appliesTo: ['DR-1'],
        round: 1,
        check: {
          kind: 'testgen',
          domain: metaCheck.domain,
          cases: metaCheck.cases,
          waiveBoundaryCoverage: true,
          metamorphic: ['idempotent', 'order-invariant', 'monotonic'],
        },
      }],
    }));
    expect(validateDesignRecord(snapshot)).toEqual({ passed: true, findings: [] });
    expect(validateDesignRecord(snapshot, { requireBoundaryCoverage: true })).toEqual({ passed: true, findings: [] });

    const duplicateMeta: TestgenDecisionCheck = {
      ...metaCheck,
      metamorphic: ['idempotent', 'idempotent'],
    };
    expect(unitCheckProblems(duplicateMeta)).toEqual(['Metamorphic properties must be unique.']);
  });

  it('enforces boundary coverage for declared threshold bounds unless explicitly waived', () => {
    const partialCheck: TestgenDecisionCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'integer', min: '0', max: '100' },
        expected: { kind: 'boolean' },
      },
      cases: [
        { input: '0', expected: false },
        { input: '100', expected: true },
      ],
    };
    expect(boundaryCoverageProblems(partialCheck)).toHaveLength(1);
    expect(boundaryCoverageProblems(partialCheck)[0]).toContain('input="1"');
    expect(boundaryCoverageProblems(partialCheck)[0]).toContain('input="99"');
    expect(enforceBoundaryCoverage(partialCheck, false)).toEqual([]);
    expect(enforceBoundaryCoverage(partialCheck, true)).toHaveLength(1);

    const waivedCheck: TestgenDecisionCheck = { ...partialCheck, waiveBoundaryCoverage: true };
    expect(boundaryCoverageProblems(waivedCheck)).toEqual([]);

    const coveredCheck: TestgenDecisionCheck = {
      ...partialCheck,
      cases: [
        { input: '0', expected: false },
        { input: '1', expected: false },
        { input: '99', expected: true },
        { input: '100', expected: true },
      ],
    };
    expect(boundaryCoverageProblems(coveredCheck)).toEqual([]);

    const snapshot = readTyped(makePlanSource({
      requirements: [{ id: 'DR-1', check: partialCheck }],
    }));
    expect(validateDesignRecord(snapshot).passed).toBe(true);
    const gated = validateDesignRecord(snapshot, { requireBoundaryCoverage: true });
    expect(gated.passed).toBe(false);
    expect(gated.findings[0]).toMatchObject({
      code: 'INVALID_REQUIREMENT_CHECK',
      requirementIds: ['DR-1'],
    });

    const booleanOnly: TestgenDecisionCheck = {
      kind: 'testgen',
      domain: { input: { kind: 'boolean' }, expected: { kind: 'boolean' } },
      cases: [{ input: true, expected: true }, { input: false, expected: false }],
    };
    expect(boundaryCoverageProblems(booleanOnly)).toEqual([]);
  });
});

describe('epistemic symmetry tiers and contrastive frames (P3)', () => {
  const contrast = {
    input: { count: 100 },
    optionA: 'Show "99+" when count > 99',
    optionB: 'Show exact count "100"',
    frame: 'Badge overflow display threshold',
  };

  it('refuses blanket approval on tier "fork" decisions while allowing answered or delegated', () => {
    const forkApproved = {
      id: 'D-1',
      question: 'Truncate badge at 99+ or 999+?',
      default: 'Show 99+ over 99.',
      status: 'approved',
      tier: 'fork',
      contrast,
      appliesTo: ['DR-1'],
      round: 1,
    };
    expect(DesignDecisionSchema.safeParse(forkApproved).success).toBe(false);

    const snapshot = readTyped(makePlanSource({ decisions: [forkApproved] }));
    const validation = validateDesignRecord(snapshot);
    expect(validation.passed).toBe(false);
    expect(validation.findings).toMatchObject([
      {
        code: 'INVALID_DECISION_STRUCTURE',
        decisionIds: ['D-1'],
      },
    ]);
    expect(validation.findings[0]?.message).toContain('D-1');
    expect(validation.findings[0]?.message).toContain('fork');

    const forkAnswered = readTyped(makePlanSource({
      decisions: [{ ...forkApproved, status: 'answered', answer: 'Show 99+ over 99.' }],
    }));
    expect(validateDesignRecord(forkAnswered)).toEqual({ passed: true, findings: [] });

    const forkDelegated = readTyped(makePlanSource({
      decisions: [{ ...forkApproved, status: 'delegated' }],
    }));
    expect(validateDesignRecord(forkDelegated)).toEqual({ passed: true, findings: [] });
  });

  it('accepts recommended and delegated tiers with optional contrast and preserves tierless plans', () => {
    const snapshot = readTyped(makePlanSource({
      decisions: [
        {
          id: 'D-1',
          question: 'Use recommended cap?',
          default: 'Cap at 99+.',
          status: 'approved',
          tier: 'recommended',
          contrast,
          appliesTo: ['DR-1'],
          round: 1,
        },
        {
          id: 'D-2',
          question: 'Formatting helper name?',
          default: 'formatBadge',
          status: 'delegated',
          tier: 'delegated',
          appliesTo: ['T-01'],
          round: 2,
        },
      ],
    }));
    expect(validateDesignRecord(snapshot)).toEqual({ passed: true, findings: [] });
    expect(snapshot.decisions?.[0]?.tier).toBe('recommended');
    expect(snapshot.decisions?.[0]?.contrast).toEqual(contrast);
    expect(snapshot.decisions?.[1]?.tier).toBe('delegated');
  });
});
