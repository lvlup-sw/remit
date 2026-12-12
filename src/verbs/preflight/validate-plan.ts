/**
 * Pre-approval validator (`validate-plan`).
 * Validates a draft design record before human approval and appends zero ledger events.
 * Checks Markdown heading boundaries, including fenced `remit-plan-v1` blocks bleeding into the last section.
 * Also validates `CheckDomain` limits, `tier: 'fork'` explicit-answer rules, boundary limit coverage, and `testFiles` against `.remit.yml`.
 * When the plan names a featureId, the check reads that workflow.
 * It reports a changed approved unit, a refused supersedes value, a dropped check, and a task over the 64-path caps.
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import { resolveVerificationProfile } from '../../config/verification-profile.js';
import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import type { ToolResult } from '../../format.js';
import {
  uncoveredCheckLimits,
  type CheckLimit,
  type UnitCheck,
} from '../../workflow/design-record/decision-check.js';
import { readDesignRecord } from '../../workflow/design-record/read.js';
import { designUnitReference, type DesignRecordSnapshot, type SourceSpan } from '../../workflow/design-record/schema.js';
import { matchesAnyGlob, testPathWellFormednessError } from '../../workflow/design-record/test-path.js';
import { validateDesignRecord, type PlanFinding } from '../../workflow/design-record/validate.js';
import type { VerificationProfile } from '../../workflow/verification/profile.js';
import { loadCheckoutConfig } from '../prepare/prepare-scope.js';
import { MAX_RAW_RATIONALE_BYTES } from '../prepare/packet-synthesis.js';
import {
  ValidatePlanByteSpanSchema,
  ValidatePlanInputSchema,
  ValidatePlanIssueSchema,
  ValidatePlanOutputSchema,
  type ValidatePlanByteSpan,
  type ValidatePlanInput,
  type ValidatePlanIssue,
  type ValidatePlanOutput,
} from './schemas.js';
import { reviewStoredWorkflow, storedPlanIssues, type StoredWorkflow } from './stored-plan.js';

export {
  ValidatePlanByteSpanSchema,
  ValidatePlanInputSchema,
  ValidatePlanIssueSchema,
  ValidatePlanOutputSchema,
  type ValidatePlanByteSpan,
  type ValidatePlanInput,
  type ValidatePlanIssue,
  type ValidatePlanOutput,
};

/** A task lists at most this many paths in files, and at most this many in testFiles. The capsule schema uses the same limits. */
const MAX_TASK_FILES = 64;

/** Optional test seams for `validate-plan`. */
export interface ValidatePlanDeps {
  readonly verificationProfile?: VerificationProfile;
  /** Supplies the stored workflow in place of the event store. Undefined means the stream is new. */
  readonly loadWorkflow?: (featureId: string) => Promise<StoredWorkflow | undefined>;
}

/** Format one uncovered domain limit into concise repair instructions. */
function formatLimit(limit: CheckLimit): string {
  return 'length' in limit ? `${limit.path}.length=${limit.length}` : `${limit.path}=${JSON.stringify(limit.value)}`;
}

/** Derive an actionable fix for one whole-plan finding. */
function fixForFinding(finding: PlanFinding, snapshot: DesignRecordSnapshot): string {
  switch (finding.code) {
    case 'DEPENDENCY_CYCLE':
      return `Break the dependency cycle among ${finding.taskIds.join(', ')} in tasks[].blockedBy.`;
    case 'PARALLEL_FILE_CONFLICT':
      return `Give parallel tasks ${finding.taskIds.join(' and ')} disjoint files[], or set parallelizable: false / add blockedBy.`;
    case 'UNKNOWN_APPLIES_TO':
      return `Update appliesTo on ${finding.decisionIds?.join(', ') ?? 'the decision'} to reference declared requirement or task IDs.`;
    case 'INVALID_DECISION_STRUCTURE': {
      const id = finding.decisionIds?.[0];
      if (finding.message.includes('fork')) {
        return `Set status: "answered" with an explicit "answer" (or status: "delegated") on fork decision '${id ?? ''}'.`;
      }
      if (finding.message.includes('answer')) {
        return `Provide a non-empty "answer" field on answered decision '${id ?? ''}'.`;
      }
      return `Fix decision '${id ?? ''}' structure to match DesignDecisionSchema (${finding.message}).`;
    }
    case 'INVALID_DECISION_CHECK':
    case 'INVALID_REQUIREMENT_CHECK': {
      const unitId = finding.decisionIds?.[0] ?? finding.requirementIds[0] ?? 'unit';
      if (finding.message.includes('Uncovered boundary limits')) {
        const check: UnitCheck | undefined = finding.decisionIds?.[0]
          ? snapshot.decisions?.find((d) => d.id === finding.decisionIds?.[0])?.check
          : snapshot.requirementChecks?.find((r) => r.id === finding.requirementIds[0])?.check;
        const missing = check?.kind === 'testgen' ? uncoveredCheckLimits(check).map(formatLimit).join(', ') : '';
        return `Add cases covering [${missing || 'all threshold bounds'}] to '${unitId}'.check.cases, or set waiveBoundaryCoverage: true.`;
      }
      return `Repair '${unitId}'.check domains/cases so every case lies inside its declared CheckDomain and inputs are unique.`;
    }
    default:
      return `Resolve ${finding.code}: ${finding.message}`;
  }
}

