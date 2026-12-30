/**
 * The pre-approval check of a plan against its stored workflow.
 * The check reads the approved units, the supersedes values and the pinned capsule.
 * It reports a changed unit, a refused supersedes value and a check that a revision drops.
 * A supersedes value can name an earlier workflow. The check backfills those unit rows.
 * The check appends no ledger event.
 */

import type { CapsuleStage, RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import type { EventStore } from '../../events/store.js';
import {
  backfillDesignUnitsOf,
  type DesignUnitRowsOf,
} from '../../projections/views/design-units/store.js';
import { designUnitsOfText } from '../../projections/views/design-units/units.js';
import type { DesignUnitFoldPosition, DesignUnitRowSet, DesignUnitStateOfStream } from '../../storage/sqlite/design-unit-rows.js';
import { diffCapsules, type CapsuleDiffFlag } from '../../workflow/capsule/capsule-diff.js';
import { readDesignRecord } from '../../workflow/design-record/read.js';
import type { DesignRecordSnapshot } from '../../workflow/design-record/schema.js';
import { planSupersedesUnits, supersededFeatures, supersedesFindings } from '../../projections/views/design-units/supersedes.js';
import { designVersionOf } from '../prepare/design-version.js';
import { capsuleOfRecord, latestPreparedRecordOf } from '../prepare/prepared-record.js';
import { appliesToIntersects } from '../../workflow/policy/project-catalog.js';
import type { ValidatePlanIssue } from './schemas.js';

/** The stored facts that the pre-approval check reads. */
export interface StoredWorkflow {
  readonly events: readonly { readonly type: string; readonly sequence: number; readonly data?: unknown }[];
  readonly units: DesignUnitRowSet;
  readonly unitsOf: DesignUnitRowsOf;
  readonly foldOf: (feature: string) => DesignUnitFoldPosition | undefined;
  readonly statesOf: (reference: string) => readonly DesignUnitStateOfStream[];
  readonly capsule?: RemitCapsuleV1;
}

/** One error the operator can repair before approval. */
function issue(code: string, message: string, fix: string, extra: Pick<ValidatePlanIssue, 'unitId' | 'path' | 'span'> = {}): ValidatePlanIssue {
  return { code, severity: 'error', message, fix, ...extra };
}

/** The route that records a revision of the same workflow. */
const REVISION_FIX =
  'Settle a batch with an invalidated-assumption deviation for the affected task. Accept the decision with settle --decisions. Then run prepare.';

/**
 * The findings of one plan against one stored workflow.
 * A workflow with no pinned capsule still reports units and supersedes values.
 */
export function reviewStoredWorkflow(
  workflow: StoredWorkflow, featureId: string, reference: string, text: string,
): ValidatePlanIssue[] {
  const read = readDesignRecord(Buffer.from(text, 'utf8'), reference);
  if (read.kind !== 'typed') return [];
  const snapshot = read.snapshot;
  const version = designVersionOf(workflow.events);
  const candidate = designUnitsOfText(featureId, version, reference, text);
  const findings: ValidatePlanIssue[] = [];
  if (candidate !== undefined) {
    const stored = new Map(workflow.units.units.map((unit) => [unit.reference, unit.digest]));
    for (const unit of candidate.units) {
      const digest = stored.get(unit.reference);
      if (digest !== undefined && digest !== unit.digest) {
        findings.push(issue(
          'APPROVED_TEXT_CHANGED',
          `The approved text of ${unit.reference} changed. Record a design revision before preparing the change.`,
          REVISION_FIX,
          { unitId: unit.id },
        ));
      }
    }
  }
  if (planSupersedesUnits(snapshot)) {
    for (const finding of supersedesFindings(snapshot, featureId, workflow.unitsOf, {
      foldOf: workflow.foldOf,
      statesOf: workflow.statesOf,
    })) {
      const unitId = finding.decisionIds?.[0] ?? finding.requirementIds[0] ?? finding.taskIds[0];
      findings.push(issue(finding.code, finding.message, supersedesFix(finding.code), {
        ...(unitId === undefined ? {} : { unitId }),
        span: finding.span,
      }));
    }
  }
  if (workflow.capsule !== undefined) findings.push(...revisionDropIssues(workflow.capsule, snapshot, workflow.events));
  return findings;
}

/** The repair for one refused supersedes value. */
function supersedesFix(code: string): string {
  if (code === 'SUPERSEDES_OWN_WORKFLOW') return `Remove the supersedes value. ${REVISION_FIX}`;
  if (code === 'SUPERSEDES_NOT_LIVE') return 'Name a live unit. A revised or superseded unit takes no other state.';
  if (code === 'SUPERSEDES_STORE_INCOMPLETE') return 'Restore the custody of the named capsule, or remove the supersedes value.';
  return 'Name a unit that the store holds, or remove the supersedes value.';
}

/** The task id of a completion row or a failure row, or undefined. */
function taskIdOf(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('taskId' in data)) return undefined;
  const taskId = data.taskId;
  return typeof taskId === 'string' && taskId.length > 0 ? taskId : undefined;
}

