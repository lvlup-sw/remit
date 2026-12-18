/**
 * check_integration_suite: runs the `integration` term of the verification profile and judges the exit code.
 * A segment reads the pinned term, and a direct call resolves the term live at `repoRoot`.
 * The gate is a leaf of the high-tier task segment, and the policy skips it at each other tier.
 * The saga keeps one run for each wave.
 *
 * The suite runs with the store keys of a scratch directory, so its tests do not write the live store.
 * A verdict is not a tool error. Thus the result is `success: true` with the verdict in `data`.
 * The suite runs in the local approved-check executor, read-only in the checkout. The verdict reads the stored run.
 */

import { affectedLegs, probeArgv } from '../../config/verification-profile.js';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { execFailureFields, outputText, runCommandSync, type ExecFailureFields } from '../../utils/process.js';
import type { ToolResult } from '../../format.js';
import type { EventStore } from '../../events/store.js';
import type { ResolvedProjectConfig } from '../../config/resolve.js';
import type { RiskTier } from '../../workflow/verification-policy.js';
import { runDurableGateProducer } from './durable-gate-producer.js';
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import type { CheckPlan } from '../../contract/verification/harness-verification.js';
import {
  commandResultOf, namedFailuresOf, pendingOfDirectCall, PROBE_SCRATCH_PREFIX, probeTestEnvironment, refusedCheckResult, removeProbeScratch, runApprovedCheck,
  type CheckExecutor, type CheckSession, type LegObservation, type LegRequest,
} from '../verification/check-executor.js';
import { processObservationalGitPath } from '../../utils/git-tree.js';
import type { VerificationProfile } from '../../workflow/verification/profile.js';
import {
  observeCurrentCheckout,
  profileOf,
  profilePathOf,
  resolvePolicySkip,
  SKIPPED_BY_POLICY,
  WHOLE_SUITE_MAX_OUTPUT_BYTES,
  WHOLE_SUITE_TIMEOUT_MS,
  withProfileRoute,
  type ClosedGateVerdict,
  type ProfiledGateArgs,
} from './gate-utils.js';
import { runGatePreflight } from '../pure/gate-preflight.js';
import {
  NO_EXIT_STATUS,
  runIntegrationSuite,
  type IntegrationNoVerdictCause,
  type RunIntegrationSuiteResult,
} from '../pure/integration-suite.js';
import type { RunCommandFn, CommandResult } from '../pure/static-analysis.js';

interface CheckIntegrationSuiteArgs extends ProfiledGateArgs {
  readonly featureId: string;
  /**
   * The repository root for the suite. The gate uses a literal path as given.
   * `'auto'` resolves to the agent worktree of the calling delegation. When
   * absent, the gate uses `process.cwd()`. After a merge, it must point at the
   * worktree of the integration tip.
   */
  readonly repoRoot?: string;
  /**
   * The explicit worktree path, which `repoRoot:'auto'` uses first. When it is
   * absent, an `auto` root is refused.
   */
  readonly worktreePath?: string;
  readonly taskId?: string;
  readonly branch?: string;
  readonly baseBranch?: string;
  /**
   * The stamped risk tier of the task. With {@link boundaryTouching}, the gate skips itself when the
   * resolved verification sequence does not hold it. When either is absent, the gate runs.
   */
  readonly riskTier?: RiskTier;
  /** The stamped boundary-touching flag of the task. See {@link riskTier}. */
  readonly boundaryTouching?: boolean;
  /** The resolved project config. The dispatch adapter passes it, so the skip uses the same policy as the delegation stamp. */
  readonly projectConfig?: ResolvedProjectConfig;
}

interface CheckIntegrationSuiteResult extends ClosedGateVerdict {
  readonly passed: boolean;
  /** failedTests + loadFailures — the load cascade can never read as 0. */
  readonly failCount: number;
  /** Suites that failed before they collected a test. */
  readonly loadFailures: number;
  readonly failedTests: number;
  readonly failedSuites: number;
  readonly totalTests: number;
  readonly report: string;
  /**
   * True when the verdict is `indeterminate`. The gate then fails closed with `passed=false`
   * and `failCount>=1`. The flag tells callers that the counts are not authoritative.
   */
  readonly parseError: boolean;
  /**
   * The cause of a `parseError` that names the output of the command. `'spawn-failure'` means that
   * the test command did not start. `'shape-mismatch'` means that it ran, but the gate cannot parse the report.
   */
  readonly parseFailureKind?: 'spawn-failure' | 'shape-mismatch';
  /** The cause of an `indeterminate` verdict of a run. */
  readonly noVerdictCause?: IntegrationNoVerdictCause;
  /** Set only for a term that is not resolved. It is not a skip, so the segment halts. */
  readonly discriminant?: string;
  /** The reason of a term that is not resolved, with the path of the profile and the route of a remedy. */
  readonly reason?: string;
}

