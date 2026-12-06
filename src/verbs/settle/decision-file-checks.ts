/** Runs the named tests of accepted decisions against the exact integration commit. */
import { earlierCheckedDecisions } from '../../projections/views/design-units/read.js';
import { settledBundleRefOf } from '../../projections/views/design-units/settled.js';
import { decodeSettlementBundle } from './settlement-bundle.js';
import { compareCheckTables, MAX_CHANGED_BYTES, MAX_CHANGED_FILES, taskCheckPaths } from './check-tables.js';
import type { SettlementClaim } from './adjudicate.js';
import type { CheckedDecision } from '../../contract/verification/decision-run.js';
import type { EventStore } from '../../events/store.js';
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import type { RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import { runApprovedCheck } from '../verification/check-executor.js';
import { createGitObserver } from '../../utils/git-observer.js';

/** A refusal or failed check names its decision. Only the pinned probe command can execute. */
export async function decisionFileFailure(
  eventStore: EventStore, capsule: RemitCapsuleV1, streamId: string, operationId: string,
  taskIds: readonly string[], claims: readonly SettlementClaim[], gitPath: string, tip: string,
  coordinateOf: (taskId: string) => { diffBaseCommit: string; observedHeadCommit: string } | undefined,
): Promise<string | CheckedDecision[]> {
  const results: CheckedDecision[] = [];
  const tasks = capsule.graph.tasks.filter(task => taskIds.includes(task.taskId));
  const checks: { taskId: string; decisionId: string; path: string; priorBlob?: string }[] = tasks.flatMap(task => (task.taskContext?.boundKnowledge?.fileChecks ?? [])
    .map(check => ({ ...check, taskId: task.taskId })));
  const paths = tasks.flatMap(task => [...(task.taskContext?.files ?? []), ...(task.taskContext?.testFiles ?? [])]);
  const previous = paths.length ? earlierCheckedDecisions(eventStore, streamId, paths) : [];
  if (!previous.length && !checks.length && !tasks.some(task => task.taskContext?.boundKnowledge?.checks?.length)) return results;
  const { integration, scope, verificationProfile } = capsule.settlementContract;
  const probe = verificationProfile?.tests.probe;
  const observer = await createGitObserver(gitPath);
  if (!scope || !integration || !verificationProfile || probe?.command.state !== 'resolved' || probe.files === 'none') {
    return 'The named decision checks need a pinned test command that accepts test file paths.';
  }
  const files = await observer.treePaths({ checkout: scope.checkout, repository: scope.repository }, tip);
  if (files.kind !== 'observed') return files.reason;
  for (const prior of previous) {
    const [row] = await eventStore.query(prior.feature, { sinceSequence: prior.sequence - 1, limit: 1 });
    const ref = row?.sequence === prior.sequence ? settledBundleRefOf(row.data) : undefined;
    if (!ref) return `The verified check for ${prior.reference} has no settlement evidence.`;
    const batch = decodeSettlementBundle(await eventStore.bundleStore.resolve(ref.digest));
    for (const run of batch.checkedDecisions ?? []) {
      if (run.repository === scope.repository && run.decisionId === prior.id) {
        checks.push({ taskId: run.taskId, decisionId: prior.reference, path: run.testPath, priorBlob: run.testBlob });
      }
    }
  }
  for (const task of tasks) {
    const generated = task.taskContext?.boundKnowledge?.checks;
    if (!generated?.length) continue;
    const coordinate = coordinateOf(task.taskId);
    if (!coordinate) return `No verified diff coordinate was recorded for ${task.taskId}.`;
    const before = await observer.treePaths(scope, coordinate.diffBaseCommit);
    if (before.kind !== 'observed') return before.reason;
    const after = await observer.treePaths(scope, coordinate.observedHeadCommit);
    if (after.kind !== 'observed') return after.reason;
    const declared = taskCheckPaths(before.value, after.value, task.taskContext?.testFiles);
    if (declared.length > MAX_CHANGED_FILES) return `The decision check of ${task.taskId} exceeds the ${MAX_CHANGED_FILES}-file read limit.`;
    const read = await observer.treeFiles(scope, tip, declared.filter(path => files.value.has(path)), MAX_CHANGED_BYTES);
    if (read.kind !== 'observed') return read.reason;
    const sources = new Map([...read.value].map(([path, file]) => [path, file.bytes.toString('utf8')]));
    const { mismatches, paths } = compareCheckTables(generated, sources);
    for (const { decisionId } of generated) {
      const matching = paths.get(decisionId);
      if (matching?.length !== 1) return `Decision ${decisionId} needs exactly one declared emitted test at ${tip}.`;
      const mismatch = mismatches.find(finding => finding.decisionId === decisionId);
      if (mismatch) return mismatch.message;
      checks.push({ decisionId, path: matching[0]!, taskId: task.taskId });
    }
  }
  for (const { decisionId, path, taskId, priorBlob } of checks) {
    if (!files.value.has(path)) return `The approved test ${path} for decision ${decisionId} is missing at ${tip}.`;
    if (priorBlob && priorBlob !== files.value.get(path)) return `The banked test of live decision ${decisionId} changed at ${tip}.`;
    const base = priorBlob ? undefined : claims.find(claim => claim.taskId === taskId)?.baseRuns?.find(run => run.decisionId === decisionId);
    const append = probe.files === 'after-separator' ? ['--', path] : [path];
    const argv = [...probe.command.argv, ...append];
    if (base && (base.baseCommit !== capsule.settlementContract.taskVerification?.[taskId]?.baseCommit
      || base.testBlob !== files.value.get(path) || JSON.stringify(argv) !== JSON.stringify(base.argv)
      || (base.exitCode !== 0 && !probe.failureExitCodes.codes.includes(base.exitCode)))) {
      return `The worker evidence for decision ${decisionId} does not match the pinned base, test bytes, command or failure codes.`;
    }
    const attempt = contentDigest([operationId, tip, decisionId, path]);
    const run = await runApprovedCheck({
      eventStore, streamId, operation: 'integration-suite', checkout: scope.checkout, workspace: 'disposable-copy',
      integration: { ref: integration.ref, tip, attempt }, selection: [path], profileDigest: contentDigest(verificationProfile),
      plan: { operation: 'integration-suite', legs: [{ name: 'decision', kind: 'probe', argv: [...probe.command.argv] }] },
    }, session => session.run({ leg: 0, append }));
    if (run.kind === 'refused') return `Decision ${decisionId} could not run at ${tip}: ${run.reason}`;
    if (run.value.end !== 'exited' || run.value.exitCode !== 0) {
      return `Decision ${decisionId} failed its approved test ${path} at ${tip} (${run.value.end}, exit ${run.value.exitCode}).`;
    }
    if (base) results.push({ taskId, decisionId, testPath: path, testBlob: base.testBlob, repository: scope.repository, baseCommit: base.baseCommit, baseOutcome: base.exitCode === 0 ? 'passed' : 'failed',
      finalCommit: tip, finalObservation: run.observation });
  }
  return results;
}
