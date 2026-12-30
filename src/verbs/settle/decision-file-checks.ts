/** Runs approved decision and requirement tests against the integration tip with perturbation checks. */
import { earlierCheckedDecisions } from '../../projections/views/design-units/read.js';
import { settledBundleRefOf } from '../../projections/views/design-units/settled.js';
import { decodeSettlementBundle } from './settlement-bundle.js';
import {
  boundFileChecksOf,
  boundTestgenChecksOf,
  compareCheckTables,
  MAX_CHANGED_BYTES,
  MAX_CHANGED_FILES,
  taskCheckPaths,
  type BoundTestgenRequest,
} from './check-tables.js';
import { classifyBaseFailure, perturbationSummary, perturbCheckCases } from './oracle-perturbation.js';
import type { SettlementClaim } from './adjudicate.js';
import type { CheckedDecision, PerturbationSummary } from '../../contract/verification/decision-run.js';
import type { EventStore } from '../../events/store.js';
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import type { RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import { canonicalCheckJson, type UnitKind } from '../../workflow/design-record/decision-check.js';
import { runApprovedCheck } from '../verification/check-executor.js';
import { createGitObserver } from '../../utils/git-observer.js';

interface ScheduledCheck {
  readonly taskId: string;
  readonly unitKind: UnitKind;
  readonly decisionId: string;
  readonly path: string;
  readonly priorBlob?: string;
  readonly request?: BoundTestgenRequest;
}

/** Run counterfactual perturbations on a testgen check and return its summary or failure reason. */
async function verifyPerturbations(params: {
  readonly eventStore: EventStore;
  readonly streamId: string;
  readonly operationId: string;
  readonly checkout: string;
  readonly integrationRef: string;
  readonly tip: string;
  readonly profileDigest: string;
  readonly probeArgv: readonly string[];
  readonly append: readonly string[];
  readonly path: string;
  readonly label: string;
  readonly decisionId: string;
  readonly request: BoundTestgenRequest;
}): Promise<string | PerturbationSummary> {
  const perturbed = perturbCheckCases(params.request.domain, params.request.cases);
  let killedCases = 0;
  const survivedIndices: number[] = [];

  for (const item of perturbed) {
    const overrideExpectedJson = JSON.stringify(item.perturbedExpected);
    const attempt = contentDigest([
      params.operationId,
      params.tip,
      params.decisionId,
      params.path,
      'perturb',
      item.caseIndex,
      canonicalCheckJson(item.perturbedExpected),
    ]);
    const run = await runApprovedCheck({
      eventStore: params.eventStore,
      streamId: params.streamId,
      operation: 'integration-suite',
      checkout: params.checkout,
      workspace: 'disposable-copy',
      integration: { ref: params.integrationRef, tip: params.tip, attempt },
      selection: [params.path],
      profileDigest: params.profileDigest,
      plan: { operation: 'integration-suite', legs: [{ name: 'decision', kind: 'probe', argv: [...params.probeArgv] }] },
    }, (session) =>
      session.run({
        leg: 0,
        append: [...params.append],
        env: {
          REMIT_PERTURB_CASE_INDEX: String(item.caseIndex),
          REMIT_OVERRIDE_EXPECTED_JSON: overrideExpectedJson,
          REMIT_PERTURB_PROPERTY_REF: params.request.propertyRef,
        },
      }),
    );
    if (run.kind === 'refused') {
      return `${params.label} ${params.decisionId} perturbation check could not run at ${params.tip}: ${run.reason}`;
    }
    if (run.value.end !== 'exited') {
      return `${params.label} ${params.decisionId} perturbation check did not exit cleanly at ${params.tip} (${run.value.end}).`;
    }
    if (run.value.exitCode !== 0) {
      const combinedOutput = `${run.value.stdout}\n${run.value.stderr}`;
      const failureKind =
        combinedOutput.trim().length > 0
          ? classifyBaseFailure(combinedOutput, run.value.exitCode ?? undefined)
          : undefined;
      if (failureKind === 'runner-error') {
        return `${params.label} ${params.decisionId} perturbation check hit a runner error at ${params.tip} (exit ${run.value.exitCode}).`;
      }
      killedCases += 1;
    } else {
      survivedIndices.push(item.caseIndex);
    }
  }

  const summary = perturbationSummary(perturbed.length, killedCases);
  if (!summary.passed) {
    return `${params.label} ${params.decisionId} failed counterfactual perturbation (check-vacuous-binding): ` +
      `binding in ${params.path} survived ${perturbed.length - killedCases}/${perturbed.length} perturbed case(s) ` +
      `(indices: ${survivedIndices.join(', ')}).`;
  }
  return summary;
}

/**
 * The named tasks that need a decision check at the integration tip.
 * Such a task has a bound check, or an earlier verified decision names its files.
 * A settlement that ran no such check holds these tasks, because a later batch checks only the tasks that it claims.
 */
export function tasksWithDecisionChecks(
  eventStore: EventStore, capsule: RemitCapsuleV1, streamId: string, taskIds: readonly string[],
): string[] {
  return capsule.graph.tasks.filter(({ taskId, taskContext }) => {
    if (!taskIds.includes(taskId)) return false;
    if (boundFileChecksOf(capsule, taskId).length > 0 || boundTestgenChecksOf(capsule, taskId).length > 0) return true;
    const paths = [...(taskContext?.files ?? []), ...(taskContext?.testFiles ?? [])];
    return paths.length > 0 && earlierCheckedDecisions(eventStore, streamId, paths).length > 0;
  }).map(({ taskId }) => taskId);
}

/** Execute all bound decision and requirement checks against the integration tip. */
export async function decisionFileFailure(
  eventStore: EventStore, capsule: RemitCapsuleV1, streamId: string, operationId: string,
  taskIds: readonly string[], claims: readonly SettlementClaim[], gitPath: string, tip: string,
  coordinateOf: (taskId: string) => { diffBaseCommit: string; observedHeadCommit: string } | undefined,
): Promise<string | CheckedDecision[]> {
  const results: CheckedDecision[] = [];
  const tasks = capsule.graph.tasks.filter(task => taskIds.includes(task.taskId));
  const checks: ScheduledCheck[] = [];
  const scheduledKeys = new Set<string>();
  const addCheck = (entry: ScheduledCheck): void => {
    const key = `${entry.taskId}\u0000${entry.decisionId}\u0000${entry.path}\u0000${entry.priorBlob ?? ''}`;
    if (scheduledKeys.has(key)) return;
    scheduledKeys.add(key);
    checks.push(entry);
  };

  for (const task of tasks) {
    for (const fileCheck of boundFileChecksOf(capsule, task.taskId)) {
      addCheck({ ...fileCheck, taskId: task.taskId });
    }
  }

  const paths = tasks.flatMap(task => [...(task.taskContext?.files ?? []), ...(task.taskContext?.testFiles ?? [])]);
  const previous = paths.length ? earlierCheckedDecisions(eventStore, streamId, paths) : [];
  const hasTestgen = tasks.some(task => boundTestgenChecksOf(capsule, task.taskId).length > 0);
  if (!previous.length && !checks.length && !hasTestgen) return results;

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
        addCheck({ taskId: run.taskId, unitKind: 'decision', decisionId: prior.reference, path: run.testPath, priorBlob: run.testBlob });
      }
    }
  }

  for (const task of tasks) {
    const generated = boundTestgenChecksOf(capsule, task.taskId);
    if (!generated.length) continue;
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
    const { mismatches, paths: matchedPaths } = compareCheckTables(generated, sources);
    for (const { unitKind, decisionId, request } of generated) {
      const label = unitKind === 'requirement' ? 'Requirement' : 'Decision';
      const matching = matchedPaths.get(decisionId);
      if (!matching || matching.length === 0) {
        return `${label} ${decisionId} needs at least one declared emitted test at ${tip}.`;
      }
      const mismatch = mismatches.find(finding => finding.decisionId === decisionId);
      if (mismatch) return mismatch.message;
      for (const path of matching) {
        addCheck({ unitKind, decisionId, path, taskId: task.taskId, request });
      }
    }
  }

  const checkCountByDecision = new Map<string, number>();
  for (const check of checks) {
    const key = `${check.taskId}:${check.decisionId}`;
    checkCountByDecision.set(key, (checkCountByDecision.get(key) ?? 0) + 1);
  }

  const profileDigest = contentDigest(verificationProfile);
  for (const { unitKind, decisionId, path, taskId, priorBlob, request } of checks) {
    const label = unitKind === 'requirement' ? 'Requirement' : 'Decision';
    if (!files.value.has(path)) return `The approved test ${path} for ${label.toLowerCase()} ${decisionId} is missing at ${tip}.`;
    const tipBlob = files.value.get(path);
    if (priorBlob && priorBlob !== tipBlob) return `The banked test of live ${label.toLowerCase()} ${decisionId} changed at ${tip}.`;
    const append = probe.files === 'after-separator' ? ['--', path] : [path];
    const argv = [...probe.command.argv, ...append];
    const claimedBase = priorBlob ? undefined : claims.find(claim => claim.taskId === taskId)?.baseRuns?.find(run => run.decisionId === decisionId);
    const multiMatch = (checkCountByDecision.get(`${taskId}:${decisionId}`) ?? 0) > 1;
    const base =
      claimedBase !== undefined && (!multiMatch || JSON.stringify(argv) === JSON.stringify(claimedBase.argv))
        ? claimedBase
        : undefined;
    if (base && (base.baseCommit !== capsule.settlementContract.taskVerification?.[taskId]?.baseCommit
      || base.testBlob !== tipBlob || JSON.stringify(argv) !== JSON.stringify(base.argv)
      || (base.exitCode !== 0 && !probe.failureExitCodes.codes.includes(base.exitCode)))) {
      return `The worker evidence for ${label.toLowerCase()} ${decisionId} does not match the pinned base, test bytes, command or failure codes.`;
    }
    const baseFailureKind = base && base.exitCode !== 0
      ? (base.baseFailureKind ?? classifyBaseFailure(base.output, base.exitCode))
      : undefined;

    const attempt = contentDigest([operationId, tip, decisionId, path]);
    const run = await runApprovedCheck({
      eventStore, streamId, operation: 'integration-suite', checkout: scope.checkout, workspace: 'disposable-copy',
      integration: { ref: integration.ref, tip, attempt }, selection: [path], profileDigest,
      plan: { operation: 'integration-suite', legs: [{ name: 'decision', kind: 'probe', argv: [...probe.command.argv] }] },
    }, session => session.run({ leg: 0, append }));
    if (run.kind === 'refused') return `${label} ${decisionId} could not run at ${tip}: ${run.reason}`;
    if (run.value.end !== 'exited' || run.value.exitCode !== 0) {
      return `${label} ${decisionId} failed its approved test ${path} at ${tip} (${run.value.end}, exit ${run.value.exitCode}).`;
    }

    let perturbation: PerturbationSummary | undefined;
    if (request !== undefined && !priorBlob && request.cases.length > 0) {
      const perturbed = await verifyPerturbations({
        eventStore, streamId, operationId, checkout: scope.checkout, integrationRef: integration.ref,
        tip, profileDigest, probeArgv: probe.command.argv, append, path, label, decisionId, request,
      });
      if (typeof perturbed === 'string') return perturbed;
      perturbation = perturbed;
    }

    if (base) {
      results.push({
        taskId,
        decisionId,
        testPath: path,
        testBlob: base.testBlob,
        repository: scope.repository,
        baseCommit: base.baseCommit,
        baseOutcome: base.exitCode === 0 ? 'passed' : 'failed',
        ...(baseFailureKind === undefined ? {} : { baseFailureKind }),
        finalCommit: tip,
        finalObservation: run.observation,
        ...(perturbation === undefined ? {} : { perturbation }),
      });
    } else if (perturbation !== undefined) {
      const taskBaseCommit = capsule.settlementContract.taskVerification?.[taskId]?.baseCommit;
      if (taskBaseCommit !== undefined && tipBlob !== undefined) {
        results.push({
          taskId,
          decisionId,
          testPath: path,
          testBlob: tipBlob,
          repository: scope.repository,
          baseCommit: taskBaseCommit,
          finalCommit: tip,
          finalObservation: run.observation,
          perturbation,
        });
      }
    }
  }
  return results;
}