/**
 * OS errno codes that mean the child process did not start: `ENOENT` (no such
 * file), `EACCES` and `EPERM` (no permission), `ENOTDIR` (a path part is not a
 * directory), and `ENOMEM` (no memory to fork). A process that ran stays out of
 * the set. This includes a timeout, which gives `ETIMEDOUT`, and an output
 * overflow, which gives `ENOBUFS`. Both have no `status`.
 */
const SPAWN_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOTDIR',
  'ENOMEM',
]);

/**
 * True only for an execFileSync error that means the process did not start:
 * no numeric exit `status` and a code in {@link SPAWN_ERROR_CODES}. Exported
 * for unit tests.
 */
export function isSpawnFailure(err: { status?: unknown; code?: unknown }): boolean {
  return (
    typeof err.status !== 'number' &&
    typeof err.code === 'string' &&
    SPAWN_ERROR_CODES.has(err.code)
  );
}

/** The exit code of a command that did not start. It is the code that a shell gives for a command that it cannot run. */
const DID_NOT_START_EXIT = 127;

/** The exit code of a thrown runner error. A missing status is never a red exit, so it never maps to exit 1. */
function exitCodeOfFailure(failure: ExecFailureFields): number {
  if (typeof failure.status === 'number') return failure.status;
  return isSpawnFailure(failure) ? DID_NOT_START_EXIT : NO_EXIT_STATUS;
}

/** The result of a run with no scratch directory. The command did not start, so the code of the error is its `spawnError`. */
function scratchFailure(err: unknown): CommandResult {
  const { code } = execFailureFields(err);
  return {
    exitCode: DID_NOT_START_EXIT,
    stdout: '',
    stderr: err instanceof Error ? err.message : String(err),
    spawnError: typeof code === 'string' ? code : 'no-scratch-directory',
  };
}

/**
 * Wraps `runCommandSync` to match the RunCommandFn signature. It returns a non-zero exit as a CommandResult and does not throw.
 * The result carries the error code of the runner as `spawnError`, and the signal.
 * Thus a timeout, an overflow or a signal cannot read as a red exit.
 *
 * Each run gets a new scratch directory and the environment of {@link probeTestEnvironment}, and the runner deletes the directory after the run.
 * Thus the tests of a task cannot write the live store that settle writes in the same call.
 * The limits are the limits of a whole suite. A test sets a short time limit with `timeoutMs`.
 *
 * No gate route calls it, because the suite runs in the local executor.
 * @internal Exported so a test can run the real spawn and parse chain without the suite of this repository.
 */
export const execCommandRunner: RunCommandFn = (
  cmd: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
): CommandResult => {
  let scratchDir: string;
  try {
    scratchDir = mkdtempSync(path.join(os.tmpdir(), PROBE_SCRATCH_PREFIX));
  } catch (err: unknown) {
    return scratchFailure(err);
  }
  try {
    const output = runCommandSync(cmd, args, {
      encoding: 'utf-8',
      cwd: options?.cwd,
      env: probeTestEnvironment(process.env, scratchDir),
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: options?.timeoutMs ?? WHOLE_SUITE_TIMEOUT_MS,
      maxBuffer: WHOLE_SUITE_MAX_OUTPUT_BYTES,
    });
    return { exitCode: 0, stdout: outputText(output), stderr: '' };
  } catch (err: unknown) {
    const failure = execFailureFields(err);
    return {
      exitCode: exitCodeOfFailure(failure),
      stdout: outputText(failure.stdout),
      stderr: outputText(failure.stderr),
      ...(typeof failure.signal === 'string' ? { signal: failure.signal } : {}),
      ...(typeof failure.code === 'string' ? { spawnError: failure.code } : {}),
    };
  } finally {
    removeProbeScratch(scratchDir);
  }
};

