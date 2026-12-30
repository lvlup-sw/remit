/**
 * Worker-callable local claim preflight (`verify-claim`).
 * Runs statelessly in ~200ms before coordinator handoff with zero ledger writes.
 * Verifies allowed file scope and emitted or structured test tables for bound decision and requirement checks.
 * Also verifies `baseRuns` coordinates, blobs, and argv, and runs positive and counterfactual perturbation checks locally.
 */
import { refusedOutside } from '../settle/evaluate-policy.js';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { probeArgv } from '../../config/verification-profile.js';
import { type RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import { type BaseDecisionRun } from '../../contract/verification/decision-run.js';
import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import type { ToolResult } from '../../format.js';
import {
  normalizedPath,
  observationalReader,
  type ClaimedTreeObservation,
  type TreeObservation,
} from '../../utils/git-tree.js';
import {
  canonicalCheckJson,
  inCheckDomain,
  type CheckDomain,
  type CheckJsonValue,
} from '../../workflow/design-record/decision-check.js';
import { findPreparedCapsule, latestPreparedRecordOf } from '../prepare/prepared-record.js';
import { compareCheckTables } from '../settle/check-tables.js';
import { observeConstrainedClaimedTree } from '../settle/claimed-tree.js';
import { classifyBaseFailure } from '../settle/oracle-perturbation.js';
import { baseBreach, worktreeBreach } from '../settle/settle-scope.js';
import {
  VerifyClaimInputSchema,
  VerifyClaimIssueSchema,
  VerifyClaimOutputSchema,
  VerifyClaimPerturbationSchema,
  type VerifyClaimInput,
  type VerifyClaimIssue,
  type VerifyClaimOutput,
  type VerifyClaimPerturbation,
} from './schemas.js';

export {
  VerifyClaimInputSchema,
  VerifyClaimIssueSchema,
  VerifyClaimOutputSchema,
  VerifyClaimPerturbationSchema,
  type VerifyClaimInput,
  type VerifyClaimIssue,
  type VerifyClaimOutput,
  type VerifyClaimPerturbation,
};

/** Optional collaborators injected for deterministic ~200ms local preflight testing. */
export interface VerifyClaimDeps {
  readonly capsule?: RemitCapsuleV1;
  readonly observeWorktree?: (dir: string) => Promise<ClaimedTreeObservation>;
  readonly evaluateCheck?: (unitId: string, input: CheckJsonValue) => Promise<CheckJsonValue> | CheckJsonValue;
  readonly runProbe?: (params: {
    readonly unitId: string;
    readonly testPath: string;
    readonly mode: 'positive' | 'counterfactual';
    readonly cases: readonly { readonly input: CheckJsonValue; readonly expected: CheckJsonValue }[];
  }) => Promise<{ readonly exitCode: number; readonly output: string }>;
}

interface NormalizedTestgenCheck {
  readonly unitKind: 'decision' | 'requirement';
  readonly unitId: string;
  readonly request: NonNullable<
    NonNullable<NonNullable<RemitCapsuleV1['graph']['tasks'][number]['taskContext']>['boundKnowledge']>['checks']
  >[number]['request'];
}

interface NormalizedFileCheck {
  readonly unitKind: 'decision' | 'requirement';
  readonly unitId: string;
  readonly path: string;
}

/** Normalize a repo-relative path without resolving against process.cwd(). */
function normalizeRepoRelativePath(filePath: string): string {
  return path.posix.normalize(filePath.replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
}

/** Compute the Git blob object digest (`sha1` or `sha256`) for raw file text. */
export function computeGitBlobDigest(content: string | Uint8Array, algorithm: 'sha1' | 'sha256' = 'sha1'): string {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
  const header = Buffer.from(`blob ${buf.byteLength}\0`, 'utf8');
  return createHash(algorithm).update(header).update(buf).digest('hex');
}

function isCheckJsonRecord(
  value: CheckJsonValue,
): value is Readonly<Record<string, CheckJsonValue>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Extract the input/expected pair from a testgen case row. */
function unpackCasePair(
  rawCase: CheckJsonValue,
): { readonly input: CheckJsonValue; readonly expected: CheckJsonValue } | undefined {
  if (!isCheckJsonRecord(rawCase)) return undefined;
  const input = rawCase['input'];
  const expected = rawCase['expected'];
  if (!Object.hasOwn(rawCase, 'input') || !Object.hasOwn(rawCase, 'expected')) return undefined;
  if (input === undefined || expected === undefined) return undefined;
  return { input, expected };
}

/**
 * Deterministically synthesize a counterfactual value inside `domain` that differs from `value`,
 * or `undefined` when `domain` has cardinality 1 at `value`.
 */
export function perturbCheckValue(domain: CheckDomain, value: CheckJsonValue): CheckJsonValue | undefined {
  const originalKey = canonicalCheckJson(value);
  const accept = (candidate: CheckJsonValue): CheckJsonValue | undefined =>
    inCheckDomain(domain, candidate) && canonicalCheckJson(candidate) !== originalKey ? candidate : undefined;

  switch (domain.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? !value : undefined;
    case 'integer': {
      if (typeof value !== 'string') return undefined;
      const current = BigInt(value);
      const min = BigInt(domain.min);
      const max = BigInt(domain.max);
      if (current + 1n <= max) return accept(String(current + 1n));
      if (current - 1n >= min) return accept(String(current - 1n));
      return undefined;
    }
    case 'number': {
      if (typeof value !== 'number') return undefined;
      for (const delta of [1, -1, 0.5, -0.5, 1e-6, -1e-6]) {
        const candidate = value + delta;
        if (Number.isFinite(candidate) && accept(candidate) !== undefined) return candidate || 0;
      }
      if (domain.min !== value && accept(domain.min) !== undefined) return domain.min || 0;
      if (domain.max !== value && accept(domain.max) !== undefined) return domain.max || 0;
      return undefined;
    }
    case 'enum':
      return domain.values.find((entry) => entry !== value);
    case 'string': {
      if (typeof value !== 'string') return undefined;
      const chars = [...domain.alphabet];
      const valueChars = [...value];
      for (const ch of chars) {
        if (valueChars.length > 0 && valueChars[0] !== ch) {
          const candidate = `${ch}${valueChars.slice(1).join('')}`;
          if (accept(candidate) !== undefined) return candidate;
        }
        if (valueChars.length < domain.maxLength) {
          const candidate = `${value}${ch}`;
          if (accept(candidate) !== undefined) return candidate;
        }
      }
      if (valueChars.length > domain.minLength) {
        const candidate = valueChars.slice(0, -1).join('');
        if (accept(candidate) !== undefined) return candidate;
      }
      return undefined;
    }
    case 'nullable': {
      if (value === null) {
        const fallback = defaultDomainSample(domain.value);
        return fallback === undefined ? undefined : accept(fallback);
      }
      return null;
    }
    case 'array': {
      if (!Array.isArray(value)) return undefined;
      if (value.length > domain.minLength) {
        const shorter = value.slice(0, -1);
        if (accept(shorter) !== undefined) return shorter;
      }
      if (value.length < domain.maxLength) {
        const sample = defaultDomainSample(domain.element);
        if (sample !== undefined) {
          const longer = [...value, sample];
          if (accept(longer) !== undefined) return longer;
        }
      }
      for (let i = 0; i < value.length; i += 1) {
        const mutated = perturbCheckValue(domain.element, value[i]!);
        if (mutated !== undefined) {
          const copy = [...value];
          copy[i] = mutated;
          if (accept(copy) !== undefined) return copy;
        }
      }
      return undefined;
    }
    case 'record': {
      if (!isCheckJsonRecord(value)) return undefined;
      for (const [key, fieldDomain] of Object.entries(domain.fields)) {
        if (!Object.hasOwn(value, key)) continue;
        const fieldValue = value[key];
        if (fieldValue === undefined) continue;
        const mutated = perturbCheckValue(fieldDomain, fieldValue);
        if (mutated !== undefined) {
          const copy = { ...value, [key]: mutated };
          if (accept(copy) !== undefined) return copy;
        }
      }
      return undefined;
    }
  }
}

/** Produce one deterministic member of a CheckDomain for nullable/array counterfactual generation. */
function defaultDomainSample(domain: CheckDomain): CheckJsonValue | undefined {
  switch (domain.kind) {
    case 'boolean':
      return false;
    case 'integer':
      return domain.min;
    case 'number':
      return domain.min || 0;
    case 'enum':
      return domain.values[0];
    case 'string': {
      const ch = [...domain.alphabet][0];
      return ch === undefined ? undefined : ch.repeat(domain.minLength);
    }
    case 'nullable':
      return null;
    case 'array': {
      if (domain.minLength === 0) return [];
      const elem = defaultDomainSample(domain.element);
      return elem === undefined ? undefined : Array.from({ length: domain.minLength }, () => elem);
    }
    case 'record': {
      const out: Record<string, CheckJsonValue> = {};
      for (const [key, field] of Object.entries(domain.fields)) {
        const sample = defaultDomainSample(field);
        if (sample === undefined) return undefined;
        out[key] = sample;
      }
      return out;
    }
  }
}

/** Check field presence, types, and extra fields against the pinned task result contract. */
function checkClaimContracts(
  capsule: RemitCapsuleV1,
  taskId: string,
  claim: VerifyClaimInput['claim'],
): VerifyClaimIssue[] {
  const issues: VerifyClaimIssue[] = [];
  const shape = capsule.contracts.taskResults[taskId];
  if (shape === undefined) {
    issues.push({
      code: 'UNDECLARED_RESULT_SHAPE',
      severity: 'error',
      message: `Task '${taskId}' has no result contract in the capsule.`,
      fix: 'Verify the taskId against the prepared capsule.',
    });
    return issues;
  }
  const declared = new Map(shape.map((field) => [field.name, field]));
  for (const field of shape) {
    const val = claim.fields[field.name];
    if (val === undefined) {
      if (field.required) {
        issues.push({
          code: 'MISSING_FIELD',
          severity: 'error',
          path: `claim.fields.${field.name}`,
          message: `Required result field '${field.name}' is missing.`,
          fix: `Supply '${field.name}' (${field.type}) in claim.fields.`,
        });
      }
      continue;
    }
    const actualType = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
    if (actualType !== field.type) {
      issues.push({
        code: 'FIELD_TYPE_MISMATCH',
        severity: 'error',
        path: `claim.fields.${field.name}`,
        message: `Field '${field.name}' expected type '${field.type}', got '${actualType}'.`,
        fix: `Provide a valid ${field.type} value for claim.fields.${field.name}.`,
      });
    }
  }
  for (const key of Object.keys(claim.fields)) {
    if (!declared.has(key)) {
      issues.push({
        code: 'UNDECLARED_FIELD',
        severity: 'error',
        path: `claim.fields.${key}`,
        message: `Field '${key}' is not declared in task '${taskId}' result contract.`,
        fix: `Remove undeclared field '${key}' from claim.fields.`,
      });
    }
  }
  const delegatedIds = new Set(
    capsule.authority.delegatedDecisions
      .map((d) => d.id)
      .filter((id): id is string => id !== undefined),
  );
  const taskBound = capsule.graph.tasks.find((t) => t.taskId === taskId)?.taskContext?.boundKnowledge;
  const coveredDecisionIds = new Set([
    ...(taskBound?.decisions.map((d) => {
      const afterHash = d.reference.split('#')[1] ?? d.reference;
      return afterHash.split('@')[0] ?? afterHash;
    }) ?? []),
    ...(taskBound?.checks?.map((c) => c.decisionId) ?? []),
    ...(taskBound?.fileChecks?.map((f) => f.decisionId) ?? []),
  ]);
  for (const entry of claim.rationale ?? []) {
    if (!delegatedIds.has(entry.delegatedDecision)) {
      issues.push({
        code: 'RATIONALE_NOT_DELEGATED',
        severity: 'error',
        unitId: entry.delegatedDecision,
        message: `Rationale references '${entry.delegatedDecision}', which is not a delegated decision in the capsule.`,
        fix: `Reference an existing delegated decision ID from capsule.authority.delegatedDecisions.`,
      });
    } else if (entry.decision !== undefined && !coveredDecisionIds.has(entry.decision)) {
      issues.push({
        code: 'RATIONALE_DECISION_NOT_COVERED',
        severity: 'error',
        unitId: entry.decision,
        message: `Rationale references plan decision '${entry.decision}', which is not covered by task '${taskId}'.`,
        fix: `Reference a plan decision ID covered by '${taskId}' or omit 'decision'.`,
      });
    }
  }
  return issues;
}

/** Collect all bound decision and requirement checks for one task without duplication. */
function collectBoundChecks(capsule: RemitCapsuleV1, taskId: string): {
  readonly testgenChecks: NormalizedTestgenCheck[];
  readonly fileChecks: NormalizedFileCheck[];
} {
  const bound = capsule.graph.tasks.find((t) => t.taskId === taskId)?.taskContext?.boundKnowledge;
  if (bound === undefined) return { testgenChecks: [], fileChecks: [] };
  const testgenChecks: NormalizedTestgenCheck[] = [];
  const fileChecks: NormalizedFileCheck[] = [];
  const seenTestgen = new Set<string>();
  const seenFile = new Set<string>();

  for (const entry of bound.checks ?? []) {
    const key = `decision:${entry.decisionId}`;
    seenTestgen.add(key);
    testgenChecks.push({ unitKind: 'decision', unitId: entry.decisionId, request: entry.request });
  }
  for (const entry of bound.fileChecks ?? []) {
    const key = `decision:${entry.decisionId}`;
    seenFile.add(key);
    fileChecks.push({ unitKind: 'decision', unitId: entry.decisionId, path: entry.path });
  }
  for (const entry of bound.requirementChecks ?? []) {
    const key = `requirement:${entry.requirementId}`;
    if (entry.kind === 'testgen') {
      seenTestgen.add(key);
      testgenChecks.push({ unitKind: 'requirement', unitId: entry.requirementId, request: entry.request });
    } else {
      seenFile.add(key);
      fileChecks.push({ unitKind: 'requirement', unitId: entry.requirementId, path: entry.path });
    }
  }
  for (const entry of bound.unitChecks ?? []) {
    const key = `${entry.unitKind}:${entry.unitId}`;
    if (entry.kind === 'testgen' && !seenTestgen.has(key)) {
      seenTestgen.add(key);
      testgenChecks.push({ unitKind: entry.unitKind, unitId: entry.unitId, request: entry.request });
    } else if (entry.kind === 'test' && !seenFile.has(key)) {
      seenFile.add(key);
      fileChecks.push({ unitKind: entry.unitKind, unitId: entry.unitId, path: entry.path });
    }
  }
  return { testgenChecks, fileChecks };
}

/** Load candidate test files from supplied `fileContents` and optional `worktreePath` on disk. */
async function loadCandidateFiles(
  paths: readonly string[],
  worktreePath: string | undefined,
  fileContents: Readonly<Record<string, string>> | undefined,
): Promise<Map<string, string>> {
  const files = new Map<string, string>(Object.entries(fileContents ?? {}));
  if (worktreePath === undefined) return files;
  const root = path.resolve(worktreePath);
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return files;
  }
  for (const rel of paths) {
    if (files.has(rel)) continue;
    const abs = path.resolve(root, rel);
    const relative = path.relative(root, abs);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      continue;
    }
    try {
      const realAbs = await realpath(abs);
      const realRelative = path.relative(realRoot, realAbs);
      if (
        realRelative === '' ||
        realRelative === '..' ||
        realRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRelative)
      ) {
        continue;
      }
      const content = await readFile(realAbs, 'utf8');
      files.set(rel, content);
    } catch {
      continue;
    }
  }
  return files;
}

