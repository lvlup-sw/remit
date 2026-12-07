/**
 * Binds approved design rationale and the local guidance needed by each task.
 * Each approved and answered decision of the plan becomes a bound decision of each task that it reaches.
 * Each delegated point becomes a delegated choice of those tasks.
 */
import { open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import type { WorkflowAuthorityV1 } from '@lvlup-sw/bifrost-contracts/workflow';
import { appliesToIntersects } from '../../workflow/policy/project-catalog.js';
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import { MAX_DELEGATED_CHOICES } from '../../contract/capsule/remit-capsule.js';
import {
  boundDecisionText,
  decisionReachesTask,
  delegatedDecisionStatement,
  requirementReachesTask,
  type DecisionContrast,
  type DecisionTier,
  type DesignRecordSnapshot,
} from '../../workflow/design-record/schema.js';
import {
  checkTestgenRequest,
  uncoveredCheckLimits,
  unitCheckTestgenRequest,
  type DecisionCheck,
} from '../../workflow/design-record/decision-check.js';
import type { CatalogInvariant } from './bind-authority.js';
import { synthesizeTaskCompiledSpec, type PacketDecisionInput } from './packet-synthesis.js';
import type { DelegationBatch } from './partition-tasks.js';
import type { PreparedDecisionBinding, PrepareRefusal, UnboundDecision, UncoveredCheckLimit } from './types.js';

const MAX_RECORD_BYTES = 4096;
/** The most bound decisions of one task. Knowledge files and plan decisions share this list. */
const MAX_BOUND_DECISIONS = 16;
const MAX_UNIT_CHECKS = 32;
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Resolved mid-build escalation applied to a targeted task slice as an overlay decision. */
export interface OverlayDecisionResolution {
  readonly decisionId: string;
  readonly taskId?: string | undefined;
  readonly appliesTo?: readonly string[] | undefined;
  readonly question: string;
  readonly answer: string;
  readonly default?: string | undefined;
  readonly tier?: DecisionTier | undefined;
  readonly contrast?: DecisionContrast | undefined;
  readonly check?: DecisionCheck | undefined;
}

/** Read a selected decision once. The canonical path must stay under the checkout's knowledge directory. */
async function readDecision(checkout: string, id: string) {
  if (!RECORD_ID.test(id)) throw new Error(`Invalid knowledge decision id '${id}'.`);
  const reference = `.remit/knowledge/${id}.md`;
  const root = await realpath(checkout);
  const expected = path.resolve(root, reference);
  const absolute = await realpath(expected);
  if (absolute !== expected) throw new Error(`Knowledge record '${reference}' must be a regular file in its checkout.`);
  const file = await open(absolute, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) throw new Error(`Knowledge record '${reference}' exceeds its file limits.`);
    const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_RECORD_BYTES) throw new Error(`Knowledge record '${reference}' exceeds its byte limit.`);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    if (!text.trim()) throw new Error(`Knowledge record '${reference}' is empty.`);
    return { reference, digest: contentDigest(text), text };
  } finally {
    await file.close();
  }
}

type BoundBatch = { readonly ok: true; readonly batch: DelegationBatch; readonly decisions?: PreparedDecisionBinding }
  | { readonly ok: false; readonly refusal: PrepareRefusal };

type PlanDecision = NonNullable<DesignRecordSnapshot['decisions']>[number];
type BoundDecisionEntry = PacketDecisionInput;
type BoundRequirementCheck =
  | { readonly kind: 'test'; readonly requirementId: string; readonly path: string }
  | { readonly kind: 'testgen'; readonly requirementId: string; readonly request: ReturnType<typeof unitCheckTestgenRequest> };
type BoundUnitCheck =
  | { readonly kind: 'test'; readonly unitKind: 'decision' | 'requirement'; readonly unitId: string; readonly path: string }
  | { readonly kind: 'testgen'; readonly unitKind: 'decision' | 'requirement'; readonly unitId: string; readonly request: ReturnType<typeof unitCheckTestgenRequest> };

/**
 * The bound text of an approved or answered decision. The plan check refuses a bound text over the limit.
 * This throw guards a snapshot that skipped the plan check.
 */
function decisionText(decision: Pick<BoundDecisionEntry, 'id' | 'question' | 'default' | 'status' | 'answer'>): string {
  if (decision.status === 'answered' && decision.answer === undefined) throw new Error(`Decision '${decision.id}' has no answer.`);
  const text = boundDecisionText(decision);
  if (Buffer.byteLength(text, 'utf8') > MAX_RECORD_BYTES) throw new Error(`Decision '${decision.id}' exceeds ${MAX_RECORD_BYTES} bytes.`);
  return text;
}