/** Builds the carrier of a run. The report names the source of the profile, and the reason of a term that is not resolved names the route of a remedy. */
function suiteCarrier(
  args: CheckIntegrationSuiteArgs,
  repoRoot: string,
  suite: RunIntegrationSuiteResult,
): CheckIntegrationSuiteResult {
  const profilePath = profilePathOf(args, repoRoot);
  return {
    passed: suite.passed,
    verdict: suite.verdict,
    completeness: suite.completeness,
    failCount: suite.failCount,
    loadFailures: suite.loadFailures,
    failedTests: suite.failedTests,
    failedSuites: suite.failedSuites,
    totalTests: suite.totalTests,
    report: `profile = ${profilePath}\n${suite.report}`,
    parseError: suite.parseError,
    ...(suite.parseFailureKind ? { parseFailureKind: suite.parseFailureKind } : {}),
    ...(suite.noVerdictCause ? { noVerdictCause: suite.noVerdictCause } : {}),
    ...(suite.discriminant ? { discriminant: suite.discriminant } : {}),
    ...(suite.reason === undefined ? {} : { reason: `${profilePath}. ${withProfileRoute(args, suite.reason)}` }),
  };
}

/** The time cap of one leg of the integration suite when the profile names none. */
export const INTEGRATION_LEG_TIMEOUT_MS = 1_800_000;

/**
 * The reviewed typed scope of a resolved integration term: its argv and its report format.
 * A split term gives one leg for each test project, in the order of the term. Each leg has the time cap of the term.
 */
export function integrationSuitePlan(integration: VerificationProfile['integration']): CheckPlan {
  const timeout = integration.timeout ?? INTEGRATION_LEG_TIMEOUT_MS;
  let legs: CheckPlan['legs'] = [];
  if (integration.command.state === 'resolved') {
    legs = integration.legs === undefined
      ? [{ name: 'integration', timeout, kind: 'integration', argv: [...integration.command.argv] }]
      : integration.legs.map(leg => ({ name: leg.project, timeout, kind: 'integration', argv: [...leg.argv] }));
  }
  return { operation: 'integration-suite', legs, report: integration.report };
}

/** The changed files of a task head against its fork, or undefined when Git cannot read them. */
async function changedFilesOf(repoRoot: string, base: string, head: string): Promise<string[] | undefined> {
  const gitPath = processObservationalGitPath();
  if (gitPath === undefined) return undefined;
  const current = await observeCurrentCheckout(gitPath, repoRoot);
  if (current.kind !== 'observed') return undefined;
  try {
    const listing = await current.observer.reads.nameOnly(current.checkout.gitDir, current.checkout.checkout, base, head);
    return listing.split('\n').filter(line => line !== '');
  } catch {
    return undefined;
  }
}

/** The verdict of a run that selected no leg: a pass with no test, and the reason in the report. */
function noLegSelected(repoRoot: string, integration: VerificationProfile['integration']): RunIntegrationSuiteResult {
  const suite = runIntegrationSuite({ repoRoot, integration, runCommand: () => ({ exitCode: 0, stdout: '', stderr: '' }) });
  return { ...suite, report: `${suite.report}\nNo test project reaches the changed files. The full suite runs at the integration tip.` };
}

/**
 * The one verdict of the legs of a split suite. A failed leg wins over a leg with no verdict, and that wins over a pass.
 * The counts are summed. A passing run keeps the notes of each inherited or flaky leg.
 */
export function combineSuiteLegs(results: readonly RunIntegrationSuiteResult[]): RunIntegrationSuiteResult | undefined {
  if (results.length <= 1) return results[0];
  const rank = (result: RunIntegrationSuiteResult) => result.verdict === 'fail' ? 0 : result.passed && result.verdict === 'pass' ? 2 : 1;
  const worst = [...results].sort((a, b) => rank(a) - rank(b))[0] ?? results[0];
  if (worst === undefined) return undefined;
  const sum = (field: 'failCount' | 'loadFailures' | 'failedTests' | 'failedSuites' | 'totalTests') =>
    results.reduce((total, result) => total + result[field], 0);
  const passed = results.every(result => result.passed && result.verdict === 'pass');
  const notes = results.flatMap(result => result.discriminant === 'inherited' || result.discriminant === 'flaky' ? [result] : []);
  const noted: RunIntegrationSuiteResult['discriminant'] = notes.some(result => result.discriminant === 'inherited') ? 'inherited' : 'flaky';
  const passNotes = passed && notes.length > 0 ? { discriminant: noted, reason: notes.map(result => result.reason ?? '').join('; ') } : {};
  const { discriminant: _discriminant, reason: _reason, ...base } = worst;
  return {
    ...base, ...(passed ? passNotes : worst.discriminant === undefined ? {} : { discriminant: worst.discriminant, ...(worst.reason === undefined ? {} : { reason: worst.reason }) }),
    passed, failCount: sum('failCount'), loadFailures: sum('loadFailures'), failedTests: sum('failedTests'),
    failedSuites: sum('failedSuites'), totalTests: sum('totalTests'), loadFailureFiles: results.flatMap(result => result.loadFailureFiles),
    report: results.map(result => result.report).join('\n\n'),
  };
}