/** Convert a UTF-16 string index into a UTF-8 byte offset in `rawText`. */
function utf8ByteOffset(rawText: string, charIndex: number): number {
  return Buffer.byteLength(rawText.slice(0, charIndex), 'utf8');
}

/** Collect byte spans and check for `remit-plan-v1` fence bleeding or oversized DR rationales. */
function inspectMarkdownSpans(
  rawText: string,
  snapshot: DesignRecordSnapshot,
): { readonly byteSpans: ValidatePlanByteSpan[]; readonly issues: ValidatePlanIssue[] } {
  const issues: ValidatePlanIssue[] = [];
  const byteSpans: ValidatePlanByteSpan[] = [
    {
      kind: 'plan',
      id: 'remit-plan-v1',
      start: utf8ByteOffset(rawText, snapshot.planSpan.start),
      end: utf8ByteOffset(rawText, snapshot.planSpan.end),
      startLine: snapshot.planSpan.startLine,
      endLine: snapshot.planSpan.endLine,
      bytes: Buffer.byteLength(rawText.slice(snapshot.planSpan.start, snapshot.planSpan.end), 'utf8'),
    },
  ];

  for (const def of snapshot.definitions) {
    const bodyText = rawText.slice(def.bodySpan.start, def.bodySpan.end);
    const trimmed = bodyText.trim();
    const rawStatement = trimmed.length === 0 ? def.title : `${def.title}\n${trimmed}`;
    const bytes = Buffer.byteLength(rawStatement, 'utf8');
    const overlapsPlan =
      def.bodySpan.start < snapshot.planSpan.end && def.bodySpan.end > snapshot.planSpan.start;
    byteSpans.push({
      kind: 'requirement',
      id: def.id,
      start: utf8ByteOffset(rawText, def.bodySpan.start),
      end: utf8ByteOffset(rawText, def.bodySpan.end),
      startLine: def.bodySpan.startLine,
      endLine: def.bodySpan.endLine,
      bytes,
      overlapsPlan,
    });
    if (overlapsPlan) {
      issues.push({
        code: 'PLAN_FENCE_BLEEDS_INTO_RATIONALE',
        severity: 'error',
        unitId: def.id,
        span: def.bodySpan,
        message: `Requirement '${def.id}' bodySpan (${bytes} bytes) overlaps the fenced remit-plan-v1 block.`,
        fix: `Add a closing Markdown heading (for example '## Tasks') immediately before \`\`\`remit-plan-v1 so the plan fence does not bleed into '${def.id}'.`,
      });
    } else if (bytes > MAX_RAW_RATIONALE_BYTES) {
      issues.push({
        code: 'RATIONALE_EXCEEDS_BYTE_LIMIT',
        severity: 'error',
        unitId: def.id,
        span: def.bodySpan,
        message: `Requirement '${def.id}' rationale is ${bytes} UTF-8 bytes, exceeding the ${MAX_RAW_RATIONALE_BYTES}-byte limit.`,
        fix: `Trim '${def.id}' prose to <= ${MAX_RAW_RATIONALE_BYTES} UTF-8 bytes or split it into separate DR sections.`,
      });
    }
  }

  for (const task of snapshot.tasks) {
    byteSpans.push({
      kind: 'task',
      id: task.id,
      start: utf8ByteOffset(rawText, task.span.start),
      end: utf8ByteOffset(rawText, task.span.end),
      startLine: task.span.startLine,
      endLine: task.span.endLine,
      bytes: Buffer.byteLength(rawText.slice(task.span.start, task.span.end), 'utf8'),
    });
  }
  for (const decision of snapshot.decisions ?? []) {
    byteSpans.push({
      kind: 'decision',
      id: decision.id,
      start: utf8ByteOffset(rawText, decision.span.start),
      end: utf8ByteOffset(rawText, decision.span.end),
      startLine: decision.span.startLine,
      endLine: decision.span.endLine,
      bytes: Buffer.byteLength(rawText.slice(decision.span.start, decision.span.end), 'utf8'),
    });
  }

  return { byteSpans, issues };
}