/** Merge plan decisions with any overlay decision resolutions reaching one task. */
function effectiveTaskDecisions(
  planDecisions: readonly PlanDecision[],
  source: DesignRecordSnapshot['tasks'][number],
  resolutions: readonly OverlayDecisionResolution[],
): BoundDecisionEntry[] {
  const reachingResolutions = resolutions.filter((res) => {
    if (res.taskId === source.id) return true;
    return res.appliesTo !== undefined && decisionReachesTask({ appliesTo: res.appliesTo }, source);
  });
  const byId = new Map<string, OverlayDecisionResolution>();
  for (const res of reachingResolutions) {
    const existing = byId.get(res.decisionId);
    if (existing !== undefined) {
      throw new Error(
        `Duplicate overlay resolution for decision '${res.decisionId}' on task '${source.id}'.`,
      );
    }
    byId.set(res.decisionId, res);
  }
  const merged: BoundDecisionEntry[] = [];
  const seen = new Set<string>();
  for (const decision of planDecisions) {
    if (!decisionReachesTask(decision, source)) continue;
    seen.add(decision.id);
    const override = byId.get(decision.id);
    if (override === undefined) {
      merged.push(decision);
    } else {
      merged.push({
        id: decision.id,
        question: override.question || decision.question,
        default: override.default ?? decision.default,
        status: 'answered',
        answer: override.answer,
        tier: override.tier ?? decision.tier,
        contrast: override.contrast ?? decision.contrast,
        appliesTo: override.appliesTo ?? decision.appliesTo,
        check: override.check ?? decision.check,
      });
    }
  }
  for (const res of reachingResolutions) {
    if (seen.has(res.decisionId)) continue;
    merged.push({
      id: res.decisionId,
      question: res.question,
      default: res.default ?? res.answer,
      status: 'answered',
      answer: res.answer,
      ...(res.tier === undefined ? {} : { tier: res.tier }),
      ...(res.contrast === undefined ? {} : { contrast: res.contrast }),
      appliesTo: res.appliesTo ?? [source.id],
      ...(res.check === undefined ? {} : { check: res.check }),
    });
  }
  return merged;
}

/** The count of the plan decisions for each status. */
function decisionCounts(decisions: readonly PlanDecision[]): Omit<PreparedDecisionBinding, 'unbound'> {
  const count = (status: PlanDecision['status']) => decisions.filter(decision => decision.status === status).length;
  return { approved: count('approved'), answered: count('answered'), delegated: count('delegated') };
}

/** Each limit of a check domain that the approved table of its decision does not cover, in plan order. */
function uncoveredLimitsOf(decisions: readonly PlanDecision[]): UncoveredCheckLimit[] {
  return decisions.flatMap(decision => decision.check?.kind === 'testgen'
    ? uncoveredCheckLimits(decision.check).map(limit => ({ decisionId: decision.id, ...limit }))
    : []);
}

/** The binding of the plan decisions: the counts, the decisions that did not fit, and the limits that no case covers. */
function decisionBinding(decisions: readonly PlanDecision[], unbound: readonly UnboundDecision[]): PreparedDecisionBinding {
  const uncovered = uncoveredLimitsOf(decisions);
  return { ...decisionCounts(decisions), unbound, ...(uncovered.length === 0 ? {} : { uncovered }) };
}

/**
 * Resolve each reference from approved plan bytes, the effective invariant catalog, and the pinned workflow definition.
 * `unitReference` gives the unit reference of a decision or requirement.
 * Inlines approved and answered decisions directly beneath each requirement with an override header and contrast table.
 * Binds both decision and requirement checks into `boundKnowledge`.
 */
