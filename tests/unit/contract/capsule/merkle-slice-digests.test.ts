/**
 * Merkle unit digest addressing and slice overlays (P6a), task requirement/unit check bindings,
 * and dual-polarity perturbation / base failure classification contracts (P1b).
 * @oracle-sources: ../../../../src/contract/capsule/capsule-digest.ts, ../../../../.remit/invariants.md
 */
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import {
  changedTasksBetweenMerkle,
  computeAuthorityDigest,
  computeCapsuleMerkle,
  computeTaskSliceDigest,
} from '../../../../src/contract/capsule/capsule-digest.js';
import { serializeRemitCapsuleJsonSchema } from '../../../../src/contract/capsule/remit-capsule-schema.js';
import { RemitCapsuleV1Schema, type RemitCapsuleV1 } from '../../../../src/contract/capsule/remit-capsule.js';
import {
  BaseDecisionRunSchema,
  BaseFailureKindSchema,
  CheckedDecisionSchema,
  PerturbationSummarySchema,
  type DecisionRun,
} from '../../../../src/contract/verification/decision-run.js';
import { baseValidCapsule } from '../../../helpers/capsule/remit-capsule-fixtures.js';

const ajv = new Ajv2020({ strict: false, formats: { 'date-time': true } });
const validateCapsuleJsonSchema = ajv.compile(JSON.parse(serializeRemitCapsuleJsonSchema()) as object);

function capsuleWithTwoContexts(): RemitCapsuleV1 {
  const base = baseValidCapsule();
  const makeContext = (taskId: string) => ({
    taskId,
    title: `Title for ${taskId}`,
    instructions: `Implement ${taskId}.`,
    files: [`src/${taskId}.ts`],
    testFiles: [`tests/${taskId}.test.ts`],
    acceptance: [`${taskId} passes.`],
    riskTier: 'low' as const,
    boundaryTouching: false,
    testLayer: 'unit' as const,
    blockedBy: taskId === 'task-verify' ? ['task-compile'] : [],
    source: { reference: 'plan.md', digest: 'a'.repeat(64), span: { start: 0, end: 10, startLine: 1, endLine: 2 } },
    resultContractRef: taskId,
    knowledgeSlice: { invariantIds: [], adrRefs: [], symbols: [], files: [] },
  });
  return {
    ...base,
    graph: {
      ...base.graph,
      tasks: [
        { ...base.graph.tasks[0]!, taskContext: makeContext('task-compile') },
        { ...base.graph.tasks[1]!, taskContext: makeContext('task-verify') },
      ],
    },
  };
}

