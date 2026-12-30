/**
 * The capsule diff groups changes by section, keys items by id and flags each change that weakens the checks.
 * The same two capsules give the same bytes.
 */

import { describe, expect, it } from 'vitest';
import { diffCapsules, type CapsuleDiffScope } from '../../../../src/workflow/capsule/capsule-diff.js';
import type { RemitCapsuleV1 } from '../../../../src/contract/capsule/remit-capsule.js';
import { baseValidCapsule, profiledValidCapsule } from '../../../helpers/capsule/remit-capsule-fixtures.js';

const ALL_COVERED: CapsuleDiffScope = {
  coveredTasks: new Set(['task-compile', 'task-verify', 'task-middle']),
  deviationsByTask: new Map([['task-verify', ['dev:1']]]),
};

/** The base capsule with a third task between the two fixture tasks. */
function threeTasks(): RemitCapsuleV1 {
  const capsule = baseValidCapsule();
  capsule.graph.tasks = [capsule.graph.tasks[0]!, { taskId: 'task-middle', title: 'middle task' }, capsule.graph.tasks[1]!];
  return capsule;
}

/** A capsule whose verify task carries an acceptance list. */
function withAcceptance(lines: readonly string[]): RemitCapsuleV1 {
  const capsule = baseValidCapsule();
  const verify = capsule.graph.tasks[1]!;
  capsule.graph.tasks[1] = { ...verify, taskContext: { acceptance: [...lines] } } as unknown as typeof verify;
  return capsule;
}

/** A capsule with one blocking check rule. */
function withRule(effect: 'blocking' | 'advisory'): RemitCapsuleV1 {
  const capsule = baseValidCapsule();
  capsule.settlementContract.invariantPolicy = {
    evaluator: 'invariant-diff-v1',
    scoped: false,
    rules: [{
      id: 'SDLC-3', summary: 'No conflict markers', paths: [], effect,
      source: { kind: 'shipped', reference: 'catalog', digest: 'a'.repeat(64) },
      enforcement: { mode: 'check', tree: '{}' },
    }],
  };
  return capsule;
}