/** A path that holds a glob character. Settle compares exact paths, so such an entry matches no changed file. A bracket stays literal, because route files such as `[id].ts` use it. */
const GLOB_CHARACTER = /[*?{}]/u;

/**
 * Report each `files` or `testFiles` entry that is not one exact file path.
 * Settle compares the changed paths with these lists one path at a time, so a directory or a pattern matches nothing.
 * `isDirectory` reports a path that is a directory in the checkout. Without it, only a trailing slash marks a directory.
 */
function inspectExactPaths(snapshot: DesignRecordSnapshot, isDirectory?: (file: string) => boolean): ValidatePlanIssue[] {
  const issues: ValidatePlanIssue[] = [];
  for (const task of snapshot.tasks) {
    const fields: ReadonlyArray<readonly [string, readonly string[]]> = [['files', task.files], ['testFiles', task.testFiles]];
    for (const [field, list] of fields) {
      for (const file of list) {
        const directory = file.endsWith('/') || isDirectory?.(file) === true;
        if (!directory && !GLOB_CHARACTER.test(file)) continue;
        issues.push({
          code: 'FILE_ENTRY_NOT_EXACT',
          severity: 'error',
          unitId: task.id,
          span: task.span,
          path: file,
          message: `Task ${task.id} lists '${file}' in ${field}. It is ${directory ? 'a directory' : 'a pattern'}, `
            + 'and settle compares exact file paths, so it matches no changed file.',
          fix: `List each file by its exact path. Put source paths in files and test paths in testFiles. ${FILE_FIELDS_NOTE}`,
        });
      }
    }
  }
  return issues;
}

/** What each task path list changes. The repair text of a path finding states it. */
const FILE_FIELDS_NOTE = 'Both lists bound the scope that settle accepts and hold at most 64 paths each. '
  + 'Only files decides which parallel tasks overlap. Only testFiles must match the test globs of .remit.yml, and a high-risk task needs at least one.';