export async function bindTaskKnowledge(
  checkout: string,
  snapshot: DesignRecordSnapshot,
  batch: DelegationBatch,
  catalog: readonly CatalogInvariant[],
  authority?: WorkflowAuthorityV1,
  unitReference?: (unitId: string) => string,
  overlayResolutions: readonly OverlayDecisionResolution[] = [],
): Promise<BoundBatch> {
  const plan = new Map(snapshot.tasks.map(task => [task.id, task]));
  const definitions = new Map(snapshot.definitions.map(definition => [definition.id, definition]));
  const design = Buffer.from(snapshot.rawBytes).toString('utf8');
  const decisions = new Map<string, Awaited<ReturnType<typeof readDecision>>>();
  const tasks: DelegationBatch['tasks'][number][] = [];
  const unbound: UnboundDecision[] = [];
  for (const task of batch.tasks) {
    const context = task.taskContext;
    const source = plan.get(task.taskId);
    if (context === undefined || source === undefined) return { ok: false, refusal: {
      code: 'CAPSULE_UNSOUND', message: `Task '${task.taskId}' has no approved knowledge context.`,
    } };
    try {
      const files = [...context.files, ...context.testFiles];
      const invariantIds = new Set(context.knowledgeSlice.invariantIds);
      const selected = new Set<string>();
      const mustPreserve = [...(authority?.invariants ?? [])];
      for (const { id } of mustPreserve) if (id !== undefined) selected.add(id);
      for (const entry of catalog) {
        if (selected.has(entry.id) || (!invariantIds.has(entry.id) && entry.appliesTo !== undefined
            && !appliesToIntersects(entry.appliesTo, files))) continue;
        mustPreserve.push({ id: entry.id, statement: entry.summary });
        selected.add(entry.id);
      }
      for (const rule of source.policyChecks ?? []) {
        if (!selected.has(rule.id)) mustPreserve.push({ id: rule.id, statement: rule.summary });
        selected.add(rule.id);
      }
      const missing = [...invariantIds].find(id => !selected.has(id));
      if (missing !== undefined) throw new Error(`Invariant '${missing}' is not in the effective catalog.`);

      const effectiveDecisions = effectiveTaskDecisions(snapshot.decisions ?? [], source, overlayResolutions);
      const { rationale } = synthesizeTaskCompiledSpec({
        taskId: source.id,
        implements: source.implements,
        definitions,
        designText: design,
        decisions: effectiveDecisions,
        maxRawBytes: MAX_RECORD_BYTES,
      });

      const records: { reference: string; digest: string; text: string }[] = [];
      for (const id of context.knowledgeSlice.adrRefs) {
        const record = decisions.get(id) ?? await readDecision(checkout, id);
        decisions.set(id, record);
        records.push(record);
      }
      const delegatedChoices = [...(authority?.delegatedDecisions ?? [])];
      const fileChecks: { decisionId: string; path: string }[] = [];
      const checks: { decisionId: string; request: ReturnType<typeof checkTestgenRequest> }[] = [];
      const requirementChecks: BoundRequirementCheck[] = [];
      const unitChecks: BoundUnitCheck[] = [];
      const pushUnitCheck = (entry: BoundUnitCheck): void => {
        if (unitChecks.length >= MAX_UNIT_CHECKS) {
          throw new Error(`Unit '${entry.unitId}' exceeds ${MAX_UNIT_CHECKS} bound unit checks.`);
        }
        unitChecks.push(entry);
      };

      for (const decision of effectiveDecisions) {
        if (decision.status === 'delegated') {
          if (delegatedChoices.length < MAX_DELEGATED_CHOICES) {
            delegatedChoices.push({ id: decision.id, statement: delegatedDecisionStatement(decision) });
          } else unbound.push({ taskId: task.taskId, decisionId: decision.id });
        } else if (decision.status === 'approved' || decision.status === 'answered') {
          const text = decisionText(decision);
          if (records.length < MAX_BOUND_DECISIONS) records.push({ reference: snapshot.reference, digest: contentDigest(text), text });
          else unbound.push({ taskId: task.taskId, decisionId: decision.id });
          if (decision.check?.kind === 'test') {
            if (fileChecks.length >= MAX_BOUND_DECISIONS) throw new Error(`Decision '${decision.id}' exceeds ${MAX_BOUND_DECISIONS} bound file checks.`);
            fileChecks.push({ decisionId: decision.id, path: decision.check.path });
            pushUnitCheck({ kind: 'test', unitKind: 'decision', unitId: decision.id, path: decision.check.path });
          }
          if (decision.check?.kind === 'testgen' && unitReference !== undefined) {
            if (checks.length >= MAX_BOUND_DECISIONS) throw new Error(`Decision '${decision.id}' exceeds ${MAX_BOUND_DECISIONS} bound checks.`);
            const request = checkTestgenRequest(unitReference(decision.id), decision.check);
            checks.push({ decisionId: decision.id, request });
            pushUnitCheck({ kind: 'testgen', unitKind: 'decision', unitId: decision.id, request });
          }
        }
      }

      for (const reqCheck of snapshot.requirementChecks ?? []) {
        if (!requirementReachesTask(reqCheck.id, source)) continue;
        if (requirementChecks.length >= MAX_BOUND_DECISIONS) {
          throw new Error(`Requirement '${reqCheck.id}' exceeds ${MAX_BOUND_DECISIONS} bound requirement checks.`);
        }
        if (reqCheck.check.kind === 'test') {
          requirementChecks.push({ kind: 'test', requirementId: reqCheck.id, path: reqCheck.check.path });
          pushUnitCheck({ kind: 'test', unitKind: 'requirement', unitId: reqCheck.id, path: reqCheck.check.path });
        } else if (reqCheck.check.kind === 'testgen' && unitReference !== undefined) {
          const request = unitCheckTestgenRequest(unitReference(reqCheck.id), reqCheck.check);
          requirementChecks.push({ kind: 'testgen', requirementId: reqCheck.id, request });
          pushUnitCheck({ kind: 'testgen', unitKind: 'requirement', unitId: reqCheck.id, request });
        }
      }

      tasks.push({ ...task, taskContext: { ...context, boundKnowledge: {
        mustPreserve, rationale, decisions: records, assumptions: [...(authority?.assumptions ?? [])],
        delegatedChoices, escalationTriggers: [...(authority?.escalationBoundaries ?? [])],
        ...(fileChecks.length === 0 ? {} : { fileChecks }),
        ...(checks.length === 0 ? {} : { checks }),
        ...(requirementChecks.length === 0 ? {} : { requirementChecks }),
        ...(unitChecks.length === 0 ? {} : { unitChecks }),
      } } });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, refusal: { code: 'SCOPE_UNRESOLVED', message: `Cannot bind knowledge for task '${task.taskId}'. ${message}` } };
    }
  }
  return { ok: true, batch: { ...batch, tasks },
    ...(snapshot.decisions === undefined ? {} : { decisions: decisionBinding(snapshot.decisions, unbound) }) };
}
