/**
 * The check of each `parentTask` value of a plan against the design unit store.
 * A value names one exact task of another workflow. The child workflow implements that task.
 * A value of the same workflow is a finding. A value that names no unit, no task, or a terminal task is also a finding.
 *
 * A parent in a stream whose store is not complete gets its own finding with the reason, because a terminal state can be missing.
 * A parent that a `supersedes` value of the same plan names is a finding, because the commit then ends the parent.
 * A terminal state that this workflow recorded counts too.
 * The check does not change the state of the parent. The contract lifecycle owns each state.
 */
import type { DesignRecordSnapshot } from '../../../workflow/design-record/schema.js';
import type { PlanFinding } from '../../../workflow/design-record/validate.js';
import type { DesignUnitFoldPosition } from '../../../storage/sqlite/design-unit-rows.js';
import { parseUnitReference, terminalStateOf, type DesignUnitRowsOf, type DesignUnitStatesOf } from './store.js';
import { incompleteText, supersededReferences } from './supersedes.js';

/** Each task of the plan that names a parent task, with that value. */
function parentEntries(snapshot: DesignRecordSnapshot): { readonly task: DesignRecordSnapshot['tasks'][number]; readonly parent: string }[] {
  return snapshot.tasks.flatMap(task => task.parentTask === undefined ? [] : [{ task, parent: task.parentTask }]);
}

/** True when a task of the plan names a parent task. A plan with none needs no read of the store. */
export function planNamesParentTasks(snapshot: DesignRecordSnapshot): boolean {
  return parentEntries(snapshot).length > 0;
}

/** Each other workflow that a `parentTask` value of the plan of `streamId` names. */
export function parentFeatures(snapshot: DesignRecordSnapshot, streamId: string): string[] {
  const features = parentEntries(snapshot).map(entry => parseUnitReference(entry.parent)?.feature)
    .filter((feature): feature is string => feature !== undefined && feature !== streamId);
  return [...new Set(features)];
}

/**
 * The findings of each `parentTask` value of the plan of `streamId` that names no live task of another workflow.
 * `foldOf` gives the fold position of a stream, so a finding can say that the store of the parent stream is not complete.
 */
export function parentTaskFindings(
  snapshot: DesignRecordSnapshot, streamId: string, rowsOf: DesignUnitRowsOf, statesOf?: DesignUnitStatesOf,
  foldOf?: (feature: string) => DesignUnitFoldPosition | undefined,
): PlanFinding[] {
  const findings: PlanFinding[] = [];
  const superseded = new Set(supersededReferences(snapshot).map(reference => parseUnitReference(reference))
    .flatMap(parts => parts === undefined ? [] : [`${parts.feature}#${parts.id}`]));
  for (const { task, parent } of parentEntries(snapshot)) {
    const named = { taskIds: [task.id], requirementIds: [] };
    const feature = parseUnitReference(parent)?.feature;
    if (feature === undefined) {
      findings.push({ code: 'UNKNOWN_PARENT_TASK', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, which is not a unit reference that Remit can read.` });
      continue;
    }
    if (feature === streamId) {
      findings.push({ code: 'PARENT_TASK_OWN_WORKFLOW', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, a unit of the same workflow. Use blockedBy for an order inside one workflow.` });
      continue;
    }
    const parts = parseUnitReference(parent);
    if (parts !== undefined && superseded.has(`${parts.feature}#${parts.id}`)) {
      findings.push({ code: 'PARENT_TASK_SUPERSEDED_BY_PLAN', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, but a supersedes value of this plan names the same task. A parent stays live. Remove one of the two values.` });
      continue;
    }
    const unit = rowsOf(feature).units.find(entry => entry.reference === parent);
    const position = foldOf?.(feature);
    if (position !== undefined && !position.complete) {
      findings.push({ code: 'PARENT_TASK_STORE_INCOMPLETE', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, but the unit store of '${feature}' is not complete: ${incompleteText(position)}. `
          + 'The task or its terminal state can be in that capsule. Restore the custody of its bundle, or remove the value.' });
      continue;
    }
    if (unit === undefined) {
      findings.push({ code: 'UNKNOWN_PARENT_TASK', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, which names no unit of the store. Name an exact task with its design version.` });
      continue;
    }
    if (unit.kind !== 'task') {
      findings.push({ code: 'PARENT_TASK_NOT_A_TASK', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, but that unit is a ${unit.kind}. A parent is a task.` });
      continue;
    }
    const terminal = statesOf === undefined ? undefined : terminalStateOf(statesOf, parent);
    if (terminal !== undefined) {
      findings.push({ code: 'PARENT_TASK_NOT_LIVE', ...named, span: task.span,
        message: `Task ${task.id} names ${parent} as its parent, but that task is ${terminal.state}. Name a live task.` });
    }
  }
  return findings;
}