/** Validate declared task `testFiles` and `kind: 'test'` paths against the verification profile. */
function inspectTestFiles(
  snapshot: DesignRecordSnapshot,
  profile: VerificationProfile,
): ValidatePlanIssue[] {
  const issues: ValidatePlanIssue[] = [];
  const globsTerm = profile.tests.globs;
  if (globsTerm.state === 'unresolved') {
    issues.push({
      code: 'TEST_GLOBS_UNRESOLVED',
      severity: 'error',
      message: globsTerm.reason,
      fix: 'Configure verification.tests.globs in .remit.yml with at least one matching test glob.',
    });
    return issues;
  }
  const probeGlobs = profile.tests.probe.globs;
  const checkPath = (file: string, unitId: string, kind: 'task' | 'decision' | 'requirement', span: SourceSpan): void => {
    const problem = testPathWellFormednessError(file, globsTerm.globs);
    if (problem !== null) {
      issues.push({
        code: 'INVALID_TEST_FILE',
        severity: 'error',
        unitId,
        path: file,
        span,
        message: `${kind === 'task' ? 'Task' : kind === 'decision' ? 'Decision' : 'Requirement'} '${unitId}' declares test path '${file}': ${problem}.`,
        fix: `Use a repo-relative test path matching verification.tests.globs (${globsTerm.globs.join(', ')}).`,
      });
      return;
    }
    if (probeGlobs !== undefined && probeGlobs.length > 0 && !matchesAnyGlob(file, probeGlobs)) {
      issues.push({
        code: 'TEST_FILE_NOT_IN_PROBE_GLOBS',
        severity: 'error',
        unitId,
        path: file,
        span,
        message: `Test path '${file}' on '${unitId}' does not match verification.tests.probe.globs (${probeGlobs.join(', ')}).`,
        fix: `Rename '${file}' to match [${probeGlobs.join(', ')}] or update verification.tests.probe.globs in .remit.yml.`,
      });
    }
  };

  for (const task of snapshot.tasks) {
    for (const file of task.testFiles) {
      checkPath(file, task.id, 'task', task.span);
    }
  }
  for (const decision of snapshot.decisions ?? []) {
    if (decision.check?.kind === 'test') {
      checkPath(decision.check.path, decision.id, 'decision', decision.span);
    }
  }
  for (const reqCheck of snapshot.requirementChecks ?? []) {
    if (reqCheck.check.kind === 'test') {
      const span = snapshot.definitions.find((d) => d.id === reqCheck.id)?.span ?? snapshot.planSpan;
      checkPath(reqCheck.check.path, reqCheck.id, 'requirement', span);
    }
  }
  const hasNamedChecks =
    (snapshot.decisions ?? []).some((d) => d.check?.kind === 'test' || d.check?.kind === 'testgen') ||
    (snapshot.requirementChecks ?? []).some((r) => r.check.kind === 'test' || r.check.kind === 'testgen');
  if (hasNamedChecks) {
    if (profile.tests.probe.command.state === 'unresolved') {
      issues.push({
        code: 'TEST_PROBE_UNRESOLVED',
        severity: 'error',
        message: `Draft binds named checks, but verification.tests.probe.command is unresolved: ${profile.tests.probe.command.reason}`,
        fix: 'Configure a working verification.tests.probe command in .remit.yml.',
      });
    } else if (profile.tests.probe.files === 'none') {
      issues.push({
        code: 'TEST_PROBE_NO_FILE_OPERAND',
        severity: 'error',
        message: 'Draft binds named checks, but verification.tests.probe.files is "none" and cannot select individual test files.',
        fix: 'Configure verification.tests.probe.files as "as-arguments" or "after-separator" in .remit.yml.',
      });
    }
  }
  return issues;
}

/**
 * Pure stateless validator for draft design bytes against optional verification profile.
 * The `isDirectory` option reports a plan path that is a directory in the checkout.
 */
