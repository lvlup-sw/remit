/**
 * The comparison of the emitted test of a decision check with its approved table.
 * The capsule binds the testgen request of each approved decision with a `testgen` check to the tasks that it reaches.
 * Settle reads the files that a claimed task changed, at its claimed head, and finds each file that names the `propertyRef` of a request.
 * It compares the digest of the case literals of that file with the digest of the approved table. No test runs.
 *
 * A file whose cases differ, or a tree that settle cannot read, gives a mismatch, so the check does not count.
 * A bound check without an emitted test cannot establish the approved decision.
 */
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import type { CapsuleScope, RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import { createGitObserver } from '../../utils/git-observer.js';
import { canonicalCheckJson, CheckJsonValueSchema } from '../../workflow/design-record/decision-check.js';
import type { CheckTableMismatch, SettlementClaim } from './adjudicate.js';
import type { VerificationRun } from './settlement-reads.js';
import type { ClaimedTree } from './settle-scope.js';

/** The extensions of the files that the testgen emitters write. */
const EMITTED_EXTENSIONS = /\.(?:[cm]?ts|[cm]?js|cs)$/;

/** The most changed files that settle reads for the checks of one task. */
export const MAX_CHANGED_FILES = 64;

/** The most bytes of the changed files that settle reads for the checks of one task. */
export const MAX_CHANGED_BYTES = 8 * 1024 * 1024;

/** The generated case parse and replay record shapes of the two typed test emitters. */
const TYPESCRIPT_CASE = /const source = JSON\.parse\(("(?:[^"\\\n]|\\.)*")\)/g;
const CSHARP_CASE = /using var document = JsonDocument\.Parse\(("(?:[^"\\\n]|\\.)*")\)/g;
const TYPESCRIPT_PROPERTY = /version:\s*2,\s*propertyRef:\s*("(?:[^"\\\n]|\\.)*"),\s*method:/g;
const CSHARP_PROPERTY = /version\s*=\s*2,\s*propertyRef\s*=\s*("(?:[^"\\\n]|\\.)*"),\s*method\s*=/g;

/**
 * The cases of one decision in a generated file. TypeScript puts the replay record before its cases.
 * C# puts it after them. A plain reference string outside a replay record is not a check.
 */
function emittedCheckCases(path: string, source: string, propertyRef: string): string[] | undefined {
  const csharp = path.endsWith('.cs');
  const properties = [...source.matchAll(csharp ? CSHARP_PROPERTY : TYPESCRIPT_PROPERTY)];
  const cases: string[] = [];
  for (const [index, property] of properties.entries()) {
    try {
      if (JSON.parse(property[1]!) !== propertyRef) continue;
    } catch {
      continue;
    }
    const section = csharp
      ? source.slice(properties[index - 1]?.index ?? 0, property.index)
      : source.slice(property.index, properties[index + 1]?.index);
    for (const match of section.matchAll(csharp ? CSHARP_CASE : TYPESCRIPT_CASE)) {
      const text: unknown = JSON.parse(match[1]!);
      if (typeof text !== 'string') throw new Error('The emitted case literal must contain JSON text.');
      cases.push(canonicalCheckJson(CheckJsonValueSchema.parse(JSON.parse(text))));
    }
  }
  return cases.length === 0 ? undefined : cases;
}

/** Paths changed by one task and its declared tests, in stable read order. */
export function taskCheckPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>,
  testFiles: readonly string[] | undefined): string[] {
  const declared = new Set(testFiles);
  return [...after].filter(([path, oid]) => EMITTED_EXTENSIONS.test(path) && (declared.has(path) || before.get(path) !== oid))
    .map(([path]) => path).sort();
}

/** The digest of a list of canonical case texts. The approved table and the emitted test are compared by it. */
export function checkCasesDigest(cases: readonly string[]): string {
  return contentDigest(cases);
}

/** The bound checks of one task of the capsule. */
function checksOf(capsule: RemitCapsuleV1, taskId: string) {
  return capsule.graph.tasks.find(node => node.taskId === taskId)?.taskContext?.boundKnowledge?.checks ?? [];
}

/**
 * The mismatch of each check of one task, from the text of each changed file.
 * The returned paths identify the files that hold the check cases.
 */