describe('Merkle unit digest addressing and slice overlays (P6a)', () => {
  it('computes deterministic authority, task-slice, and Merkle root digests', () => {
    const capsule = capsuleWithTwoContexts();
    const first = computeCapsuleMerkle(capsule);
    const second = computeCapsuleMerkle(capsule);
    expect(first).toEqual(second);
    expect(first.rootDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.authorityDigest).toBe(computeAuthorityDigest(capsule));
    expect(Object.keys(first.taskSliceDigests)).toEqual(['task-compile', 'task-verify']);
    expect(first.taskSliceDigests['task-compile']).toBe(computeTaskSliceDigest(capsule, 'task-compile'));
    expect(first.taskSliceDigests['task-verify']).toBe(computeTaskSliceDigest(capsule, 'task-verify'));
  });

  it('isolates task slice digests so localized check updates leave sibling slices unchanged', () => {
    const base = capsuleWithTwoContexts();
    const baseMerkle = computeCapsuleMerkle(base);

    const updated: RemitCapsuleV1 = {
      ...base,
      graph: {
        ...base.graph,
        tasks: [
          {
            ...base.graph.tasks[0]!,
            taskContext: {
              ...base.graph.tasks[0]!.taskContext!,
              boundKnowledge: {
                mustPreserve: [],
                rationale: [],
                assumptions: [],
                delegatedChoices: [],
                escalationTriggers: [],
                decisions: [],
                requirementChecks: [
                  {
                    kind: 'testgen',
                    requirementId: 'DR-1',
                    request: {
                      contractVersion: 2,
                      propertyRef: 'feat#DR-1@1',
                      assumptions: [],
                      domain: {
                        kind: 'record',
                        fields: {
                          input: { kind: 'string', alphabet: 'ab', minLength: 0, maxLength: 200, boundaryLengths: [0, 1, 139, 140, 141] },
                          expected: { kind: 'string', alphabet: 'ab', minLength: 0, maxLength: 200 },
                        },
                      },
                      cases: [],
                      metamorphic: ['idempotent'],
                    },
                  },
                ],
                unitChecks: [
                  {
                    kind: 'test',
                    unitKind: 'requirement',
                    unitId: 'DR-2',
                    path: 'tests/unit/req.test.ts',
                  },
                ],
              },
            },
          },
          base.graph.tasks[1]!,
        ],
      },
    };
    const nextMerkle = computeCapsuleMerkle(updated, {
      capsuleVersion: '7',
      baseRootDigest: baseMerkle.rootDigest,
      changedTasks: ['task-compile'],
    });

    expect(nextMerkle.authorityDigest).toBe(baseMerkle.authorityDigest);
    expect(nextMerkle.taskSliceDigests['task-verify']).toBe(baseMerkle.taskSliceDigests['task-verify']);
    expect(nextMerkle.taskSliceDigests['task-compile']).not.toBe(baseMerkle.taskSliceDigests['task-compile']);
    expect(nextMerkle.rootDigest).not.toBe(baseMerkle.rootDigest);
    expect(changedTasksBetweenMerkle(baseMerkle, nextMerkle)).toEqual(['task-compile']);

    const withMerkle: RemitCapsuleV1 = {
      ...updated,
      identity: { ...updated.identity, merkle: nextMerkle },
    };
    expect(RemitCapsuleV1Schema.safeParse(withMerkle).success).toBe(true);
    expect(validateCapsuleJsonSchema(withMerkle)).toBe(true);
  });

  it('keeps existing boundKnowledge checks and fileChecks backward-compatible across Zod and Ajv', () => {
    const base = capsuleWithTwoContexts();
    const withLegacyChecks: RemitCapsuleV1 = {
      ...base,
      graph: {
        ...base.graph,
        tasks: [
          {
            ...base.graph.tasks[0]!,
            taskContext: {
              ...base.graph.tasks[0]!.taskContext!,
              boundKnowledge: {
                mustPreserve: [],
                rationale: [],
                assumptions: [],
                delegatedChoices: [],
                escalationTriggers: [],
                decisions: [],
                fileChecks: [{ decisionId: 'D-1', path: 'tests/unit/check.test.ts' }],
                checks: [{
                  decisionId: 'D-2',
                  request: {
                    contractVersion: 2,
                    propertyRef: 'feat#D-2@1',
                    assumptions: [],
                    domain: { kind: 'record', fields: { input: { kind: 'boolean' }, expected: { kind: 'boolean' } } },
                    cases: [{ input: { input: true, expected: true }, expected: true }, { input: { input: false, expected: false }, expected: false }],
                  },
                }],
              },
            },
          },
          base.graph.tasks[1]!,
        ],
      },
    };
    expect(RemitCapsuleV1Schema.safeParse(withLegacyChecks).success).toBe(true);
    expect(validateCapsuleJsonSchema(withLegacyChecks)).toBe(true);
  });
});

describe('dual-polarity perturbation and base failure classification (P1b)', () => {
  it('validates baseFailureKind and perturbation on BaseDecisionRun and CheckedDecision', () => {
    for (const kind of ['assertion-failed', 'missing-target', 'runner-error'] as const) {
      expect(BaseFailureKindSchema.parse(kind)).toBe(kind);
    }
    expect(PerturbationSummarySchema.parse({ totalCases: 5, killedCases: 5, passed: true })).toEqual({
      totalCases: 5,
      killedCases: 5,
      passed: true,
    });

    const commitA = 'a'.repeat(40);
    const commitB = 'b'.repeat(40);
    const run: DecisionRun = {
      decisionId: 'D-1',
      baseCommit: commitA,
      testBlob: commitB,
      argv: ['npx', 'vitest', 'run', 'tests/d1.test.ts'],
      exitCode: 1,
      output: 'expected 99+ got 100',
      baseFailureKind: 'assertion-failed',
      perturbation: { totalCases: 4, killedCases: 4, passed: true },
    };
    expect(BaseDecisionRunSchema.safeParse(run).success).toBe(true);

    const checked = {
      decisionId: 'D-1',
      taskId: 'T-01',
      baseCommit: commitA,
      testPath: 'tests/d1.test.ts',
      testBlob: commitB,
      repository: '/repo/.git',
      baseOutcome: 'failed',
      finalCommit: 'c'.repeat(40),
      finalObservation: 'd'.repeat(64),
      baseFailureKind: 'assertion-failed',
      perturbation: { totalCases: 4, killedCases: 4, passed: true },
    };
    expect(CheckedDecisionSchema.safeParse(checked).success).toBe(true);

    const legacyChecked = {
      decisionId: 'D-1',
      taskId: 'T-01',
      baseCommit: commitA,
      testPath: 'tests/d1.test.ts',
      testBlob: commitB,
      repository: '/repo/.git',
      baseOutcome: 'failed',
      finalCommit: 'c'.repeat(40),
      finalObservation: 'd'.repeat(64),
    };
    expect(CheckedDecisionSchema.safeParse(legacyChecked).success).toBe(true);

    expect(CheckedDecisionSchema.safeParse({ ...checked, baseFailureKind: 'timeout' }).success).toBe(false);
    expect(CheckedDecisionSchema.safeParse({ ...checked, perturbation: { totalCases: -1, killedCases: 0, passed: false } }).success).toBe(false);
  });
});
