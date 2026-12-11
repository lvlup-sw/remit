/**
 * The pre-approval check of a plan against a stored workflow.
 * A changed approved unit, a refused supersedes value and a dropped check each fail the plan.
 * A check that only a removed task brought in does not fail the plan.
 */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { RemitCapsuleV1 } from '../../../../src/contract/capsule/remit-capsule.js';
import { EventStore } from '../../../../src/events/store.js';
import type { DesignUnitRowSet } from '../../../../src/storage/sqlite/design-unit-rows.js';
import { designUnitsOfText } from '../../../../src/projections/views/design-units/units.js';
import { handleValidatePlan } from '../../../../src/verbs/preflight/validate-plan.js';
import {
  reviewStoredWorkflow,
  storedPlanIssues,
  type StoredWorkflow,
} from '../../../../src/verbs/preflight/stored-plan.js';
import { rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';
import { baseValidCapsule } from '../../../helpers/capsule/remit-capsule-fixtures.js';

const FEATURE = 'feat-revise';
const REFERENCE = 'design.md';
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) await rmrfAsync(tempDirs.pop()!);
});

function task(id: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    title: id,
    implements: ['DR-1'],
    blockedBy: [] as string[],
    files: ['src/app.ts'],
    testFiles: ['tests/app.test.ts'],
    riskTier: 'low',
    boundaryTouching: false,
    testLayer: 'unit',
    acceptance: ['app passes'],
    instructions: 'Keep the behavior.',
    parallelizable: false,
    ...patch,
  };
}

function planText(tasks: readonly ReturnType<typeof task>[], prose = 'Keep the rule.'): string {
  const plan = { version: 1, requirements: ['DR-1'], tasks };
  return [
    '## Design & Rationale',
    '### DR-1: Rule',
    prose,
    '## Tasks',
    '```remit-plan-v1',
    JSON.stringify(plan, null, 2),
    '```',
    '',
  ].join('\n');
}

const EMPTY_ROWS: DesignUnitRowSet = { units: [], links: [], states: [], results: [], related: [] };

function rowsOf(text: string): DesignUnitRowSet {
  const units = designUnitsOfText(FEATURE, 1, REFERENCE, text);
  if (units === undefined) throw new Error('The fixture plan is not typed');
  return {
    ...EMPTY_ROWS,
    units: units.units.map((unit) => ({
      reference: unit.reference,
      kind: unit.kind,
      unitId: unit.id,
      designVersion: unit.designVersion,
      title: unit.title,
      digest: unit.digest,
      unit: '{}',
    })),
  };
}

function workflow(text: string, capsule?: RemitCapsuleV1): StoredWorkflow {
  const units = rowsOf(text);
  return {
    events: [],
    units,
    unitsOf: () => units,
    foldOf: () => undefined,
    statesOf: () => [],
    ...(capsule === undefined ? {} : { capsule }),
  };
}

function rule(id: string, paths: readonly string[], taskId?: string) {
  return {
    id,
    summary: id,
    paths: [...paths],
    effect: 'blocking' as const,
    ...(taskId === undefined ? {} : { taskId }),
    source: { kind: 'design' as const, reference: REFERENCE, digest: 'a'.repeat(64) },
    enforcement: { mode: 'check' as const, tree: '{}' },
  };
}

function withTasks(
  tasks: RemitCapsuleV1['graph']['tasks'],
  rules: ReturnType<typeof rule>[],
): RemitCapsuleV1 {
  const capsule = baseValidCapsule();
  capsule.graph.tasks = tasks;
  capsule.settlementContract.invariantPolicy = { evaluator: 'invariant-diff-v1', scoped: true, rules };
  capsule.graph.stages = [{
    kind: 'critic',
    stageId: 'critic',
    stepId: 'critic',
    reviewContext: {
      acceptance: { rule: 'compute-verdict-v1', maxHigh: 0, blockOnReason: true },
      invariantIds: rules.map((entry) => entry.id),
      resultContractRef: 'critic-result-v1',
    },
  }] as unknown as typeof capsule.graph.stages;
  return capsule;
}

function capsuleTask(id: string, files: readonly string[], acceptance: readonly string[]) {
  const base = baseValidCapsule().graph.tasks[0]!;
  return {
    ...base,
    taskId: id,
    title: id,
    taskContext: {
      taskId: id,
      title: id,
      instructions: 'Keep the behavior.',
      files: [...files],
      testFiles: ['tests/app.test.ts'],
      acceptance: [...acceptance],
      riskTier: 'low' as const,
      boundaryTouching: false,
      testLayer: 'unit' as const,
      blockedBy: [],
      source: { reference: REFERENCE, digest: 'b'.repeat(64), span: { start: 0, end: 1, startLine: 1, endLine: 1 } },
      resultContractRef: id,
      knowledgeSlice: { invariantIds: [], adrRefs: [], symbols: [], files: [] },
    },
  } as unknown as RemitCapsuleV1['graph']['tasks'][number];
}