export function compareCheckTables(
  checks: ReturnType<typeof checksOf>,
  files: ReadonlyMap<string, string>,
): { mismatches: CheckTableMismatch[]; paths: Map<string, string[]> } {
  const paths = new Map<string, string[]>();
  const mismatches: CheckTableMismatch[] = [];
  for (const { decisionId, request } of checks) {
    const approved = checkCasesDigest(request.cases.map(canonicalCheckJson));
    const matching: string[] = [];
    paths.set(decisionId, matching);
    for (const [path, text] of files) {
      let emitted: string[] | undefined;
      try { emitted = emittedCheckCases(path, text, request.propertyRef); }
      catch {
        matching.push(path);
        mismatches.push({ decisionId, message: `the emitted test ${path} of decision ${JSON.stringify(decisionId)} ` +
          'holds a case that does not parse, so its check does not count' });
        continue;
      }
      if (emitted === undefined) continue;
      matching.push(path);
      if (checkCasesDigest(emitted) === approved) continue;
      mismatches.push({ decisionId, message: `the emitted test ${path} of decision ${JSON.stringify(decisionId)} ` +
        `holds ${emitted.length} case(s) that differ from the ${request.cases.length} approved case(s), so its check does not count` });
    }
    if (matching.length === 0) {
      mismatches.push({ decisionId, message: `No emitted test for decision ${JSON.stringify(decisionId)} names ${request.propertyRef}.` });
    }
  }
  return { mismatches, paths };
}

/** A mismatch for each check of a task whose tree settle cannot read. */
function unreadable(checks: ReturnType<typeof checksOf>, reason: string): CheckTableMismatch[] {
  return checks.map(({ decisionId }) => ({ decisionId,
    message: `settle cannot read the emitted test of decision ${JSON.stringify(decisionId)}: ${reason}, so its check does not count` }));
}

/**
 * The mismatches of the checks of each observed completed claim, by task. A task with no bound check is not read.
 * Settle reads the changed files once per call, before the first attempt, so the commit judges again with the same observation.
 */
export async function observeCheckTables(
  gitPath: string | undefined,
  capsule: RemitCapsuleV1,
  claims: readonly SettlementClaim[],
  observations: ReadonlyMap<string, ClaimedTree>,
  runs: ReadonlyMap<string, VerificationRun>,
): Promise<ReadonlyMap<string, readonly CheckTableMismatch[]>> {
  const found = new Map<string, readonly CheckTableMismatch[]>();
  const scope: CapsuleScope | undefined = capsule.settlementContract.scope;
  const terms = capsule.settlementContract.taskVerification ?? {};
  let observer: Awaited<ReturnType<typeof createGitObserver>> | undefined;
  for (const claim of claims) {
    const checks = checksOf(capsule, claim.taskId);
    const observed = observations.get(claim.taskId)?.observed;
    const hasBlockers = capsule.graph.dependencies.some(edge => edge.to === claim.taskId);
    const run = runs.get(claim.taskId);
    if (run && (run.kind !== 'ran' || run.outcome.kind !== 'verified')) continue;
    let base = hasBlockers ? claim.fields.forkCommit : terms[claim.taskId]?.baseCommit;
    let head = observed?.kind === 'tree' ? observed.head : undefined;
    if (run) {
      base = run.coordinate?.diffBaseCommit;
      head = run.coordinate?.observedHeadCommit;
    }
    if (claim.status !== undefined || checks.length === 0 || found.has(claim.taskId)) continue;
    if (scope === undefined || typeof base !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || head === undefined || gitPath === undefined) {
      found.set(claim.taskId, unreadable(checks, 'the claimed tree has no observed head'));
      continue;
    }
    const at = { checkout: scope.checkout, repository: scope.repository };
    try { observer ??= await createGitObserver(gitPath); }
    catch (error) { found.set(claim.taskId, unreadable(checks, error instanceof Error ? error.message : String(error))); continue; }
    const before = await observer.treePaths(at, base);
    const after = await observer.treePaths(at, head);
    if (before.kind !== 'observed' || after.kind !== 'observed') {
      found.set(claim.taskId, unreadable(checks, before.kind === 'refused' ? before.reason : after.kind === 'refused' ? after.reason : 'no tree'));
      continue;
    }
    const changed = taskCheckPaths(before.value, after.value,
      capsule.graph.tasks.find(task => task.taskId === claim.taskId)?.taskContext?.testFiles);
    if (changed.length > MAX_CHANGED_FILES) {
      found.set(claim.taskId, unreadable(checks, `the task changed ${changed.length} source files, over the limit of ${MAX_CHANGED_FILES}`));
      continue;
    }
    const read = await observer.treeFiles(at, head, changed, MAX_CHANGED_BYTES);
    if (read.kind !== 'observed') {
      found.set(claim.taskId, unreadable(checks, read.reason));
      continue;
    }
    const files = new Map([...read.value].map(([path, { bytes }]) => [path, bytes.toString('utf8')]));
    found.set(claim.taskId, compareCheckTables(checks, files).mismatches);
  }
  return found;
}
