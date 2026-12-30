/**
 * The critic judges a large feature diff in pieces.
 * One piece that fits does not make another rule unresolved.
 * The scope finding names every path outside the plan.
 *
 * @oracle-sources: ../../../../src/verbs/settle/evaluate-policy.ts, literal diffs with the finding for each split written by hand
 */
import { describe, expect, it } from 'vitest';

import { contentDigest } from '../../../../src/contract/capsule/capsule-digest.js';
import type { RemitCapsuleV1 } from '../../../../src/contract/capsule/remit-capsule.js';
import type { CapsuleInvariantRule } from '../../../../src/contract/capsule/invariant-policy.js';
import { evaluatePinnedPolicy } from '../../../../src/verbs/settle/evaluate-policy.js';
import type { CriticClaim } from '../../../../src/verbs/settle/critic.js';
import { baseValidCapsule } from '../../../helpers/capsule/remit-capsule-fixtures.js';

const MAX_INPUT_BYTES = 512 * 1024;
const SCOPE = {
  repository: '/repos/policy/.git',
  checkout: '/repos/policy',
  configDigest: contentDigest([]),
};

const claim: CriticClaim = {
  stageId: 'review',
  reviewedTip: 'e'.repeat(40),
  high: 0,
  medium: 0,
  low: 0,
};

function rule(id: string, paths: readonly string[] = [], tree: unknown = { kind: 'grep', pattern: 'zzz-never-present' }): CapsuleInvariantRule {
  return {
    id,
    summary: `Rule ${id}`,
    paths: [...paths],
    effect: 'blocking',
    source: { kind: 'shipped', reference: 'catalog', digest: 'a'.repeat(64) },
    enforcement: { mode: 'check', tree: JSON.stringify(tree) },
  };
}

function capsuleOf(
  tasks: RemitCapsuleV1['graph']['tasks'],
  rules: readonly CapsuleInvariantRule[],
  scoped: boolean,
): RemitCapsuleV1 {
  const capsule = baseValidCapsule();
  capsule.graph.tasks = tasks;
  capsule.settlementContract.invariantPolicy = { evaluator: 'invariant-diff-v1', scoped, rules: [...rules] };
  capsule.settlementContract.invariantPolicyApproval = 'c'.repeat(64);
  return capsule;
}

function taskOf(id: string, files: readonly string[]): RemitCapsuleV1['graph']['tasks'][number] {
  const base = baseValidCapsule().graph.tasks[0];
  if (base === undefined) throw new Error('The fixture capsule has no task');
  return {
    ...base,
    taskId: id,
    title: id,
    taskContext: {
      taskId: id,
      title: id,
      instructions: 'Keep the behavior.',
      files: [...files],
      testFiles: [],
      acceptance: ['The task holds.'],
      riskTier: 'low',
      boundaryTouching: false,
      testLayer: 'unit',
      blockedBy: [],
      source: {
        reference: 'design.md',
        digest: 'b'.repeat(64),
        span: { start: 0, end: 1, startLine: 1, endLine: 1 },
      },
      resultContractRef: id,
      knowledgeSlice: { invariantIds: [], adrRefs: [], symbols: [], files: [] },
    },
  };
}

function namesOf(paths: readonly string[]): string {
  return paths.flatMap((file) => ['M', file]).join('\0') + '\0';
}

