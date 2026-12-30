/**
 * Evaluate approved policy from capsule custody and observed Git input.
 * A diff over 512 KiB is judged in pieces, one task or one path group at a time.
 * One piece that cannot fit leaves only its rule unresolved.
 */
import { evaluatePolicyTree } from '../../workflow/policy/check-evaluator.js';
import { MatchBudget } from '../../workflow/policy/check-pattern.js';
import { CheckNodeSchema, EvidenceCheckSchema } from '../../workflow/policy/invariant-schema.js';
import { appliesToIntersects } from '../../workflow/policy/project-catalog.js';
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import type { CapsuleInvariantPolicy, CapsuleInvariantRule, InvariantEvidence } from '../../contract/capsule/invariant-policy.js';
import type { CapsuleScope, RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import { createGitObserver } from '../../utils/git-observer.js';
import type { CriticClaim } from './critic.js';

type Evaluation = { approvalDigest?: string; failure?: string; evidence?: InvariantEvidence };
type RuleResult = InvariantEvidence['results'][number];

/** One policy diff stays at or under this size. A larger diff is split by path. */
const MAX_INPUT_BYTES = 512 * 1024;
/** The evidence record holds at most this many diffs. */
const MAX_EVIDENCE_INPUTS = 64;
const MAX_PATHS = 4096;

type PolicyGit = Pick<Awaited<ReturnType<typeof createGitObserver>>, 'nameStatus' | 'policyDiff'>;
type PolicyIdentity = { checkout: string; repository: string; branch: string };

/**
 * Groups changed paths by the task that lists them.
 * A path that no task lists stays in one group of its own.
 */
function pathsByTask(capsule: RemitCapsuleV1, paths: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  const loose: string[] = [];
  for (const file of paths) {
    const owner = capsule.graph.tasks.find((task) => {
      const listed = task.taskContext?.files ?? [];
      const tests = task.taskContext?.testFiles ?? [];
      return listed.includes(file) || tests.includes(file);
    });
    if (owner === undefined) {
      loose.push(file);
      continue;
    }
    const list = groups.get(owner.taskId);
    if (list === undefined) groups.set(owner.taskId, [file]);
    else list.push(file);
  }
  const ordered = [...groups.values()];
  if (loose.length > 0) ordered.push(loose);
  return ordered;
}

/**
 * Reads one policy diff.
 * A diff over 512 KiB is split by path until each piece fits.
 * A single path that still exceeds the cap throws.
 */
async function boundedPolicyDiffs(
  read: Pick<PolicyGit, 'policyDiff'>,
  identity: PolicyIdentity,
  base: string,
  tip: string,
  paths: readonly string[],
): Promise<string[]> {
  if (paths.length === 0) return [];
  const diff = await read.policyDiff(identity, base, tip, paths);
  if (diff.kind !== 'observed') throw new Error(diff.reason);
  if (Buffer.byteLength(diff.value, 'utf8') <= MAX_INPUT_BYTES) return [diff.value];
  if (paths.length === 1) throw new Error('The retained policy input exceeds 512 KiB.');
  const mid = Math.ceil(paths.length / 2);
  const left = await boundedPolicyDiffs(read, identity, base, tip, paths.slice(0, mid));
  const right = await boundedPolicyDiffs(read, identity, base, tip, paths.slice(mid));
  return [...left, ...right];
}

/**
 * The pieces joined into as few diffs as fit under 512 KiB each, in order.
 * A rule reads its records as one diff, so the join changes no verdict and keeps small task diffs to one record.
 */
function packedDiffs(pieces: readonly string[]): string[] {
  const packed: string[] = [];
  for (const piece of pieces) {
    const last = packed.at(-1);
    const joined = last === undefined ? undefined : wholeDiff([{ ids: [], diff: last }, { ids: [], diff: piece }]);
    if (joined !== undefined && Buffer.byteLength(joined, 'utf8') <= MAX_INPUT_BYTES) packed[packed.length - 1] = joined;
    else packed.push(piece);
  }
  return packed;
}

/**
 * The whole diff of one rule, from its recorded pieces.
 * Each piece holds whole file sections, so the joined text is the diff of every matched path.
 * A check reads the whole diff, so a `not`, an `any-of` or a count threshold keeps its meaning across pieces.
 */
function wholeDiff(records: readonly InvariantEvidence['inputs'][number][]): string {
  return records.map((record) => (record.diff.length === 0 || record.diff.endsWith('\n') ? record.diff : `${record.diff}\n`)).join('');
}

function observedPaths(text: string): string[] {
  if (text.length === 0) return [];
  const fields = text.split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0 || fields.length / 2 > MAX_PATHS) {
    throw new Error('The changed path list is malformed or exceeds its bound.');
  }
  const paths: string[] = [];
  for (let at = 0; at < fields.length; at += 2) {
    const status = fields[at];
    const file = fields[at + 1];
    if (status === undefined || !/^[AMDT]$/.test(status) || !file || /[\u0000-\u001f\uFFFD]/u.test(file)) {
      throw new Error('A changed path has an unsupported status or encoding.');
    }
    paths.push(file);
  }
  return [...paths].sort();
}