export function validatePlanBytes(
  bytes: Uint8Array,
  reference: string,
  options: {
    readonly featureId?: string;
    readonly designVersion?: number;
    readonly requireBoundaryCoverage?: boolean;
    readonly verificationProfile?: VerificationProfile;
    readonly isDirectory?: (file: string) => boolean;
  } = {},
): ValidatePlanOutput {
  const computedApprovalDigest = createHash('sha256').update(bytes).digest('hex');
  const verificationProfileDigest = options.verificationProfile === undefined
    ? undefined
    : contentDigest(options.verificationProfile);
  const read = readDesignRecord(bytes, reference);
  if (read.kind === 'untyped') {
    const issue: ValidatePlanIssue = {
      code: 'UNTYPED_DESIGN_RECORD',
      severity: 'error',
      message: `Design record '${reference}' has no \`\`\`remit-plan-v1 block.`,
      fix: 'Add a fenced ```remit-plan-v1 JSON block under a closing heading (e.g. ## Tasks).',
    };
    return {
      valid: false,
      issues: [issue],
      byteSpans: [],
      computedApprovalDigest,
      ...(verificationProfileDigest === undefined ? {} : { verificationProfileDigest }),
      summary: `Invalid draft '${reference}': missing remit-plan-v1 block.`,
    };
  }
  if (read.kind === 'invalid') {
    const issue: ValidatePlanIssue = {
      code: 'INVALID_DESIGN_RECORD',
      severity: 'error',
      message: read.message,
      fix: `Fix the typed plan syntax or schema error in '${reference}': ${read.message}`,
    };
    return {
      valid: false,
      issues: [issue],
      byteSpans: [],
      computedApprovalDigest,
      ...(verificationProfileDigest === undefined ? {} : { verificationProfileDigest }),
      summary: `Invalid draft '${reference}': ${read.message}`,
    };
  }

  const snapshot = read.snapshot;
  const rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const { byteSpans, issues } = inspectMarkdownSpans(rawText, snapshot);

  const unitReference = (id: string) =>
    designUnitReference(options.featureId ?? 'draft', id, options.designVersion ?? 1);
  const validation = validateDesignRecord(snapshot, {
    requireBoundaryCoverage: options.requireBoundaryCoverage ?? true,
    unitReference,
  });

  for (const task of snapshot.tasks) {
    for (const [field, list] of [['files', task.files], ['testFiles', task.testFiles]] as const) {
      if (list.length <= MAX_TASK_FILES) continue;
      issues.push({
        code: 'TASK_FILE_CAP',
        severity: 'error',
        unitId: task.id,
        span: task.span,
        message: `Task ${task.id} lists ${list.length} paths in ${field}. A task lists at most ${MAX_TASK_FILES} paths in files and at most ${MAX_TASK_FILES} in testFiles.`,
        fix: field === 'files'
          ? `Move test paths from files into testFiles, which has its own cap of ${MAX_TASK_FILES}, or split task ${task.id}.`
          : `Split task ${task.id}, so that each task lists at most ${MAX_TASK_FILES} test paths.`,
      });
    }
  }

  for (const finding of validation.findings) {
    const unitId = finding.decisionIds?.[0] ?? finding.requirementIds[0] ?? finding.taskIds[0];
    issues.push({
      code: finding.code,
      severity: 'error',
      message: finding.message,
      fix: fixForFinding(finding, snapshot),
      ...(unitId === undefined ? {} : { unitId }),
      span: finding.span,
    });
  }

  for (const decision of snapshot.decisions ?? []) {
    if (decision.tier === 'fork' && decision.contrast === undefined) {
      issues.push({
        code: 'FORK_MISSING_CONTRAST',
        severity: 'warning',
        unitId: decision.id,
        span: decision.span,
        message: `Fork decision '${decision.id}' has no contrastive frame (input, optionA, optionB).`,
        fix: `Add contrast: { input, optionA, optionB, frame } to fork decision '${decision.id}' so reviewers can verify the concrete divergence.`,
      });
    }
  }

  issues.push(...inspectExactPaths(snapshot, options.isDirectory));

  if (options.verificationProfile !== undefined) {
    issues.push(...inspectTestFiles(snapshot, options.verificationProfile));
  }

  const errorCount = issues.filter((issue) => issue.severity === 'error').length;
  const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
  const valid = errorCount === 0;
  return {
    valid,
    issues,
    byteSpans,
    computedApprovalDigest,
    ...(verificationProfileDigest === undefined ? {} : { verificationProfileDigest }),
    summary: valid
      ? `Draft '${reference}' is valid for human approval (${snapshot.tasks.length} task(s), ${warningCount} warning(s)).`
      : `Draft '${reference}' failed pre-approval validation with ${errorCount} error(s) and ${warningCount} warning(s).`,
  };
}

/** A test of whether a plan path is a directory under `root`. A path outside the root is never one. */
function directoryIn(root: string): (file: string) => boolean {
  return (file) => {
    const target = path.resolve(root, file);
    const relative = path.relative(root, target);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    try {
      return statSync(target).isDirectory();
    } catch {
      return false;
    }
  };
}

/** The draft plus the stored-workflow findings. When the store adds nothing, the byte result stays. */
function withStoredIssues(result: ValidatePlanOutput, extra: readonly ValidatePlanIssue[], reference: string): ValidatePlanOutput {
  if (extra.length === 0) return result;
  const issues = [...result.issues, ...extra];
  const errorCount = issues.filter((item) => item.severity === 'error').length;
  const warningCount = issues.filter((item) => item.severity === 'warning').length;
  const valid = errorCount === 0;
  return {
    ...result,
    valid,
    issues,
    summary: valid
      ? `Draft '${reference}' is valid for human approval (${warningCount} warning(s)).`
      : `Draft '${reference}' failed pre-approval validation with ${errorCount} error(s) and ${warningCount} warning(s).`,
  };
}

/**
 * Pre-approval handler (`validate-plan`).
 * Reads the draft design file and checkout `.remit.yml` with zero ledger mutations.
 * When the input names a featureId, it also reads that workflow.
 */