describe('capsule diff', () => {
  /** Two equal capsules give no change, and one pair gives the same bytes twice. */
  it('EqualCapsules_GiveNoChange_AndTheSameBytes', () => {
    const diff = diffCapsules(baseValidCapsule(), baseValidCapsule(), ALL_COVERED);
    expect(diff).toEqual({ sections: {}, flags: [] });
    const changed = diffCapsules(threeTasks(), baseValidCapsule(), ALL_COVERED);
    expect(JSON.stringify(changed)).toBe(JSON.stringify(diffCapsules(threeTasks(), baseValidCapsule(), ALL_COVERED)));
  });

  /** Removing the middle task reports one task removal and leaves the later task unchanged. */
  it('RemovedMiddleTask_ReportsOneRemoval', () => {
    const diff = diffCapsules(threeTasks(), baseValidCapsule(), ALL_COVERED);
    const tasks = (diff.sections.graph ?? []).filter((entry) => entry.path.startsWith('tasks.'));
    expect(tasks).toEqual([expect.objectContaining({ kind: 'removed', path: 'tasks.task-middle', taskId: 'task-middle' })]);
  });

  /** A dropped acceptance line and a dropped verification term each refuse. */
  it('DroppedChecks_AreFlagged', () => {
    const acceptance = diffCapsules(withAcceptance(['a passes', 'b passes']), withAcceptance(['a passes']), ALL_COVERED);
    expect(acceptance.flags).toEqual([expect.objectContaining({ code: 'CHECK_DROPPED', taskId: 'task-verify' })]);

    const after = baseValidCapsule();
    delete after.settlementContract.taskVerification;
    const terms = diffCapsules(baseValidCapsule(), after, ALL_COVERED);
    expect(terms.flags.map((flag) => flag.code)).toContain('CHECK_DROPPED');
  });

  /** A blocking rule that becomes advisory refuses as a weakened policy. */
  it('BlockingRuleMadeAdvisory_IsAWeakenedPolicy', () => {
    const diff = diffCapsules(withRule('blocking'), withRule('advisory'), ALL_COVERED);
    expect(diff.flags).toEqual([expect.objectContaining({ code: 'POLICY_WEAKENED' })]);
  });

  /** A task change that no accepted deviation covers is a scope escape, and a covered change names its deviation. */
  it('ChangeOutsideTheCoveredTasks_IsAScopeEscape', () => {
    const after = baseValidCapsule();
    after.graph.tasks = after.graph.tasks.map((task) => ({ ...task, title: `${task.title} again` }));
    const diff = diffCapsules(baseValidCapsule(), after, { coveredTasks: new Set(['task-verify']), deviationsByTask: new Map([['task-verify', ['dev:1']]]) });
    expect(diff.flags).toEqual([expect.objectContaining({ code: 'SCOPE_ESCAPE', taskId: 'task-compile' })]);
    expect(diff.sections.graph).toContainEqual(expect.objectContaining({ path: 'tasks.task-verify.title', deviationIds: ['dev:1'] }));
  });

  /**
   * A revision that removes a task also removes the checks that only that task brought in.
   * These are its acceptance lines, its own rule, a path rule that no remaining task touches, and their critic review ids.
   * A path rule that a remaining task still touches stays a dropped check.
   */
  it('RemovedTask_TakesItsOwnChecks_ButNotASharedPathRule', () => {
    const rule = (id: string, paths: readonly string[], taskId?: string) => ({
      id, summary: id, paths: [...paths], effect: 'blocking' as const, ...(taskId === undefined ? {} : { taskId }),
      source: { kind: 'design' as const, reference: 'design.md', digest: 'a'.repeat(64) }, enforcement: { mode: 'check' as const, tree: '{}' },
    });
    const critic = (ids: readonly string[]) => ({
      kind: 'critic', stageId: 'critic', stepId: 'critic',
      reviewContext: { acceptance: { rule: 'compute-verdict-v1', maxHigh: 0, blockOnReason: true }, invariantIds: [...ids], resultContractRef: 'critic-result-v1' },
    });
    const shape = (middle: boolean, verifyFiles: readonly string[], ruleIds: readonly string[]): RemitCapsuleV1 => {
      const capsule = middle ? threeTasks() : baseValidCapsule();
      capsule.graph.tasks = capsule.graph.tasks.map((task) => {
        if (task.taskId === 'task-middle') return { ...task, taskContext: { files: ['src/gen/a.ts'], testFiles: [], acceptance: ['gen passes'] } } as unknown as typeof task;
        if (task.taskId === 'task-verify') return { ...task, taskContext: { files: [...verifyFiles], testFiles: [] } } as unknown as typeof task;
        return task;
      });
      const all = [rule('P-1', ['src/gen/a.ts'], 'task-middle'), rule('S-1', []), rule('U-5', ['src/gen/**'])];
      capsule.settlementContract.invariantPolicy = { evaluator: 'invariant-diff-v1', scoped: true, rules: all.filter((entry) => ruleIds.includes(entry.id)) };
      capsule.graph.stages = [critic(ruleIds)] as unknown as typeof capsule.graph.stages;
      return capsule;
    };

    const removed = diffCapsules(shape(true, ['src/app.ts'], ['P-1', 'S-1', 'U-5']), shape(false, ['src/app.ts'], ['S-1']), ALL_COVERED);
    expect(removed.flags).toEqual([]);

    const shared = diffCapsules(shape(true, ['src/gen/b.ts'], ['P-1', 'S-1', 'U-5']), shape(false, ['src/gen/b.ts'], ['S-1']), ALL_COVERED);
    expect(shared.flags.map((flag) => flag.message)).toEqual(expect.arrayContaining(['The revision drops invariant rule U-5.']));
    expect(shared.flags.map((flag) => flag.message)).not.toContain('The revision drops invariant rule P-1.');
  });

  /** A policy that loses its last rule reports the rule as dropped. */
  it('LastRuleRemoved_IsADroppedCheck', () => {
    const after = withRule('blocking');
    after.settlementContract.invariantPolicy = { evaluator: 'invariant-diff-v1', scoped: false, rules: [] };
    const diff = diffCapsules(withRule('blocking'), after, ALL_COVERED);
    expect(diff.flags).toEqual([expect.objectContaining({ code: 'CHECK_DROPPED', message: 'The revision drops invariant rule SDLC-3.' })]);
  });

  /** A rule that moves between the planned and the unplanned list stays in force. A rule that leaves both lists is dropped. */
  it('RuleMovedBetweenPlannedAndUnplanned_IsNotDropped', () => {
    const [entry] = withRule('blocking').settlementContract.invariantPolicy?.rules ?? [];
    if (entry === undefined) throw new Error('the fixture has no rule');
    const shape = (rules: (typeof entry)[], unplannedRules?: (typeof entry)[], scoped = false): RemitCapsuleV1 => {
      const capsule = baseValidCapsule();
      capsule.settlementContract.invariantPolicy = { evaluator: 'invariant-diff-v1', scoped, rules,
        ...(unplannedRules === undefined ? {} : { unplannedRules }) };
      return capsule;
    };
    const dropped = (before: RemitCapsuleV1, after: RemitCapsuleV1) =>
      diffCapsules(before, after, ALL_COVERED).flags.filter((flag) => flag.code === 'CHECK_DROPPED').map((flag) => flag.message);
    expect(dropped(shape([entry]), shape([], [entry]))).toEqual([]);
    expect(dropped(shape([], [entry]), shape([entry]))).toEqual([]);
    expect(dropped(shape([], [entry]), shape([], undefined, true))).toEqual([]);
    expect(dropped(shape([], [entry]), shape([]))).toEqual(['The revision drops invariant rule SDLC-3.']);
  });

  /** A policy that becomes scoped refuses more files, as in a change to human approval mode. It weakens nothing. */
  it('PolicyThatBecomesScoped_IsNotWeakened', () => {
    const after = withRule('blocking');
    if (after.settlementContract.invariantPolicy === undefined) throw new Error('the fixture has no policy');
    after.settlementContract.invariantPolicy.scoped = true;
    expect(diffCapsules(withRule('blocking'), after, ALL_COVERED).flags).toEqual([]);
  });

  /** A boundary check list that becomes empty reports a dropped boundary check. Its items have no key, so the list stays an array. */
  it('BoundaryChecksEmptied_IsADroppedCheck', () => {
    const before = profiledValidCapsule();
    const profile = before.settlementContract.verificationProfile;
    if (profile === undefined || profile.boundaryChecks.length === 0) throw new Error('The fixture has no boundary check');
    const after = profiledValidCapsule();
    after.settlementContract.verificationProfile = { ...profile, boundaryChecks: [] };
    const diff = diffCapsules(before, after, ALL_COVERED);
    expect(diff.flags.map((flag) => flag.code)).toContain('CHECK_DROPPED');
  });

  /** A critic stage that loses its whole audit id list to a removed task raises no flag. A list with a remaining rule id still does. */
  it('AuditIdListOmitted_FollowsTheDepartedRules', () => {
    const rule = (id: string, paths: readonly string[], taskId?: string) => ({
      id, summary: id, paths: [...paths], effect: 'blocking' as const, ...(taskId === undefined ? {} : { taskId }),
      source: { kind: 'design' as const, reference: 'design.md', digest: 'a'.repeat(64) }, enforcement: { mode: 'audit' as const, rubric: 'r' },
    });
    const shape = (middle: boolean, audit: readonly string[] | undefined, ids: readonly string[]): RemitCapsuleV1 => {
      const capsule = middle ? threeTasks() : baseValidCapsule();
      capsule.graph.tasks = capsule.graph.tasks.map((task) => task.taskId === 'task-middle'
        ? { ...task, taskContext: { files: ['src/gen/a.ts'], testFiles: [] } } as unknown as typeof task : task);
      capsule.settlementContract.invariantPolicy = {
        evaluator: 'invariant-diff-v1', scoped: true,
        rules: [rule('A-1', ['src/gen/a.ts'], 'task-middle'), rule('S-1', [])].filter((entry) => ids.includes(entry.id)),
      };
      capsule.graph.stages = [{
        kind: 'critic', stageId: 'critic', stepId: 'critic',
        reviewContext: {
          acceptance: { rule: 'compute-verdict-v1', maxHigh: 0, blockOnReason: true }, invariantIds: [...ids], resultContractRef: 'critic-result-v1',
          ...(audit === undefined ? {} : { auditInvariantIds: [...audit] }),
        },
      }] as unknown as typeof capsule.graph.stages;
      return capsule;
    };
    expect(diffCapsules(shape(true, ['A-1'], ['A-1', 'S-1']), shape(false, undefined, ['S-1']), ALL_COVERED).flags).toEqual([]);
    const kept = diffCapsules(shape(true, ['A-1', 'S-1'], ['A-1', 'S-1']), shape(false, undefined, ['S-1']), ALL_COVERED);
    expect(kept.flags.map((flag) => flag.message)).toContain('The revision drops the critic stage critic.');
  });
});