/** The sorted changed files that no task plans. */
export function outsideScope(capsule: RemitCapsuleV1, names: string): string[] {
  const envelope = new Set(capsule.graph.tasks.flatMap(task => [
    ...(task.taskContext?.files ?? []), ...(task.taskContext?.testFiles ?? []),
  ]));
  return observedPaths(names).filter(file => !envelope.has(file));
}

/**
 * The files outside the plan that settlement refuses.
 * A scoped policy refuses each one. Every policy refuses a change to a catalog that supplied one of its rules.
 * Thus a workflow cannot change its own invariants with no approval.
 */
export function refusedOutside(policy: CapsuleInvariantPolicy, outside: readonly string[]): string[] {
  if (policy.scoped) return [...outside];
  const catalogs = new Set([...policy.rules, ...(policy.unplannedRules ?? [])]
    .flatMap(({ source }) => source.kind === 'catalog' ? [source.reference] : []));
  return outside.filter(file => catalogs.has(file));
}

/** The most unplanned files that a receipt names. The count covers the rest. */
export const MAX_RECEIPT_UNPLANNED_FILES = 32;

/**
 * The changed files at the integration tip that no task plans, for the receipt, or undefined when there is none.
 * It is a record and no gate, so a diff that Git cannot list gives undefined.
 */
export async function unplannedFilesOf(
  capsule: RemitCapsuleV1, gitPath: string, scope: CapsuleScope, ref: string, base: string | undefined, tip: string,
): Promise<{ readonly fileCount: number; readonly files: readonly string[] } | undefined> {
  if (base === undefined) return undefined;
  const observer = await createGitObserver(gitPath);
  const names = await observer.nameStatus({ checkout: scope.checkout, repository: scope.repository, branch: ref }, base, tip);
  if (names.kind !== 'observed') return undefined;
  let files: string[];
  try {
    files = outsideScope(capsule, names.value);
  } catch {
    return undefined;
  }
  return files.length === 0 ? undefined : { fileCount: files.length, files: files.slice(0, MAX_RECEIPT_UNPLANNED_FILES) };
}

/** The unplanned rules of a policy that cover one or more of the changed paths. */
export function reachedRules(policy: CapsuleInvariantPolicy, paths: readonly string[]): CapsuleInvariantRule[] {
  return (policy.unplannedRules ?? []).filter(rule => appliesToIntersects(rule.paths, paths));
}

function unresolved(rule: CapsuleInvariantRule, detail: string): RuleResult {
  return { id: rule.id, outcome: 'unresolved', detail: detail.slice(0, 4096) };
}

/** An advisory rubric outside the plan that the critic did not answer. It leaves the other audit answers valid. */
class UnansweredAdvisory extends Error {}

/** The rubric of an audit rule, or empty text for a check. */
function rubricOf(rule: CapsuleInvariantRule): string {
  return rule.enforcement.mode === 'audit' ? rule.enforcement.rubric : '';
}

/** Preserve all pinned rule IDs in settlements where the policy cannot run. */
export function unevaluatedPolicy(
  capsule: RemitCapsuleV1, detail: string, base?: string, tip?: string, paths: string[] = [],
): InvariantEvidence | undefined {
  const { invariantPolicy: policy, invariantPolicyApproval: policyDigest } = capsule.settlementContract;
  if (policy === undefined || policyDigest === undefined || policy.rules.length === 0) return undefined;
  return {
    policyDigest,
    ...(base === undefined ? {} : { base }),
    ...(tip === undefined ? {} : { tip }),
    paths,
    inputs: [],
    results: policy.rules.map(rule => unresolved(rule, detail)),
  };
}

