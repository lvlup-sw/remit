/**
 * Settle compares the cases of the emitted test of a decision check with the approved table, by digest and with no test run.
 * A changed case leaves the task unresolved with a finding that names the decision. An unchanged emitted test gives no finding.
 * @oracle-sources: ../../src/verbs/settle/check-tables.ts, the testgen emitter for the bound request, a real settle over a prepared capsule
 */
import { symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemitCapsuleV1 } from '../../src/contract/capsule/remit-capsule.js';
import * as checkTables from '../../src/verbs/settle/check-tables.js';
import * as integrationAttempts from '../../src/verbs/settle/integration-attempts.js';
import * as integrationChecks from '../../src/verbs/settle/decision-file-checks.js';
import { compareCheckTables } from '../../src/verbs/settle/check-tables.js';
import { dispatch as testgen } from '../../src/testgen/contract/operations.js';
import { qualifiedVersions } from '../../src/testgen/contract/targets.js';
import type { DesignDecision } from '../../src/workflow/design-record/schema.js';
import {
  STREAM,
  baseValidCapsule,
  bundleOf,
  closeStore,
  openSeededStore,
  passingClaim,
  preparedCapsules,
  receiptOf,
  repository,
  seedPrepared,
  settle,
  withVersion,
} from '../helpers/capsule/settle-handler-fixture.js';

const VERSION = 90;
const EMITTED = 'tests/badge.test.ts';
const TABLE = [{ input: '0', expected: '0' }, { input: '99', expected: '99' }, { input: '100', expected: '99+' }];

const DECISIONS: readonly DesignDecision[] = [{
  id: 'D-badge', question: 'Badge text for a large count?', default: 'Show 99+ over 99.', status: 'approved', appliesTo: ['DR-1'], round: 1,
  check: { kind: 'testgen', cases: TABLE, domain: {
    input: { kind: 'integer', min: '0', max: '1000' },
    expected: { kind: 'string', alphabet: '0123456789+', minLength: 1, maxLength: 4 },
  } },
}];

/** The base capsule at design version `design-v1`. */
function checkCapsule(): RemitCapsuleV1 {
  const capsule = withVersion(baseValidCapsule(), VERSION);
  return { ...capsule, identity: { ...capsule.identity, designVersion: 'design-v1' } };
}

/** The check that the capsule binds to `task-verify`. */
function boundCheck() {
  const check = preparedCapsules.get(VERSION)?.graph.tasks.find(node => node.taskId === 'task-verify')?.taskContext?.boundKnowledge?.checks?.[0];
  if (check === undefined) throw new Error('the capsule binds no check to task-verify');
  return check;
}

/** The text of a test that testgen emits for the request and framework. */
function emittedTest(request = boundCheck().request, framework: keyof typeof qualifiedVersions = 'vitest'): string {
  const target = framework === 'tunit'
    ? { path: 'tests/BadgeTests.cs', project: 'tests/Tests.csproj', namespace: 'Badge.Tests', className: 'BadgeTests', binding: 'Badge.Binding' }
    : { path: EMITTED, bindingModule: 'src/badge-binding.ts' };
  const result = testgen('generate_property_tests', { ...request, framework, frameworkVersion: qualifiedVersions[framework][0], target });
  if (!result.ok) throw new Error(JSON.stringify(result));
  const lines = result.patch.split('\n');
  return `${lines.slice(lines.findIndex(line => line.startsWith('@@')) + 1).filter(line => line.startsWith('+')).map(line => line.slice(1)).join('\n')}\n`;
}

/** Commits the emitted test into the worktree of `task-verify` and lands it on the integration branch. */
async function commitEmitted(text: string, limit = 99): Promise<void> {
  await repository.commitIn('task-verify', {
    [EMITTED]: text,
    ".gitignore": "node_modules\n",
    'package.json': JSON.stringify({ private: true, scripts: { 'test:files': 'vitest run' } }),
    'src/badge-binding.ts': [
      "export const isValid = (row: {input: string}) => /^\\d+$/.test(row.input);",
      `export const observe = (row: {input: string}) => Number(row.input) > ${limit} ? '99+' : row.input;`,
      'export const predicate = (row: {expected: string}, value: string) => row.expected === value;',
    ].join('\n'),
  });
  await repository.land('task-verify');
}

