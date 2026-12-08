/**
 * The `parentTask` field takes an exact unit reference with at most nine version digits, as the reference parser reads.
 * A value that the parser cannot read gives the finding `UNKNOWN_PARENT_TASK`, and no value is skipped.
 * A parent in an incomplete store, or a parent that the same plan supersedes, is refused.
 * @oracle-sources: ../../../../../src/projections/views/design-units/parent-task.ts, literal references and their expected findings
 */

import { describe, expect, it } from 'vitest';
import { parentTaskFindings } from '../../../../../src/projections/views/design-units/parent-task.js';
import { EMPTY_DESIGN_UNIT_ROWS } from '../../../../../src/storage/sqlite/design-unit-rows.js';
import { DesignTaskSchema, type DesignRecordSnapshot } from '../../../../../src/workflow/design-record/schema.js';
import { task } from '../../../../helpers/capsule/prepared-authority.js';

const SPAN = { start: 0, end: 1, startLine: 1, endLine: 1 };

/** The stored row of the live parent task `earlier#root@1`. */
const PARENT_ROW = { reference: 'earlier#root@1', kind: 'task', unitId: 'root', designVersion: 1, title: 'Root', digest: 'd', unit: '{}' };

/** A plan snapshot with one task that names `parentTask`. The schema is not applied, so a value that it refuses can reach the check. */
function snapshotWith(parentTask: string): DesignRecordSnapshot {
  return {
    reference: 'plan.md', digest: 'd', rawBytes: [], version: 1, requirements: ['DR-1'], definitions: [], planSpan: SPAN,
    tasks: [{ ...task('root', { implements: ['DR-1'] }), parentTask, span: SPAN }],
  };
}

describe('parentTask reference', () => {
  /** Nine version digits parse, and ten are refused by the schema. */
  it('ParentTaskSchema_NineDigitsPass_TenDigitsFail', () => {
    expect(DesignTaskSchema.safeParse({ ...task('root', { implements: ['DR-1'] }), parentTask: 'earlier#root@999999999' }).success).toBe(true);
    expect(DesignTaskSchema.safeParse({ ...task('root', { implements: ['DR-1'] }), parentTask: 'earlier#root@1000000000' }).success).toBe(false);
  });

  /** A value that the parser cannot read gives `UNKNOWN_PARENT_TASK`. */
  it('ParentTaskFindings_UnparsableReference_IsUnknownParent', () => {
    const findings = parentTaskFindings(snapshotWith('earlier#root@1000000000'), 'later', () => EMPTY_DESIGN_UNIT_ROWS);
    expect(findings.map(finding => [finding.code, finding.taskIds])).toEqual([['UNKNOWN_PARENT_TASK', ['root']]]);
  });

  /** A missing parent of a stream whose store is not complete gives `PARENT_TASK_STORE_INCOMPLETE` with the reason. A complete store gives `UNKNOWN_PARENT_TASK`. */
  it('ParentTaskFindings_IncompleteParentStore_SaysTheStoreIsIncomplete', () => {
    const incomplete = parentTaskFindings(snapshotWith('earlier#root@1'), 'later', () => EMPTY_DESIGN_UNIT_ROWS, undefined,
      () => ({ sequence: 3, complete: false, reason: 'bundle missing', capsuleVersion: 2 }));
    expect(incomplete.map(finding => finding.code)).toEqual(['PARENT_TASK_STORE_INCOMPLETE']);
    expect(incomplete[0]?.message).toContain('capsule v2 cannot be read (bundle missing)');
    const complete = parentTaskFindings(snapshotWith('earlier#root@1'), 'later', () => EMPTY_DESIGN_UNIT_ROWS, undefined,
      () => ({ sequence: 3, complete: true }));
    expect(complete.map(finding => finding.code)).toEqual(['UNKNOWN_PARENT_TASK']);
  });

  /** A parent row in a store that is not complete is refused too, because its terminal state can be in the unread capsule. */
  it('ParentTaskFindings_KnownParentInIncompleteStore_IsRefused', () => {
    const rows = { ...EMPTY_DESIGN_UNIT_ROWS, units: [PARENT_ROW] };
    const findings = parentTaskFindings(snapshotWith('earlier#root@1'), 'later', () => rows, undefined,
      () => ({ sequence: 3, complete: false, reason: 'bundle missing', capsuleVersion: 2 }));
    expect(findings.map(finding => finding.code)).toEqual(['PARENT_TASK_STORE_INCOMPLETE']);
    expect(parentTaskFindings(snapshotWith('earlier#root@1'), 'later', () => rows, undefined, () => ({ sequence: 3, complete: true }))).toEqual([]);
  });

  /** A parent that a supersedes value of the same plan names is refused, with or without a version on the supersedes value. */
  it('ParentTaskFindings_PlanAlsoSupersedesTheParent_IsRefused', () => {
    const rows = { ...EMPTY_DESIGN_UNIT_ROWS, units: [PARENT_ROW] };
    for (const supersedes of ['earlier#root', 'earlier#root@1']) {
      const snapshot = snapshotWith('earlier#root@1');
      const withSupersedes = { ...snapshot, tasks: snapshot.tasks.map(entry => ({ ...entry, supersedes: [supersedes] })) };
      expect(parentTaskFindings(withSupersedes, 'later', () => rows).map(finding => finding.code)).toEqual(['PARENT_TASK_SUPERSEDED_BY_PLAN']);
    }
  });

  /** A supersedes value with no version that resolves to a newer version leaves an older live parent valid. */
  it('ParentTaskFindings_SupersedesResolvesToANewerVersion_KeepsTheParent', () => {
    const rows = { ...EMPTY_DESIGN_UNIT_ROWS, units: [PARENT_ROW, { ...PARENT_ROW, reference: 'earlier#root@2', designVersion: 2 }] };
    const snapshot = snapshotWith('earlier#root@1');
    const withSupersedes = { ...snapshot, tasks: snapshot.tasks.map(entry => ({ ...entry, supersedes: ['earlier#root'] })) };
    expect(parentTaskFindings(withSupersedes, 'later', () => rows)).toEqual([]);
    const exact = { ...snapshot, tasks: snapshot.tasks.map(entry => ({ ...entry, supersedes: ['earlier#root@1'] })) };
    expect(parentTaskFindings(exact, 'later', () => rows).map(finding => finding.code)).toEqual(['PARENT_TASK_SUPERSEDED_BY_PLAN']);
  });
});