/** The tasks that the rows show complete. The last completion or failure row of a task wins. */
function completedTasks(events: StoredWorkflow['events']): ReadonlySet<string> {
  const status = new Map<string, string>();
  for (const event of events) {
    const taskId = taskIdOf(event.data);
    if (taskId === undefined) continue;
    if (event.type === 'task.completed') status.set(taskId, 'complete');
    if (event.type === 'task.failed') status.set(taskId, 'failed');
  }
  return new Set([...status].filter(([, value]) => value === 'complete').map(([id]) => id));
}

/**
 * The next capsule a revision of this plan compiles, for the drop check only.
 * A removed task leaves. When no remaining task file matches a path rule, that rule leaves.
 */
function projectRevisedCapsule(before: RemitCapsuleV1, snapshot: DesignRecordSnapshot): RemitCapsuleV1 {
  const planned = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const tasks = before.graph.tasks.flatMap((task) => {
    const next = planned.get(task.taskId);
    if (next === undefined) return [];
    const context = task.taskContext;
    if (context === undefined) return [{ ...task, title: next.title }];
    return [{
      ...task,
      title: next.title,
      taskContext: {
        ...context,
        title: next.title,
        instructions: next.instructions,
        files: [...next.files],
        testFiles: [...next.testFiles],
        acceptance: [...next.acceptance],
        riskTier: next.riskTier,
        boundaryTouching: next.boundaryTouching,
        blockedBy: [...next.blockedBy],
      },
    }];
  });
  const remaining = new Set(tasks.map((task) => task.taskId));
  const files = snapshot.tasks.flatMap((task) => [...task.files, ...task.testFiles]);
  const policy = before.settlementContract.invariantPolicy;
  const pinned = [...(policy?.rules ?? []), ...(policy?.unplannedRules ?? [])]
    .filter((rule) => rule.taskId === undefined || remaining.has(rule.taskId));
  const inPlan = (rule: (typeof pinned)[number]): boolean =>
    rule.taskId !== undefined || rule.paths.length === 0 || appliesToIntersects(rule.paths, files);
  const rules = pinned.filter(inPlan);
  const unplannedRules = policy?.scoped === true ? [] : pinned.filter((rule) => !inPlan(rule));
  const ruleIds = new Set(rules.map((rule) => rule.id));
  const stages = before.graph.stages?.map((stage) => reviseCriticStage(stage, ruleIds));
  const verification = before.settlementContract.taskVerification;
  return {
    ...before,
    graph: { ...before.graph, tasks, ...(stages === undefined ? {} : { stages }) },
    settlementContract: {
      ...before.settlementContract,
      requiredResults: before.settlementContract.requiredResults.filter((id) => remaining.has(id)),
      ...(verification === undefined ? {} : { taskVerification: revisedVerification(verification, planned, remaining) }),
      ...(policy === undefined ? {} : { invariantPolicy: { ...policy, rules, unplannedRules } }),
    },
  };
}