describe('validate-plan against a stored workflow', () => {
  /** A changed approved unit fails the plan and names the revision route. */
  it('ChangedApprovedText_FailsBeforeApproval', async () => {
    const original = planText([task('T-01')]);
    const revised = planText([task('T-01')], 'The rule changed.');
    const issues = reviewStoredWorkflow(workflow(original), FEATURE, REFERENCE, revised);
    const changed = issues.find((item) => item.code === 'APPROVED_TEXT_CHANGED' && item.unitId === 'DR-1');
    expect(changed?.message).toContain(`${FEATURE}#DR-1@1`);
    expect(changed?.fix).toContain('invalidated-assumption');
    expect(changed?.fix).toContain('settle --decisions');

    const result = await handleValidatePlan({ featureId: FEATURE, text: revised }, '', undefined, {
      loadWorkflow: async () => workflow(original),
    });
    expect(result.success).toBe(true);
    const data = result.data as { valid: boolean; issues: { code: string }[] };
    expect(data.valid).toBe(false);
    expect(data.issues.some((item) => item.code === 'APPROVED_TEXT_CHANGED')).toBe(true);
  });

  /** The same approved text adds no unit finding. */
  it('UnchangedApprovedText_AddsNoUnitFinding', () => {
    const text = planText([task('T-01')]);
    const issues = reviewStoredWorkflow(workflow(text), FEATURE, REFERENCE, text);
    expect(issues.filter((item) => item.code === 'APPROVED_TEXT_CHANGED')).toEqual([]);
  });

  /** A supersedes value that names the same workflow fails the plan. */
  it('SupersedesOfTheSameWorkflow_FailsBeforeApproval', () => {
    const text = planText([task('T-01', { supersedes: [`${FEATURE}#DR-1@1`] })]);
    const issues = reviewStoredWorkflow(workflow(text), FEATURE, REFERENCE, text);
    expect(issues.map((item) => item.code)).toContain('SUPERSEDES_OWN_WORKFLOW');
    expect(issues.find((item) => item.code === 'SUPERSEDES_OWN_WORKFLOW')?.fix).toContain('invalidated-assumption');
  });

  /**
   * A removed task takes its acceptance lines, its own rule and a path rule that no remaining task touches.
   * A path rule that a remaining task still touches stays, so the plan does not fail for it.
   */
  it('RemovedTask_TakesItsOwnChecks', () => {
    const keep = capsuleTask('T-01', ['src/gen/b.ts'], ['app passes']);
    const drop = capsuleTask('T-02', ['src/gen/a.ts'], ['gen passes']);
    const capsule = withTasks(
      [keep, drop],
      [rule('P-1', ['src/gen/a.ts'], 'T-02'), rule('S-1', []), rule('U-5', ['src/gen/**'])],
    );
    const text = planText([task('T-01', { files: ['src/gen/b.ts'], acceptance: ['app passes'] })]);
    const issues = reviewStoredWorkflow({ ...workflow(text), capsule, units: EMPTY_ROWS, unitsOf: () => EMPTY_ROWS }, FEATURE, REFERENCE, text);
    expect(issues.filter((item) => item.code === 'CHECK_DROPPED' || item.code === 'POLICY_WEAKENED')).toEqual([]);
  });

  /** An acceptance line that a remaining task loses is a dropped check. */
  it('AcceptanceLineOfARemainingTask_IsADroppedCheck', () => {
    const capsule = withTasks(
      [capsuleTask('T-01', ['src/app.ts'], ['app passes', 'edge passes'])],
      [rule('S-1', [])],
    );
    const text = planText([task('T-01', { acceptance: ['app passes'] })]);
    const issues = reviewStoredWorkflow({ ...workflow(text), capsule, units: EMPTY_ROWS, unitsOf: () => EMPTY_ROWS }, FEATURE, REFERENCE, text);
    expect(issues.map((item) => item.message)).toContain('The revision drops an acceptance check of task T-01.');
  });

  /** A new workflow whose plan supersedes its own unit fails before approval, as prepare refuses it. */
  it('ANewWorkflow_SupersedingItsOwnUnit_FailsBeforeApproval', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'stored-plan-'));
    tempDirs.push(dir);
    const store = new EventStore(dir);
    try {
      const text = planText([task('T-01', { supersedes: ['feat-new#DR-1@1'] })]);
      const issues = await storedPlanIssues(store, 'feat-new', REFERENCE, text);
      expect(issues.map((item) => item.code)).toContain('SUPERSEDES_OWN_WORKFLOW');
    } finally {
      store.close();
    }
  });

  /** An empty stream is a new workflow. A plan with no supersedes value has nothing stored to match. */
  it('AnEmptyStream_AddsNoFinding', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'stored-plan-'));
    tempDirs.push(dir);
    const store = new EventStore(dir);
    try {
      const issues = await storedPlanIssues(store, 'feat-new', REFERENCE, planText([task('T-01')]));
      expect(issues).toEqual([]);
    } finally {
      store.close();
    }
  });
});