/**
 * Runs the selected legs of a suite in order and judges each one. A leg that fails runs once more.
 * A leg that passes on the rerun is flaky, and the verdict of the leg is a pass with the names of the flaky tests.
 * With `compare`, the rerun of a red leg also compares its named failures with a run of the same leg at the base.
 */
export async function runSuiteLegs(
  session: CheckSession, repoRoot: string, integration: VerificationProfile['integration'], indices: readonly number[],
  request: (leg: number) => LegRequest, compare: boolean,
): Promise<RunIntegrationSuiteResult> {
  const results: RunIntegrationSuiteResult[] = [];
  for (const index of indices) {
    const first = await session.run(request(index));
    const judged = judgeSuiteLeg(repoRoot, integration, first);
    if (judged.verdict !== 'fail') {
      results.push(judged);
      continue;
    }
    const again = await session.run({ ...request(index), ...(compare ? { compare: true } : {}) });
    const rerun = judgeSuiteLeg(repoRoot, integration, again);
    if (rerun.passed && rerun.verdict === 'pass' && rerun.discriminant === undefined) {
      const names = namedFailuresOf(first, repoRoot);
      const leg = integration.legs?.[index]?.project ?? 'the suite';
      results.push({ ...rerun, discriminant: 'flaky',
        reason: `${leg} failed, then passed on a rerun${names === undefined ? '' : `: ${names.slice(0, 16).join(', ')}`}` });
    } else {
      results.push(rerun);
    }
  }
  return combineSuiteLegs(results) ?? noLegSelected(repoRoot, integration);
}

/**
 * Runs a resolved term as the one approved leg of the local executor, then judges the stored run with the pure interpreter.
 * An unresolved term starts no executor. A refusal of the executor is a failed carrier, which the producer records with no verdict.
 */
export function judgeSuiteLeg(repoRoot: string, integration: VerificationProfile['integration'],
  leg: LegObservation): RunIntegrationSuiteResult {
  const suite = runIntegrationSuite({ repoRoot, integration, runCommand: () => commandResultOf(leg) });
  if (!leg.inherited || suite.verdict !== 'fail' || suite.loadFailures || (integration.report === 'vitest-json' && suite.failedTests !== leg.inherited.failures.length)) return suite;
  const detail = `inherited from ${leg.inherited.base} (evidence ${leg.inherited.evidence})`;
  return { ...suite, passed: true, verdict: 'pass', discriminant: 'inherited', reason: detail, report: suite.report + '\n' + detail };
}