describe('evaluatePinnedPolicy', () => {
  /**
   * Two tasks each own one file. The critic reads each file on its own.
   * Both rules pass when the combined diff is over 512 KiB.
   */
  it('EvaluatePolicy_ALargeFeature_JudgesEachTask', async () => {
    const calls: number[] = [];
    const capsule = capsuleOf(
      [taskOf('task-a', ['src/a.ts']), taskOf('task-b', ['src/b.ts'])],
      [rule('P-1'), rule('P-2')],
      false,
    );
    const judged = await evaluatePinnedPolicy({
      capsule,
      claim,
      localOperator: false,
      gitPath: 'git',
      scope: SCOPE,
      ref: 'feature/policy',
      base: 'a'.repeat(40),
      tip: 'b'.repeat(40),
      phase: 'review',
      readGit: {
        nameStatus: async () => ({ kind: 'observed', value: namesOf(['src/a.ts', 'src/b.ts']) }),
        policyDiff: async (_identity, _base, _tip, paths) => {
          calls.push(paths.length);
          if (paths.length > 1) return { kind: 'observed', value: 'x'.repeat(MAX_INPUT_BYTES + 8) };
          return { kind: 'observed', value: `+ ok ${paths[0] ?? ''}\n` };
        },
      },
    });
    expect(judged.failure).toBeUndefined();
    expect(calls.every((count) => count === 1)).toBe(true);
    expect(judged.evidence?.results.map((result) => result.outcome)).toEqual(['passed', 'passed']);
    expect(judged.evidence?.inputs).toHaveLength(1);
    expect(judged.evidence?.inputs.every((input) => Buffer.byteLength(input.diff) <= MAX_INPUT_BYTES)).toBe(true);
  });

  /** Small task diffs share one record, so 33 rules over distinct pairs of 12 files stay under the 64-record cap. */
  it('EvaluatePolicy_ManySmallTaskDiffs_PackIntoFewRecords', async () => {
    const files = Array.from({ length: 12 }, (_item, index) => `src/f${index}.ts`);
    const pairs: string[][] = [];
    for (let left = 0; left < files.length && pairs.length < 33; left += 1) {
      for (let right = left + 1; right < files.length && pairs.length < 33; right += 1) pairs.push([files[left] ?? '', files[right] ?? '']);
    }
    const capsule = capsuleOf(
      files.map((file, index) => taskOf(`task-${index}`, [file])),
      pairs.map((pair, index) => rule(`P-${index}`, pair)),
      false,
    );
    const judged = await evaluatePinnedPolicy({
      capsule,
      claim,
      localOperator: false,
      gitPath: 'git',
      scope: SCOPE,
      ref: 'feature/policy',
      base: 'a'.repeat(40),
      tip: 'b'.repeat(40),
      phase: 'review',
      readGit: {
        nameStatus: async () => ({ kind: 'observed', value: namesOf(files) }),
        policyDiff: async (_identity, _base, _tip, paths) => ({ kind: 'observed', value: paths.map((file) => `+ ok ${file}\n`).join('') }),
      },
    });
    expect(judged.failure).toBeUndefined();
    expect(judged.evidence?.results.map((result) => result.outcome)).toEqual(pairs.map(() => 'passed'));
    expect(judged.evidence?.inputs).toHaveLength(33);
  });

  /**
   * One path whose diff cannot be split leaves that rule unresolved.
   * A later rule with a small diff still passes.
   */
  it('EvaluatePolicy_OneOversizedPath_LeavesTheOtherRule', async () => {
    const capsule = capsuleOf(
      [taskOf('task-a', ['src/big.ts']), taskOf('task-b', ['src/small.ts'])],
      [rule('P-big', ['src/big.ts']), rule('P-small', ['src/small.ts'])],
      false,
    );
    const judged = await evaluatePinnedPolicy({
      capsule,
      claim,
      localOperator: false,
      gitPath: 'git',
      scope: SCOPE,
      ref: 'feature/policy',
      base: 'a'.repeat(40),
      tip: 'b'.repeat(40),
      phase: 'review',
      readGit: {
        nameStatus: async () => ({ kind: 'observed', value: namesOf(['src/big.ts', 'src/small.ts']) }),
        policyDiff: async (_identity, _base, _tip, paths) => ({
          kind: 'observed',
          value: paths[0] === 'src/big.ts' ? 'x'.repeat(MAX_INPUT_BYTES + 8) : '+ ok\n',
        }),
      },
    });
    const byId = new Map(judged.evidence?.results.map((result) => [result.id, result.outcome]));
    expect(byId.get('P-big')).toBe('unresolved');
    expect(byId.get('P-small')).toBe('passed');
    expect(judged.evidence?.results.find((result) => result.id === 'P-big')?.detail).toContain('512 KiB');
  });

  /**
   * A rule reads the whole diff of its paths, not one piece at a time.
   * A required line in the second task satisfies a `not` check, and a threshold counts across both tasks.
   */
  it('EvaluatePolicy_SplitDiff_KeepsWholeDiffMeaning', async () => {
    const capsule = capsuleOf(
      [taskOf('task-a', ['src/a.ts']), taskOf('task-b', ['src/b.ts'])],
      [
        rule('P-need', [], { not: { kind: 'grep', pattern: 'required-marker' } }),
        rule('P-count', [], { kind: 'structural', pattern: 'counted-line', threshold: 1 }),
      ],
      false,
    );
    const section = (file: string, body: string): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${body}\n`;
    const judged = await evaluatePinnedPolicy({
      capsule,
      claim,
      localOperator: false,
      gitPath: 'git',
      scope: SCOPE,
      ref: 'feature/policy',
      base: 'a'.repeat(40),
      tip: 'b'.repeat(40),
      phase: 'review',
      readGit: {
        nameStatus: async () => ({ kind: 'observed', value: namesOf(['src/a.ts', 'src/b.ts']) }),
        policyDiff: async (_identity, _base, _tip, paths) => ({
          kind: 'observed',
          value: paths.map((file) => section(file, file === 'src/a.ts' ? '+ counted-line' : '+ required-marker\n+ counted-line')).join(''),
        }),
      },
    });
    const byId = new Map(judged.evidence?.results.map((result) => [result.id, result.outcome]));
    expect(byId.get('P-need')).toBe('passed');
    expect(byId.get('P-count')).toBe('failed');
  });

  /** The scope finding lists every path outside the plan. */
  it('EvaluatePolicy_Scope_ListsEveryOutsidePath', async () => {
    const outside = Array.from({ length: 9 }, (_item, index) => `src/out-${index}.ts`);
    const capsule = capsuleOf([taskOf('task-a', ['src/kept.ts'])], [rule('P-1')], true);
    const judged = await evaluatePinnedPolicy({
      capsule,
      claim,
      localOperator: false,
      gitPath: 'git',
      scope: SCOPE,
      ref: 'feature/policy',
      base: 'a'.repeat(40),
      tip: 'b'.repeat(40),
      phase: 'review',
      readGit: {
        nameStatus: async () => ({ kind: 'observed', value: namesOf(outside) }),
        policyDiff: async () => { throw new Error('scope returns before a diff'); },
      },
    });
    expect(judged.failure).toContain('Changed paths exceed the approved policy scope');
    for (const file of outside) expect(judged.failure).toContain(file);
  });

  const judgeUnscoped = (policy: { rules: CapsuleInvariantRule[]; unplannedRules?: CapsuleInvariantRule[] }, lines: Readonly<Record<string, string>>,
    critic: CriticClaim = claim) => {
    const capsule = capsuleOf([taskOf('task-a', ['src/a.ts'])], policy.rules, false);
    capsule.settlementContract.invariantPolicy = { evaluator: 'invariant-diff-v1', approvalMode: 'agent', scoped: false, ...policy };
    return evaluatePinnedPolicy({
      capsule, claim: critic, localOperator: true, gitPath: 'git', scope: SCOPE, ref: 'refs/heads/main',
      base: 'a'.repeat(40), tip: claim.reviewedTip, phase: 'review',
      readGit: {
        nameStatus: async () => ({ kind: 'observed', value: namesOf(Object.keys(lines)) }),
        policyDiff: async (_identity, _base, _tip, paths) => ({ kind: 'observed', value: paths.map(file =>
          `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+${lines[file] ?? ''}\n`).join('') }),
      },
    });
  };
  const forbid = { kind: 'grep', pattern: 'FORBIDDEN' };
  const outcomes = (judged: Awaited<ReturnType<typeof judgeUnscoped>>) => judged.evidence?.results.map(({ id, outcome }) => [id, outcome]);

  /** The one task plans `src/a.ts`. An unplanned rule gives a result only when the work changes a file that it covers. */
  it('EvaluatePolicy_AnUnplannedRule_JudgesOnlyTheFilesThatReachIt', async () => {
    const policy = { rules: [rule('P-1')], unplannedRules: [rule('DB', ['src/db/**'], forbid)] };
    expect(outcomes(await judgeUnscoped(policy, { 'src/a.ts': 'FORBIDDEN' }))).toEqual([['P-1', 'passed']]);
    expect(outcomes(await judgeUnscoped(policy, { 'src/a.ts': 'ok', 'src/db/x.ts': 'ok' }))).toEqual([['P-1', 'passed'], ['DB', 'passed']]);
    const broken = await judgeUnscoped(policy, { 'src/a.ts': 'ok', 'src/db/x.ts': 'FORBIDDEN' });
    expect(outcomes(broken)).toEqual([['P-1', 'passed'], ['DB', 'failed']]);
    expect(broken.failure).toContain('DB failed');
  });

  /** A design rule of a task also fails for a match in a file that no task plans. */
  it('EvaluatePolicy_ADesignRule_ReadsTheFilesOutsideThePlan', async () => {
    const design: CapsuleInvariantRule = { ...rule('T-1', ['src/a.ts'], forbid), taskId: 'task-a',
      source: { kind: 'design', reference: 'design.md', digest: 'a'.repeat(64) } };
    expect(outcomes(await judgeUnscoped({ rules: [design] }, { 'src/a.ts': 'ok', 'src/b.ts': 'ok' }))).toEqual([['T-1', 'passed']]);
    expect(outcomes(await judgeUnscoped({ rules: [design] }, { 'src/a.ts': 'ok', 'src/b.ts': 'FORBIDDEN' }))).toEqual([['T-1', 'failed']]);
  });

  /** An advisory rubric outside the plan that nobody answered blocks nothing and leaves the other audit answers valid. */
  it('EvaluatePolicy_AnUnansweredAdvisoryRubric_DoesNotBlock', async () => {
    const audit = (id: string, paths: string[], effect: 'blocking' | 'advisory'): CapsuleInvariantRule => ({ ...rule(id, paths), effect,
      enforcement: { mode: 'audit', rubric: `Review ${id}`, delegable: true } });
    const judged = await judgeUnscoped({ rules: [audit('A', ['src/a.ts'], 'blocking')], unplannedRules: [audit('B', ['src/db/**'], 'advisory')] },
      { 'src/a.ts': 'ok', 'src/db/x.ts': 'ok' }, { ...claim, invariantAudit: { results: [{ id: 'A', verdict: 'satisfied', quote: '+ok' }] } });
    expect(judged.failure).toBeUndefined();
    expect(outcomes(judged)).toEqual([['A', 'passed'], ['B', 'unresolved']]);
    expect(judged.evidence?.results[1]?.detail).toContain('Review B');
  });

  /** An unscoped policy still refuses a change to the catalog that supplied one of its rules. */
  it('EvaluatePolicy_AnUnplannedCatalogEdit_IsRefused', async () => {
    const owned: CapsuleInvariantRule = { ...rule('C', ['src/db/**']), source: { kind: 'catalog', reference: 'team.md', digest: 'a'.repeat(64) } };
    const judged = await judgeUnscoped({ rules: [], unplannedRules: [owned] }, { 'src/a.ts': 'ok', 'team.md': 'ok', 'src/other.ts': 'ok' });
    expect(judged.failure).toContain('["team.md"]');
  });
});

it('checks every quote before issuing a digest and delegates only satisfied verdicts', async () => {
  const review = (quote: string, delegable: boolean, verdict: 'satisfied' | 'violated' = 'satisfied') => evaluatePinnedPolicy({
    capsule: capsuleOf([taskOf('task-a', ['a'])], [{ ...rule('A'), enforcement: { mode: 'audit', rubric: 'Review a', delegable } }], true),
    scope: SCOPE, ref: 'refs/heads/main', phase: 'review', base: 'a'.repeat(40), tip: claim.reviewedTip, gitPath: 'git',
    claim: { ...claim, invariantAudit: { results: [{ id: 'A', quote, verdict }] } }, localOperator: false,
    readGit: { nameStatus: async () => ({ kind: 'observed', value: namesOf(['a']) }),
      policyDiff: async () => ({ kind: 'observed', value: '+added\n' }) },
  });
  expect((await review('added', false)).failure).not.toContain('approval digest');
  expect((await review('+added', false)).failure).toContain('approval digest');
  expect((await review('+added', true)).failure).toBeUndefined();
  expect((await review('+added', true, 'violated')).failure).toContain('approval digest');
});

it('locates duplicate diff lines on the correct side of each hunk', async () => {
  const { auditLocations } = await import('../../../../src/verbs/settle/diagnostics.js');
  const inputs = [{ ids: ['A'], diff: '--- a/file\n+++ b/file\n@@ -5,2 +5,3 @@\n unchanged\n-  old\n+  new\n+  new\n' }];
  expect(auditLocations(inputs, 'A', '-  old')).toMatchObject([{ file: 'file', line: 6, text: '  old', prefix: '-' }]);
  expect(auditLocations(inputs, 'A', '+  new').map(match => match.line)).toEqual([6, 7]);
  expect(auditLocations(inputs, 'B', '+  new')).toEqual([]);
});