export async function handleValidatePlan(
  raw: Record<string, unknown>,
  _stateDir: string,
  ctx?: DispatchContext,
  deps: ValidatePlanDeps = {},
): Promise<ToolResult> {
  const parsed = ValidatePlanInputSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, error: { code: 'INVALID_INPUT', message: parsed.error.message } };
  }
  const input = parsed.data;
  const reference = input.designRef ?? input.designPath ?? 'inline-design.md';

  let profile: VerificationProfile | undefined = deps.verificationProfile;
  let configIssue: ValidatePlanIssue | undefined;
  if (input.repoRoot !== undefined && profile === undefined) {
    const loaded = loadCheckoutConfig(input.repoRoot);
    if (!loaded.ok) {
      configIssue = {
        code: 'CONFIG_INVALID',
        severity: 'error',
        message: loaded.refusal.message,
        fix: 'Fix or remove the invalid .remit.yml in the checkout root.',
      };
    } else {
      profile = resolveVerificationProfile(input.repoRoot, { loadConfig: () => loaded.config.outcome });
    }
  }

  let bytes: Uint8Array;
  if (input.text !== undefined) {
    bytes = Buffer.from(input.text, 'utf8');
  } else {
    const root = path.resolve(input.repoRoot!);
    const target = path.resolve(root, reference);
    const relative = path.relative(root, target);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return {
        success: false,
        error: { code: 'INVALID_INPUT', message: `Design reference '${reference}' escapes repoRoot.` },
      };
    }
    try {
      const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
      const realRelative = path.relative(realRoot, realTarget);
      if (
        realRelative === '' ||
        realRelative === '..' ||
        realRelative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(realRelative)
      ) {
        return {
          success: false,
          error: { code: 'INVALID_INPUT', message: `Design reference '${reference}' escapes repoRoot.` },
        };
      }
      bytes = await readFile(realTarget);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: true,
        data: {
          valid: false,
          issues: [
            ...(configIssue === undefined ? [] : [configIssue]),
            {
              code: 'DESIGN_FILE_UNREADABLE',
              severity: 'error',
              path: reference,
              message: `Cannot read design file '${reference}': ${msg}`,
              fix: `Ensure '${reference}' exists inside '${root}' and is readable.`,
            },
          ],
          byteSpans: [],
          summary: `Cannot read draft '${reference}'.`,
        } satisfies ValidatePlanOutput,
      };
    }
  }

  const result = validatePlanBytes(bytes, reference, {
    ...(input.featureId === undefined ? {} : { featureId: input.featureId }),
    ...(input.designVersion === undefined ? {} : { designVersion: input.designVersion }),
    ...(input.requireBoundaryCoverage === undefined ? {} : { requireBoundaryCoverage: input.requireBoundaryCoverage }),
    ...(profile === undefined ? {} : { verificationProfile: profile }),
    ...(input.repoRoot === undefined ? {} : { isDirectory: directoryIn(path.resolve(input.repoRoot)) }),
  });

  const drafted = configIssue === undefined ? result : {
    ...result,
    valid: false,
    issues: [configIssue, ...result.issues],
    summary: `Draft '${reference}' failed validation due to invalid .remit.yml and ${result.issues.length} plan issue(s).`,
  } satisfies ValidatePlanOutput;
  const stored = await storedIssues(input.featureId, reference, bytes, ctx, deps);
  return { success: true, data: withStoredIssues(drafted, stored, reference) };
}

/** The stored-workflow findings. When the plan names no feature, or the stream is empty, there are no findings. */
async function storedIssues(
  featureId: string | undefined,
  reference: string,
  bytes: Uint8Array,
  ctx: DispatchContext | undefined,
  deps: ValidatePlanDeps,
): Promise<readonly ValidatePlanIssue[]> {
  if (featureId === undefined) return [];
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return [];
  }
  if (deps.loadWorkflow !== undefined) {
    const loaded = await deps.loadWorkflow(featureId);
    return loaded === undefined ? [] : reviewStoredWorkflow(loaded, featureId, reference, text);
  }
  if (ctx === undefined) return [];
  return storedPlanIssues(ctx.eventStore, featureId, reference, text);
}