export async function runLocalSuite(
  args: CheckIntegrationSuiteArgs, repoRoot: string, eventStore: EventStore, executor: CheckExecutor,
): Promise<ToolResult> {
  const profile = profileOf(args, repoRoot);
  const coordinate = args.coordinate;
  const affected = coordinate && profile.integration.affected;
  const files = coordinate && args.verificationProfile?.taskTests?.get(coordinate.taskId);
  const probe = profile.tests.probe;
  const selected = !affected && files?.length && profile.integration.command.state === 'resolved'
    && probe.command.state === 'resolved' && probe.command.source === 'config' && probe.files !== 'none'
    ? probeArgv(probe.files, [], files) : undefined;
  const { legs: _legs, projects: _projects, ...whole } = profile.integration;
  const integration: VerificationProfile['integration'] = selected ? { ...whole, command: probe.command, report: 'exit-code',
    failureExitCodes: probe.failureExitCodes } : affected ? { ...whole, command: affected } : profile.integration;
  if (integration.command.state === 'unresolved') {
    const suite = runIntegrationSuite({ repoRoot, integration, runCommand: () => { throw new Error('an unresolved term runs no command'); } });
    return { success: true, data: suiteCarrier(args, repoRoot, suite) };
  }
  const split = integration.legs;
  let indices = (split ?? [undefined]).map((_, index) => index);
  if (split !== undefined && coordinate !== undefined) {
    const changed = await changedFilesOf(repoRoot, coordinate.diffBaseCommit, coordinate.observedHeadCommit);
    if (changed !== undefined) indices = affectedLegs(split, integration.projects ?? [], changed).map(leg => split.indexOf(leg));
  }
  if (indices.length === 0) return { success: true, data: suiteCarrier(args, repoRoot, noLegSelected(repoRoot, integration)) };
  const setup = (profile.setupScope === 'integration' ? [] : profile.setup ?? []).flatMap(term => term.state === 'resolved' ? [term.argv] : []);
  const ran = await executor({
    eventStore, operation: 'integration-suite', streamId: args.featureId, ...(args.taskId === undefined ? {} : { taskId: args.taskId }),
    ...(coordinate && !affected && !selected ? { baseline: { base: coordinate.rootBaseCommit, capsule: String(coordinate.capsule.capsuleVersion),
      ...(setup.length > 0 ? { setup } : {}) } } : {}),
    ...(selected ? { selection: selected } : split === undefined ? {} : { selection: indices.map(index => split[index]?.project ?? '') }),
    plan: integrationSuitePlan(integration), profileDigest: contentDigest(profile), checkout: repoRoot, coordinate: args.coordinate,
    workspace: 'checkout',
  }, (session) => runSuiteLegs(session, repoRoot, integration, indices, (leg) => ({ leg, ...(selected ? { append: selected } : {}),
    ...(coordinate && affected ? { substitute: { '@baseCommit@': coordinate.diffBaseCommit, '@headCommit@': coordinate.observedHeadCommit } } : {}) }),
  coordinate !== undefined && !affected && !selected));
  return ran.kind === 'refused' ? refusedCheckResult(ran.reason) : { success: true, data: suiteCarrier(args, repoRoot, ran.value) };
}

/**
 * Runs the shared gate preflight, then runs the gate inside the durable gate
 * producer. The preflight rejects a miswired event store and an absent
 * `featureId`, and resolves `repoRoot`. `taskId` is optional for this gate.
 * A policy skip gives a passing result with `skipped: true`, and it records a row as a run does.
 *
 * @param executor - The local check executor, {@link runApprovedCheck} by default. A test passes its own executor.
 */
export async function handleCheckIntegrationSuite(
  args: CheckIntegrationSuiteArgs,
  stateDir: string,
  eventStore: EventStore,
  executor: CheckExecutor = runApprovedCheck,
): Promise<ToolResult> {
  const pre = await runGatePreflight(
    {
      featureId: args.featureId,
      taskId: args.taskId,
      repoRoot: args.repoRoot,
      worktreePath: args.worktreePath,
      handlerName: 'handleCheckIntegrationSuite',
    },
    eventStore,
  );
  if (!pre.ok) return pre.result;
  const repoRoot = pre.repoRoot;

  try {
    return await runDurableGateProducer(
      {
        coordinate: args.coordinate,
        gateClass: 'integration-suite',
        featureId: args.featureId,
        ...(args.taskId ? { taskId: args.taskId } : {}),
        ...(args.branch ? { branch: args.branch } : {}),
        baseRef: args.baseBranch ?? 'main',
        repoRoot,
        stateDir,
        eventStore,
      },
      async () => {
        const policySkip = resolvePolicySkip({
          gateName: 'check_integration_suite',
          riskTier: args.riskTier,
          boundaryTouching: args.boundaryTouching,
          config: args.projectConfig,
        });
        if (policySkip) {
          return {
            success: true,
            data: {
              passed: true,
              skipped: true,
              failCount: 0,
              report: policySkip.reason,
              discriminant: SKIPPED_BY_POLICY,
            },
          };
        }
        return runLocalSuite(args, repoRoot, eventStore, executor);
      },
    );
  } catch (error) {
    return pendingOfDirectCall(error, args.coordinate !== undefined);
  }
}