/** The critic review ids that the remaining rules still name. */
function reviseCriticStage(stage: CapsuleStage, ruleIds: ReadonlySet<string>): CapsuleStage {
  if (stage.kind !== 'critic') return stage;
  const invariantIds = stage.reviewContext.invariantIds.filter((id) => ruleIds.has(id));
  const audit = stage.reviewContext.auditInvariantIds?.filter((id) => ruleIds.has(id));
  return {
    ...stage,
    reviewContext: {
      ...stage.reviewContext,
      invariantIds,
      ...(audit === undefined ? {} : { auditInvariantIds: audit }),
    },
  };
}

/** The verification terms of the remaining tasks, with the risk the plan now states. */
function revisedVerification(
  record: NonNullable<RemitCapsuleV1['settlementContract']['taskVerification']>,
  planned: ReadonlyMap<string, DesignRecordSnapshot['tasks'][number]>,
  remaining: ReadonlySet<string>,
): NonNullable<RemitCapsuleV1['settlementContract']['taskVerification']> {
  const next: NonNullable<RemitCapsuleV1['settlementContract']['taskVerification']> = {};
  for (const [id, terms] of Object.entries(record)) {
    if (!remaining.has(id)) continue;
    const plan = planned.get(id);
    next[id] = plan === undefined ? terms : { ...terms, riskTier: plan.riskTier, boundaryTouching: plan.boundaryTouching };
  }
  return next;
}

/** The checks a revision of this plan still drops after the removed task takes its own checks. */
function revisionDropIssues(
  before: RemitCapsuleV1, snapshot: DesignRecordSnapshot, events: StoredWorkflow['events'],
): ValidatePlanIssue[] {
  const after = projectRevisedCapsule(before, snapshot);
  const covered = new Set([...before.graph.tasks.map((task) => task.taskId), ...snapshot.tasks.map((task) => task.id)]);
  const diff = diffCapsules(before, after, { coveredTasks: covered, deviationsByTask: new Map(), completedTasks: completedTasks(events) });
  return diff.flags.filter((flag) => flag.code === 'CHECK_DROPPED' || flag.code === 'POLICY_WEAKENED').map((flag) => dropIssue(flag));
}

/** One dropped check or weakened policy, with the repair. */
function dropIssue(flag: CapsuleDiffFlag): ValidatePlanIssue {
  return issue(flag.code, flag.message, 'Keep the check, or remove it only with the task that alone brought it into scope.', {
    ...(flag.taskId === undefined ? {} : { unitId: flag.taskId }),
    path: flag.path,
  });
}

/**
 * The pre-approval findings for a feature that the store holds.
 * An empty stream is a new workflow. Its plan still gets the supersedes checks that prepare runs.
 */
export async function storedPlanIssues(
  eventStore: EventStore, featureId: string, reference: string, text: string,
): Promise<ValidatePlanIssue[]> {
  const events = await eventStore.query(featureId);
  const read = readDesignRecord(Buffer.from(text, 'utf8'), reference);
  if (read.kind === 'typed' && planSupersedesUnits(read.snapshot)) {
    await backfillDesignUnitsOf(eventStore, supersededFeatures(read.snapshot, featureId), eventStore.bundleStore);
  }
  const latest = latestPreparedRecordOf(events);
  let capsule: RemitCapsuleV1 | undefined;
  if (latest !== undefined) {
    try {
      const decoded = await capsuleOfRecord(latest.record, eventStore.bundleStore);
      if (decoded === undefined) {
        return [issue('CUSTODY_CORRUPT', 'The pinned capsule names no custody bundle.', 'Restore the capsule bundle, then run validate-plan again.')];
      }
      capsule = decoded.capsule;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return [issue('CUSTODY_CORRUPT', `The pinned capsule cannot be read. ${message}`, 'Restore the capsule bundle, then run validate-plan again.')];
    }
  }
  return reviewStoredWorkflow({
    events,
    units: eventStore.readDesignUnits(featureId),
    unitsOf: (feature) => eventStore.readDesignUnits(feature),
    foldOf: (feature) => eventStore.readDesignUnitFoldPosition(feature),
    statesOf: (unitReference) => eventStore.readDesignUnitStatesOf(unitReference),
    ...(capsule === undefined ? {} : { capsule }),
  }, featureId, reference, text);
}