/**
 * Judges the pinned rules, and each unplanned rule that covers a changed file.
 * A design rule reads the files of its task first. When it passes, it reads them again with the files that no task plans,
 * so work outside the plan cannot avoid the rule.
 */
export async function evaluatePinnedPolicy(input: {
  capsule: RemitCapsuleV1;
  claim: CriticClaim;
  localOperator: boolean;
  gitPath: string;
  scope: CapsuleScope;
  ref: string;
  base: string;
  tip: string;
  phase: string;
  integrationSuite?: { passed: boolean; digest: string } | Promise<{ passed: boolean; digest: string } | undefined>;
  heads?: readonly string[];
  readGit?: PolicyGit;
}): Promise<Evaluation> {
  const { capsule, scope, ref, base, tip, phase, claim } = input;
  const { invariantPolicy: policy, invariantPolicyApproval: policyDigest } = capsule.settlementContract;
  if (policy === undefined || policyDigest === undefined
    || (policy.rules.length === 0 && policy.unplannedRules === undefined)) return {};
  const failBeforeChecks = (failure: string, paths?: string[]): Evaluation => {
    const evidence = unevaluatedPolicy(capsule, failure, base, tip, paths);
    return { failure, ...(evidence === undefined ? {} : { evidence }) };
  };
  try {
    const observer = input.readGit ?? await createGitObserver(input.gitPath);
    const identity = { checkout: scope.checkout, repository: scope.repository, branch: ref };
    const names = await observer.nameStatus(identity, base, tip, input.heads);
    if (names.kind !== 'observed') return failBeforeChecks(names.reason);
    const paths = observedPaths(names.value);
    const outside = outsideScope(capsule, names.value);
    const reached = reachedRules(policy, paths);
    const unplanned = new Set(reached.map(rule => rule.id));
    const rules = [...policy.rules, ...reached];
    const refusedFiles = refusedOutside(policy, outside);
    if (refusedFiles.length) {
      return failBeforeChecks(`Changed paths exceed the approved policy scope: ${JSON.stringify(refusedFiles)}. Reconcile scope and prepare again.`, paths);
    }
    if (rules.length === 0) return {};
    const evidence: InvariantEvidence = { policyDigest, base, tip, paths, inputs: [], results: [] };
    const grouped = new Map<string, InvariantEvidence['inputs']>();
    const budget = new MatchBudget();
    const blocking: string[] = [];
    const audit = claim.invariantAudit;
    const pending: RuleResult[] = [];
    const applicable = new Set<string>();
    let invalidAudit = false;
    const suiteRules: RuleResult[] = [];
    const recordsOf = async (matched: readonly string[]): Promise<InvariantEvidence['inputs']> => {
      const key = JSON.stringify(matched);
      const known = grouped.get(key);
      if (known !== undefined) return known;
      const pieces = matched.length === 0
        ? ['']
        : packedDiffs((await Promise.all(pathsByTask(capsule, matched).map((group) =>
          boundedPolicyDiffs(observer, identity, base, tip, group)))).flat());
      if (evidence.inputs.length + pieces.length > MAX_EVIDENCE_INPUTS) {
        throw new Error(`The retained policy input needs more than ${MAX_EVIDENCE_INPUTS} diffs of at most 512 KiB each.`);
      }
      const records = pieces.map((diff) => ({ ids: [], diff }));
      evidence.inputs.push(...records);
      grouped.set(key, records);
      return records;
    };
    for (const rule of rules) {
      let result: RuleResult;
      try {
        const check: unknown = rule.enforcement.mode === 'check' ? JSON.parse(rule.enforcement.tree) : undefined;
        const evidenceCheck = rule.source.kind === 'shipped' && EvidenceCheckSchema.safeParse(check).success;
        const matched = rule.paths.length === 0 ? paths : paths.filter(file => appliesToIntersects(rule.paths, [file]));
        if (evidenceCheck) {
          result = unresolved(rule, 'The integration suite did not run at the reviewed tip.');
          suiteRules.push(result);
        } else if (matched.length === 0 && rule.source.kind !== 'design') {
          result = { id: rule.id, outcome: 'not_applicable' };
        } else {
          const widened = rule.source.kind === 'design' && outside.length > 0 ? [...matched, ...outside].sort() : matched;
          const audits = rule.enforcement.mode === 'audit';
          const records = await recordsOf(audits ? widened : matched);
          for (const record of records) record.ids.push(rule.id);
          result = { id: rule.id, outcome: 'passed' };
          if (audits) {
            if (unplanned.has(rule.id) && rule.effect === 'advisory' && !audit?.results.some(candidate => candidate.id === rule.id)) {
              throw new UnansweredAdvisory(`The work changed files outside the plan that this rule covers. Rubric: ${rubricOf(rule)}`);
            }
            applicable.add(rule.id);
            const answer = audit?.results.find(candidate => candidate.id === rule.id);
            const cited = answer?.quote !== undefined
              && records.some((record) => record.diff.split('\n').some((line) => line === answer.quote));
            if (answer?.quote === undefined || answer.verdict === 'insufficient'
                || !/^[+ -]\s*\S/u.test(answer.quote) || /^(?:\+\+\+|---) /.test(answer.quote)
                || !cited) {
              invalidAudit = true;
              throw new Error('This rubric needs a judgment with an exact line from the reviewed diff, including its prefix.'
                + (unplanned.has(rule.id) ? ` The work changed files outside the plan that this rule covers. Rubric: ${rubricOf(rule)}` : ''));
            }
            pending.push(result);
          } else {
            const tree = CheckNodeSchema.parse(check);
            let findings = evaluatePolicyTree(tree, wholeDiff(records), phase, budget);
            if (findings?.length === 0 && widened !== matched) {
              const wider = await recordsOf(widened);
              for (const record of wider) record.ids.push(rule.id);
              findings = evaluatePolicyTree(tree, wholeDiff(wider), phase, budget);
            }
            if (findings === undefined) {
              result.outcome = 'not_applicable';
            } else if (findings.length !== 0) {
              result.outcome = 'failed';
              result.detail = findings[0]?.message?.slice(0, 4096);
            }
          }
        }
      } catch (error) {
        if (rule.enforcement.mode === 'audit' && !(error instanceof UnansweredAdvisory)) invalidAudit = true;
        result = unresolved(rule, error instanceof Error ? error.message : String(error));
      }
      evidence.results.push(result);
    }
    let approvalDigest: string | undefined;
    if (audit !== undefined && pending.length > 0) {
      const ids = new Set(audit.results.map(answer => answer.id));
      const valid = !invalidAudit && ids.size === audit.results.length && ids.size === applicable.size
        && audit.results.every(answer => applicable.has(answer.id)) && pending.length === ids.size;
      const digest = valid ? contentDigest({ policyDigest, tip, results: audit.results }) : undefined;
      const delegated = valid && policy.approvalMode !== 'human'
        && audit.results.every(answer => (answer.verdict === 'satisfied' || policy.approvalMode === 'agent')
          && rules.some(rule => rule.id === answer.id && rule.enforcement.mode === 'audit' && rule.enforcement.delegable));
      for (const result of pending) {
        if (delegated && policy.approvalMode === 'agent' && audit.approvalDigest !== undefined && digest !== audit.approvalDigest) {
          result.outcome = 'unresolved';
          result.detail = 'The supplied approval digest is stale. Review the current diff and resubmit the agent judgment without that digest.';
        } else if (!delegated && (!input.localOperator || digest === undefined || digest !== audit.approvalDigest)) {
          result.outcome = 'unresolved';
          approvalDigest = digest;
          result.detail = digest === undefined ? 'Correct all audit quotes and ids before approval.'
            : `Review the rubric and exact cited line. Local operator approval digest: ${digest}.`;
        } else {
          if (policy.approvalMode) result.detail = `Audit judgment by ${delegated ? 'delegated agent' : 'local operator'} at ${tip}.`;
          if (audit.results.some(answer => answer.id === result.id && answer.verdict === 'violated')) result.outcome = 'failed';
        }
      }
    }
    const suite = await input.integrationSuite;
    if (suite) for (const result of suiteRules) {
      result.outcome = suite.passed ? 'passed' : 'failed';
      result.detail = `Integration suite evidence ${suite.digest}`;
    }
    for (const [index, result] of evidence.results.entries()) {
      const rule = rules[index];
      if (rule?.effect === 'blocking' && (result.outcome === 'failed' || result.outcome === 'unresolved')) {
        blocking.push(`${rule.id} ${result.outcome}${result.detail === undefined ? '' : `: ${result.detail}`}`);
      }
    }
    return { evidence, ...(approvalDigest ? { approvalDigest } : {}),
      ...(blocking.length ? { failure: blocking.join(' | ').slice(0, 8192) } : {}) };
  } catch (error) {
    return failBeforeChecks(error instanceof Error ? error.message : String(error));
  }
}