/** Detect vacuous or skipped assertions in emitted test source text. */
function detectTautologicalTestSource(source: string): string | undefined {
  if (/\b(?:it|test|describe)\.skip\s*\(/u.test(source)) return 'Test file contains skipped test cases (.skip).';
  if (/\b(?:it|test|describe)\.only\s*\(/u.test(source)) return 'Test file contains focused test cases (.only).';
  if (/expect\(\s*true\s*\)\.toBe\(\s*true\s*\)/u.test(source)) return 'Test file contains tautological expect(true).toBe(true) assertion.';
  return undefined;
}

/** Verify candidate claim against a pinned capsule with zero store mutations. */
export async function verifyClaimAgainstCapsule(
  capsule: RemitCapsuleV1,
  input: Omit<VerifyClaimInput, 'featureId' | 'capsuleVersion'>,
  deps: VerifyClaimDeps = {},
): Promise<VerifyClaimOutput> {
  const startMs = Date.now();
  const issues: VerifyClaimIssue[] = [];
  const taskNode = capsule.graph.tasks.find((t) => t.taskId === input.taskId);
  const taskContext = taskNode?.taskContext;
  if (taskNode === undefined || taskContext === undefined) {
    issues.push({
      code: 'UNKNOWN_TASK',
      severity: 'error',
      message: `Task '${input.taskId}' is not present with a taskContext in capsule v${capsule.identity.capsuleVersion}.`,
      fix: 'Verify taskId against the prepared capsule.',
    });
    return {
      passed: false,
      taskId: input.taskId,
      capsuleVersion: capsule.identity.capsuleVersion,
      checks: { scopeOk: false, contractsOk: false, checkTablesOk: false, baseRunsOk: false, perturbationOk: false },
      perturbationSummaries: [],
      issues,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  }

  let scopeOk = true;
  const claimWorktreePath = typeof input.claim.fields.worktreePath === 'string' ? input.claim.fields.worktreePath : undefined;
  if (
    input.worktreePath !== undefined &&
    claimWorktreePath !== undefined &&
    normalizedPath(input.worktreePath) !== normalizedPath(claimWorktreePath)
  ) {
    scopeOk = false;
    issues.push({
      code: 'WORKTREE_PATH_CONFLICT',
      severity: 'error',
      path: normalizedPath(input.worktreePath),
      message: `worktreePath '${input.worktreePath}' conflicts with claim.fields.worktreePath '${claimWorktreePath}'.`,
      fix: 'Supply the same isolated worktree path in both worktreePath and claim.fields.worktreePath.',
    });
  }
  const worktreePath = input.worktreePath ?? claimWorktreePath;
  const branch = typeof input.claim.fields.branch === 'string' ? input.claim.fields.branch : undefined;
  const scope = capsule.settlementContract.scope;
  const verification = capsule.settlementContract.taskVerification?.[input.taskId];
  let observedTreePaths: readonly string[] | undefined;

  if (worktreePath !== undefined && scope !== undefined) {
    const canonicalWt = normalizedPath(worktreePath);
    if (canonicalWt === scope.checkout) {
      scopeOk = false;
      issues.push({
        code: 'WORKTREE_IS_COORDINATOR_CHECKOUT',
        severity: 'error',
        path: canonicalWt,
        message: `Claimed worktree '${canonicalWt}' is the coordinator checkout that prepare read.`,
        fix: `Work in an isolated worktree forked from '${verification?.baseRef ?? 'base'}' at ${verification?.baseCommit ?? 'baseCommit'}.`,
      });
    }
    if (deps.observeWorktree !== undefined) {
      const observed = await deps.observeWorktree(worktreePath);
      if (observed.kind !== 'tree') {
        scopeOk = false;
        issues.push({
          code: 'WORKTREE_UNOBSERVABLE',
          severity: 'error',
          path: canonicalWt,
          message: observed.kind === 'no-work-tree' ? `Path '${canonicalWt}' is not a git worktree.` : observed.cause,
          fix: 'Ensure worktreePath points to an isolated git worktree root.',
        });
      } else {
        if (input.changedFiles === undefined && observed.head !== undefined && verification?.baseCommit !== undefined) {
          try {
            const reader = await observationalReader()();
            const stdout = await reader.nameOnly(
              observed.repository,
              observed.toplevel,
              verification.baseCommit,
              observed.head,
            );
            observedTreePaths = stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
          } catch {
            scopeOk = false;
            issues.push({
              code: 'SCOPE_UNVERIFIED',
              severity: 'error',
              path: canonicalWt,
              message: `Could not compute git diff from ${verification.baseCommit} to ${observed.head} in '${canonicalWt}'.`,
              fix: 'Ensure the worktree holds both baseCommit and HEAD, or pass changedFiles explicitly.',
            });
          }
        }
        const wtBreach = worktreeBreach(canonicalWt, branch, observed, {
          scope,
          ...(verification?.baseRef === undefined ? {} : { baseRef: verification.baseRef }),
          ...(verification?.baseCommit === undefined ? {} : { baseCommit: verification.baseCommit }),
        });
        if (wtBreach !== undefined) {
          scopeOk = false;
          issues.push({
            code: `WORKTREE_${wtBreach.cause.toUpperCase().replace(/-/g, '_')}`,
            severity: 'error',
            path: canonicalWt,
            message: `Worktree scope breach (${wtBreach.cause}): ${wtBreach.detail}.`,
            fix: `Fork an isolated worktree from ${verification?.baseRef ?? 'baseRef'} at ${verification?.baseCommit ?? 'baseCommit'}.`,
          });
        }
        if (verification?.baseCommit !== undefined) {
          const baseErr = baseBreach(observed.holdsBase, verification.baseCommit, verification.baseRef);
          if (baseErr !== undefined) {
            scopeOk = false;
            issues.push({
              code: 'BASE_COMMIT_NOT_HELD',
              severity: 'error',
              path: canonicalWt,
              message: `Worktree does not hold pinned baseCommit ${verification.baseCommit}.`,
              fix: `Rebase or re-fork the task worktree onto ${verification.baseCommit}.`,
            });
          }
        }
        if (observed.dirtyPaths.length > 0) {
          scopeOk = false;
          issues.push({
            code: 'UNCOMMITTED_CHANGES',
            severity: 'error',
            path: observed.dirtyPaths[0],
            message: `Worktree has uncommitted changes: ${observed.dirtyPaths.join(', ')}.`,
            fix: 'Commit intended task changes and remove untracked scratch artifacts before handoff.',
          });
        }
      }
    } else if (input.changedFiles === undefined) {
      scopeOk = false;
      issues.push({
        code: 'SCOPE_UNVERIFIED',
        severity: 'error',
        path: canonicalWt,
        message: `Cannot verify changed files in '${canonicalWt}' because no worktree observer or changedFiles list was provided.`,
        fix: 'Supply changedFiles or run verify-claim with a configured git worktree observer.',
      });
    }
  }

  const effectiveChangedFiles = input.changedFiles ?? observedTreePaths ?? [];
  const allowedFiles = new Set([...taskContext.files, ...taskContext.testFiles].map(normalizeRepoRelativePath));
  const policy = capsule.settlementContract.invariantPolicy;
  for (const file of effectiveChangedFiles) {
    const norm = normalizeRepoRelativePath(file);
    if (!allowedFiles.has(norm)) {
      const refusedAtSettle = policy !== undefined && refusedOutside(policy, [norm]).length > 0;
      if (refusedAtSettle) scopeOk = false;
      issues.push({
        code: 'FILE_OUT_OF_SCOPE',
        severity: refusedAtSettle ? 'error' : 'warning',
        path: norm,
        message: `Changed file '${norm}' is outside task '${input.taskId}' allowed scope (${[...allowedFiles].join(', ')}).`,
        fix: refusedAtSettle
          ? `Revert '${norm}' or call propose-decision if task '${input.taskId}' legitimately requires modifying it.`
          : `Keep '${norm}' only when the task needs it, and name it in the report. Settle records it and applies each invariant that covers it.`,
      });
    }
  }

  const contractIssues = checkClaimContracts(capsule, input.taskId, input.claim);
  const contractsOk = contractIssues.length === 0;
  issues.push(...contractIssues);

  const { testgenChecks, fileChecks } = collectBoundChecks(capsule, input.taskId);
  const candidatePaths = [...new Set([
    ...taskContext.testFiles,
    ...(input.changedFiles ?? []),
    ...fileChecks.map((f) => f.path),
  ])];
  const filesMap = await loadCandidateFiles(candidatePaths, worktreePath, input.fileContents);

  let checkTablesOk = true;
  const matchedPathByUnit = new Map<string, string>();
  for (const entry of testgenChecks) {
    const key = `${entry.unitKind}:${entry.unitId}`;
    if (entry.request.cases.length === 0 && (entry.request.metamorphic?.length ?? 0) > 0) {
      const refMatches = [...filesMap.entries()]
        .filter(([, text]) => text.includes(entry.request.propertyRef))
        .map(([filePath]) => filePath);
      if (refMatches.length === 0) {
        checkTablesOk = false;
        issues.push({
          code: 'MISSING_EMITTED_TEST',
          severity: 'error',
          unitId: entry.unitId,
          message: `No emitted test for ${entry.unitKind} '${entry.unitId}' references '${entry.request.propertyRef}'.`,
          fix: `Generate and commit the metamorphic test for '${entry.request.propertyRef}' using testgen.`,
        });
      } else {
        matchedPathByUnit.set(key, refMatches[0]!);
      }
      continue;
    }

    const { mismatches, paths } = compareCheckTables(
      [{ decisionId: entry.unitId, request: entry.request }],
      filesMap,
    );
    const matching = paths.get(entry.unitId) ?? [];
    if (matching[0] !== undefined) matchedPathByUnit.set(key, matching[0]);
    for (const mismatch of mismatches) {
      checkTablesOk = false;
      issues.push({
        code: 'CHECK_TABLE_MISMATCH',
        severity: 'error',
        unitId: entry.unitId,
        ...(matching[0] === undefined ? {} : { path: matching[0] }),
        message: mismatch.message,
        fix: `Regenerate or update the emitted test for '${entry.unitId}' (${entry.request.propertyRef}) so its cases exactly match the approved table.`,
      });
    }
  }

  for (const entry of fileChecks) {
    const key = `${entry.unitKind}:${entry.unitId}`;
    matchedPathByUnit.set(key, entry.path);
    if (!filesMap.has(entry.path)) {
      checkTablesOk = false;
      issues.push({
        code: 'MISSING_CHECK_FILE',
        severity: 'error',
        unitId: entry.unitId,
        path: entry.path,
        message: `Declared test file '${entry.path}' for ${entry.unitKind} '${entry.unitId}' was not found.`,
        fix: `Create '${entry.path}' in the task worktree and include it in testFiles.`,
      });
    }
  }

  let baseRunsOk = true;
  const baseRuns = input.claim.baseRuns ?? [];
  const baseRunById = new Map<string, BaseDecisionRun>(baseRuns.map((run) => [run.decisionId, run]));
  const probe = capsule.settlementContract.verificationProfile?.tests.probe;

  for (const check of [...testgenChecks, ...fileChecks]) {
    if (check.unitKind !== 'decision') continue;
    const run = baseRunById.get(check.unitId);
    if (run === undefined) {
      baseRunsOk = false;
      issues.push({
        code: 'MISSING_BASE_RUN',
        severity: 'error',
        unitId: check.unitId,
        message: `Missing baseRuns entry for bound decision check '${check.unitId}'.`,
        fix: `Run the test for '${check.unitId}' against baseCommit and attach its baseRuns record.`,
      });
      continue;
    }
    if (verification?.baseCommit !== undefined && run.baseCommit !== verification.baseCommit) {
      baseRunsOk = false;
      issues.push({
        code: 'BASE_RUN_COMMIT_MISMATCH',
        severity: 'error',
        unitId: check.unitId,
        message: `baseRuns['${check.unitId}'].baseCommit (${run.baseCommit}) does not match pinned baseCommit (${verification.baseCommit}).`,
        fix: `Execute the base run against ${verification.baseCommit} and record the exact commit.`,
      });
    }
    const testPath = matchedPathByUnit.get(`decision:${check.unitId}`);
    if (testPath !== undefined) {
      const content = filesMap.get(testPath);
      if (content !== undefined) {
        const expectedBlob = computeGitBlobDigest(content, run.testBlob.length === 64 ? 'sha256' : 'sha1');
        if (run.testBlob !== expectedBlob) {
          baseRunsOk = false;
          issues.push({
            code: 'BASE_RUN_BLOB_MISMATCH',
            severity: 'error',
            unitId: check.unitId,
            path: testPath,
            message: `baseRuns['${check.unitId}'].testBlob (${run.testBlob}) does not match '${testPath}' blob (${expectedBlob}).`,
            fix: `Recompute testBlob from the committed '${testPath}' bytes (git hash-object ${testPath}).`,
          });
        }
      }
      if (probe !== undefined && probe.command.state === 'resolved' && probe.files !== 'none') {
        const expectedArgv = probeArgv(probe.files, probe.command.argv, [testPath]);
        if (JSON.stringify(run.argv) !== JSON.stringify(expectedArgv)) {
          baseRunsOk = false;
          issues.push({
            code: 'BASE_RUN_ARGV_MISMATCH',
            severity: 'error',
            unitId: check.unitId,
            path: testPath,
            message: `baseRuns['${check.unitId}'].argv (${JSON.stringify(run.argv)}) differs from pinned probe argv (${JSON.stringify(expectedArgv)}).`,
            fix: `Run with pinned probe argv: ${JSON.stringify(expectedArgv)}.`,
          });
        }
      }
    }
    if (probe !== undefined && run.exitCode !== 0 && !probe.failureExitCodes.codes.includes(run.exitCode)) {
      baseRunsOk = false;
      issues.push({
        code: 'BASE_RUN_EXIT_CODE_INVALID',
        severity: 'error',
        unitId: check.unitId,
        message: `baseRuns['${check.unitId}'].exitCode (${run.exitCode}) is neither 0 nor a declared failure exit code (${probe.failureExitCodes.codes.join(', ')}).`,
        fix: 'Fix the test runner invocation so failure exit codes match verificationProfile.tests.probe.failureExitCodes.',
      });
    }
    if (run.exitCode !== 0 && run.baseFailureKind === 'runner-error') {
      baseRunsOk = false;
      issues.push({
        code: 'BASE_RUN_NOT_ASSERTION_KILL',
        severity: 'error',
        unitId: check.unitId,
        message: `baseRuns['${check.unitId}'] failed with '${run.baseFailureKind}' instead of 'assertion-failed' or 'missing-target'.`,
        fix: 'Fix the test runner error so the test fails on an assertion or missing target against the base commit.',
      });
    }
  }

  let perturbationOk = true;
  const perturbationSummaries: VerifyClaimPerturbation[] = [];
  for (const check of testgenChecks) {
    const key = `${check.unitKind}:${check.unitId}`;
    const testPath = matchedPathByUnit.get(key);
    const source = testPath === undefined ? undefined : filesMap.get(testPath);
    if (source !== undefined) {
      const tautology = detectTautologicalTestSource(source);
      if (tautology !== undefined) {
        perturbationOk = false;
        issues.push({
          code: 'TAUTOLOGICAL_TEST',
          severity: 'error',
          unitId: check.unitId,
          ...(testPath === undefined ? {} : { path: testPath }),
          message: `Emitted test '${testPath}' for '${check.unitId}': ${tautology}`,
          fix: 'Remove .skip/.only or tautological assertions so the test genuinely exercises the specification cases.',
        });
      }
    }

    const pairs = check.request.cases
      .map(unpackCasePair)
      .filter((pair): pair is NonNullable<typeof pair> => pair !== undefined);
    if (pairs.length === 0) {
      perturbationSummaries.push({ unitKind: check.unitKind, unitId: check.unitId, totalCases: 0, killedCases: 0, passed: true });
      continue;
    }

    const expectedDomain =
      check.request.domain.kind === 'record' ? check.request.domain.fields.expected : undefined;
    if (expectedDomain === undefined) {
      perturbationSummaries.push({ unitKind: check.unitKind, unitId: check.unitId, totalCases: pairs.length, killedCases: 0, passed: true });
      continue;
    }
    if (deps.evaluateCheck !== undefined) {
      let killedCases = 0;
      let positiveOk = true;
      for (const pair of pairs) {
        const actual = await deps.evaluateCheck(check.unitId, pair.input);
        if (canonicalCheckJson(actual) !== canonicalCheckJson(pair.expected)) {
          positiveOk = false;
          issues.push({
            code: 'POSITIVE_CHECK_FAILED',
            severity: 'error',
            unitId: check.unitId,
            message: `Positive check failed for '${check.unitId}' on input ${canonicalCheckJson(pair.input)}: expected ${canonicalCheckJson(pair.expected)}, got ${canonicalCheckJson(actual)}.`,
            fix: `Fix the implementation for '${check.unitId}' to match the approved expected output.`,
          });
        }
        const counterfactual = perturbCheckValue(expectedDomain, pair.expected);
        if (counterfactual === undefined) {
          positiveOk = false;
          issues.push({
            code: 'COUNTERFACTUAL_UNAVAILABLE',
            severity: 'error',
            unitId: check.unitId,
            message: `No distinct counterfactual value exists in expected domain for '${check.unitId}' on input ${canonicalCheckJson(pair.input)}.`,
            fix: `Widen the expected CheckDomain for '${check.unitId}' so counterfactual perturbation can produce a distinct value.`,
          });
        } else if (canonicalCheckJson(actual) !== canonicalCheckJson(counterfactual)) {
          killedCases += 1;
        }
      }
      const passed = positiveOk && killedCases === pairs.length;
      if (!passed) perturbationOk = false;
      perturbationSummaries.push({ unitKind: check.unitKind, unitId: check.unitId, totalCases: pairs.length, killedCases, passed });
      continue;
    }

    if (deps.runProbe !== undefined && testPath !== undefined) {
      const pos = await deps.runProbe({ unitId: check.unitId, testPath, mode: 'positive', cases: pairs });
      if (pos.exitCode !== 0) {
        perturbationOk = false;
        issues.push({
          code: 'POSITIVE_PROBE_FAILED',
          severity: 'error',
          unitId: check.unitId,
          path: testPath,
          message: `Positive local probe failed for '${check.unitId}' (${testPath}) with exit ${pos.exitCode}.`,
          fix: `Fix the implementation or test '${testPath}' until the positive probe passes (exit 0).`,
        });
      }
      let killedCases = 0;
      let counterfactualAvailable = true;
      for (const pair of pairs) {
        const counterfactual = perturbCheckValue(expectedDomain, pair.expected);
        if (counterfactual === undefined) {
          counterfactualAvailable = false;
          perturbationOk = false;
          issues.push({
            code: 'COUNTERFACTUAL_UNAVAILABLE',
            severity: 'error',
            unitId: check.unitId,
            path: testPath,
            message: `No distinct counterfactual value exists in expected domain for '${check.unitId}' (${testPath}).`,
            fix: `Widen the expected CheckDomain for '${check.unitId}' so counterfactual perturbation can produce a distinct value.`,
          });
          continue;
        }
        const cf = await deps.runProbe({
          unitId: check.unitId,
          testPath,
          mode: 'counterfactual',
          cases: [{ input: pair.input, expected: counterfactual }],
        });
        const failureKind =
          cf.exitCode !== 0 && cf.output.trim().length > 0
            ? classifyBaseFailure(cf.output, cf.exitCode)
            : undefined;
        if (cf.exitCode !== 0 && failureKind !== 'runner-error') {
          killedCases += 1;
        } else {
          perturbationOk = false;
          issues.push({
            code: failureKind === 'runner-error' ? 'COUNTERFACTUAL_RUNNER_ERROR' : 'COUNTERFACTUAL_NOT_KILLED',
            severity: 'error',
            unitId: check.unitId,
            path: testPath,
            message:
              failureKind === 'runner-error'
                ? `Counterfactual perturbation for '${check.unitId}' (${testPath}) failed with a runner error instead of an assertion failure.`
                : `Counterfactual perturbation for '${check.unitId}' (${testPath}) still passed (exit 0); assertions are vacuous.`,
            fix:
              failureKind === 'runner-error'
                ? `Fix the test runner invocation for '${testPath}' so perturbed cases fail on specification assertions.`
                : `Strengthen assertions in '${testPath}' so perturbed expected values fail the test.`,
          });
        }
      }
      const passed = pos.exitCode === 0 && counterfactualAvailable && killedCases === pairs.length;
      perturbationSummaries.push({ unitKind: check.unitKind, unitId: check.unitId, totalCases: pairs.length, killedCases, passed });
      continue;
    }

    const baseRun = baseRunById.get(check.unitId);
    if (baseRun?.perturbation !== undefined) {
      const summary = baseRun.perturbation;
      const passed = summary.passed && summary.killedCases >= summary.totalCases && summary.totalCases >= pairs.length;
      if (!passed) {
        perturbationOk = false;
        issues.push({
          code: 'PERTURBATION_FAILED',
          severity: 'error',
          unitId: check.unitId,
          message: `Reported perturbation for '${check.unitId}' killed ${summary.killedCases}/${summary.totalCases} cases (expected >= ${pairs.length}).`,
          fix: `Ensure the check for '${check.unitId}' kills all counterfactual perturbations.`,
        });
      }
      perturbationSummaries.push({ unitKind: check.unitKind, unitId: check.unitId, ...summary, passed });
    } else {
      perturbationOk = false;
      issues.push({
        code: 'PERTURBATION_NOT_EXECUTED',
        severity: 'error',
        unitId: check.unitId,
        ...(testPath === undefined ? {} : { path: testPath }),
        message: `Counterfactual perturbation for ${check.unitKind} '${check.unitId}' was not executed (no evaluateCheck, runProbe, or baseRuns.perturbation summary).`,
        fix: check.unitKind === 'decision'
          ? `Execute local counterfactual perturbations and attach baseRuns['${check.unitId}'].perturbation, or supply evaluateCheck/runProbe.`
          : `Supply evaluateCheck or runProbe to execute counterfactual perturbations for requirement '${check.unitId}'.`,
      });
      perturbationSummaries.push({
        unitKind: check.unitKind,
        unitId: check.unitId,
        totalCases: pairs.length,
        killedCases: 0,
        passed: false,
      });
    }
  }

  const passed = issues.every((issue) => issue.severity !== 'error');
  return {
    passed,
    taskId: input.taskId,
    capsuleVersion: capsule.identity.capsuleVersion,
    checks: { scopeOk, contractsOk, checkTablesOk, baseRunsOk, perturbationOk },
    perturbationSummaries,
    issues,
    durationMs: Math.max(0, Date.now() - startMs),
  };
}

/**
 * Stateless worker-callable preflight (`verify-claim`).
 * Reads the pinned capsule from custody without writing any ledger event.
 */
export async function handleVerifyClaim(
  raw: Record<string, unknown>,
  _stateDir: string,
  ctx?: DispatchContext,
  deps: VerifyClaimDeps = {},
): Promise<ToolResult> {
  const parsed = VerifyClaimInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, error: { code: 'INVALID_INPUT', message: parsed.error.message } };
  }
  const input = parsed.data;
  let capsule = deps.capsule;
  if (capsule === undefined) {
    if (ctx === undefined) {
      return { success: false, error: { code: 'PREPARED_DETAIL_UNAVAILABLE', message: 'No event store context available to load capsule.' } };
    }
    let targetVersion = input.capsuleVersion;
    if (targetVersion === undefined) {
      const rows = await ctx.eventStore.query(input.featureId, { type: 'workflow.prepared' });
      const latest = latestPreparedRecordOf(rows);
      if (latest === undefined) {
        return {
          success: false,
          error: { code: 'PREPARED_DETAIL_UNAVAILABLE', message: `No prepared capsule found for '${input.featureId}'.` },
        };
      }
      targetVersion = latest.record.capsuleVersion;
    }
    const found = await findPreparedCapsule(ctx, input.featureId, targetVersion);
    if (!found.found) {
      return {
        success: false,
        error: { code: 'PREPARED_DETAIL_UNAVAILABLE', message: `Prepared capsule v${targetVersion} for '${input.featureId}' was not found.` },
      };
    }
    capsule = found.capsule;
  }

  const scope = capsule.settlementContract.scope;
  const baseCommit = capsule.settlementContract.taskVerification?.[input.taskId]?.baseCommit;
  const effectiveDeps: VerifyClaimDeps =
    deps.observeWorktree === undefined && ctx !== undefined && scope !== undefined && baseCommit !== undefined
      ? {
          ...deps,
          observeWorktree: (dir: string) =>
            (ctx.treeObserver ?? ((d: string, b: string, r?: string) => observeConstrainedClaimedTree(d, b, r, 'immutable')))(
              dir,
              baseCommit,
              scope.repository,
            ),
        }
      : deps;

  const output = await verifyClaimAgainstCapsule(capsule, input, effectiveDeps);
  return { success: true, data: output };
}