beforeEach(async () => {
  await openSeededStore();
  await symlink(resolve(import.meta.dirname, '../../node_modules'), join(repository.checkout, 'node_modules'), 'dir');
  await seedPrepared(checkCapsule(), [], DECISIONS, { bindKnowledge: true });
});

afterEach(closeStore);

describe('a decision check at settle', () => {
  /** The bound request holds the approved table under the unit reference of the decision. */
  it('Prepare_BindsTheRequestOfTheApprovedTable_UnderTheUnitReference', () => {
    const checks = preparedCapsules.get(VERSION)?.graph.tasks.find(node => node.taskId === 'task-verify')?.taskContext?.boundKnowledge?.checks;
    expect(checks?.map(({ decisionId, request }) => [decisionId, request.propertyRef, request.cases])).toEqual([
      ['D-badge', `${STREAM}#D-badge@1`, TABLE],
    ]);
  });

  /** An emitted test with one changed expected value leaves the task unresolved, and the finding names the decision. */
  it('Settle_EmittedTestWithAChangedExpectedValue_LeavesTheTaskUnresolvedWithAFinding', async () => {
    const text = emittedTest();
    const edited = text.replace('\\"expected\\":\\"99+\\"', '\\"expected\\":\\"100\\"');
    expect(edited).not.toBe(text);
    await commitEmitted(edited);
    const receipt = receiptOf(await settle({ featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-edited', claims: [passingClaim()] }));
    expect(receipt.findings.map(finding => [finding.kind, finding.subject, finding.at])).toEqual([
      ['check-table-mismatch', 'task-verify', 'claims[0].checks.D-badge'],
    ]);
    expect(receipt.findings[0]?.message).toContain('"D-badge"');
    expect(receipt.findings[0]?.message).toContain(EMITTED);
    expect(receipt.acceptedTasks).toEqual([]);
  });

  /** Interrupt after the segment commits, then retry with a corrected file in the worker checkout. */
  it('attributes a missing check to the replayed task using its committed head', async () => {
    await commitEmitted('export const unrelated = 1;');
    const batch = { featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-replayed', claims: [passingClaim()] };
    const local = vi.spyOn(checkTables, 'observeCheckTables').mockResolvedValueOnce(new Map());
    const integration = vi.spyOn(integrationChecks, 'decisionFileFailure').mockRejectedValueOnce(new Error('interrupted settlement'));
    try {
      await expect(settle(batch)).rejects.toThrow('interrupted settlement');
    } finally {
      integration.mockRestore();
      local.mockRestore();
    }
    await repository.commitIn('task-verify', { [EMITTED]: emittedTest() });
    const receipt = receiptOf(await settle(batch));
    expect(receipt.findings).toEqual([expect.objectContaining({ kind: 'check-table-mismatch', subject: 'task-verify',
      message: expect.stringContaining('No emitted test') })]);
  });

  /** A completed claim cannot omit its bound decision check. */
  it('Settle_MissingBoundTest_LeavesTheTaskUnresolved', async () => {
    await commitEmitted('export const unrelated = 1;');
    const receipt = receiptOf(await settle({ featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-absent', claims: [passingClaim()] }));
    expect(receipt.findings).toEqual([expect.objectContaining({ kind: 'check-table-mismatch', subject: 'task-verify',
      at: 'claims[0].checks.D-badge', message: expect.stringContaining('No emitted test') })]);
    expect(receipt.acceptedTasks).toEqual([]);
  });

  it('Settle_ApprovedCasesWithBrokenBehavior_NamesTheFailedDecision', async () => {
    await commitEmitted(emittedTest(), 100);
    const receipt = receiptOf(await settle({ featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-red', claims: [passingClaim()] }));
    expect(receipt.findings).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('Decision D-badge failed') })]));
    expect(receipt.acceptedTasks).toEqual([]);
    expect(receipt.unresolved).toEqual([expect.objectContaining({ taskId: 'task-verify', cause: 'verification-failed' })]);
  });

  /** A red suite keeps the task accepted, and the settlement records its passing decision check for later workflows. */
  it('Settle_RedSuiteWithAPassingDecisionCheck_KeepsTheTaskAndItsCheck', async () => {
    await commitEmitted(emittedTest());
    const attempt = integrationAttempts.runIntegrationAttempt;
    const red = vi.spyOn(integrationAttempts, 'runIntegrationAttempt').mockImplementationOnce(async request => {
      const result = await attempt(request);
      if (result.outcome.kind !== 'passed') throw new Error('the fixture suite must pass');
      return { ...result, outcome: { kind: 'failed', evidenceDigest: result.outcome.evidenceDigest, message: 'one unrelated test failed' } };
    });
    try {
      const receipt = receiptOf(await settle({ featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-red-suite', claims: [passingClaim()] }));
      expect(receipt).toMatchObject({ outcome: 'corrective-capsule', acceptedTasks: ['task-verify'],
        findings: [{ kind: 'integration-failed', message: expect.stringContaining('one unrelated test failed') }] });
      expect((await bundleOf(receipt)).checkedDecisions).toEqual([expect.objectContaining({ taskId: 'task-verify', decisionId: 'D-badge' })]);
    } finally {
      red.mockRestore();
    }
  });

  it('compares the tables of two checks in the same file independently', () => {
    const first = boundCheck();
    const second = { decisionId: 'D-other', request: { ...first.request, propertyRef: `${STREAM}#D-other@1`,
      cases: TABLE.slice(0, 2) } };
    const source = `${emittedTest(first.request)}
${emittedTest(second.request)}`;
    const unrelated = `export const ref = ${JSON.stringify(first.request.propertyRef)};
${String.raw`export const record = { version: 2, propertyRef: "\x41", method: "property" };`}`;
    const files = new Map([[EMITTED, source], ['src/other.ts', unrelated]]);
    expect(compareCheckTables([first, second], files)).toEqual({
      mismatches: [], paths: new Map([[first.decisionId, [EMITTED]], [second.decisionId, [EMITTED]]]),
    });
    files.set(EMITTED, `${emittedTest(first.request)}
${emittedTest({ ...second.request, cases: TABLE })}`);
    expect(compareCheckTables([first, second], files).mismatches.map(mismatch => mismatch.decisionId)).toEqual(['D-other']);
  });

  it.each(['vitest', 'node-test', 'bun-test', 'tunit'] as const)(
    'reads generated %s cases for an escaped property reference',
    (framework) => {
      const check = boundCheck();
      const escaped = { ...check, request: { ...check.request, propertyRef: 'feature#D-"\\é@1\u2028' } };
      const path = framework === 'tunit' ? 'tests/BadgeTests.cs' : EMITTED;
      const files = new Map([[path, emittedTest(escaped.request, framework)]]);
      expect(compareCheckTables([escaped], files)).toEqual({ mismatches: [], paths: new Map([[escaped.decisionId, [path]]]) });
    },
  );

  it('accepts a task with a small diff when the integration tip has more than 64 unrelated source changes', async () => {
    await commitEmitted(emittedTest());
    await repository.worktreeFor('unrelated', Object.fromEntries(Array.from({ length: 65 }, (_, index) =>
      [`src/unrelated-${index}.ts`, 'export {};\n'])));
    await repository.land('unrelated');
    const receipt = receiptOf(await settle({ featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-other-files', claims: [passingClaim()] }));
    expect(receipt.findings).toEqual([]);
    expect(receipt.acceptedTasks).toEqual(['task-verify']);
  });

  /** An emitted test that holds each approved case gives no finding, and the batch accepts the task. */
  it('Settle_EmittedTestWithTheApprovedCases_GivesNoFinding', async () => {
    await commitEmitted(emittedTest());
    const receipt = receiptOf(await settle({ featureId: STREAM, capsuleVersion: VERSION, batchId: 'batch-kept', claims: [passingClaim()] }));
    expect(receipt.findings).toEqual([]);
    expect(receipt.acceptedTasks).toEqual(['task-verify']);
  });
});
