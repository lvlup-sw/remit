/**
 * An over-budget `fleet` page keeps its first rows and the facts of the next page, through the dispatch economy seam.
 * A reader that follows `nextOffset` and `until` reads each workflow once, and the cursor moves only after the last page.
 * @oracle-sources: ../../../../src/verbs/fleet/economy.ts, sixty literal workflows and their expected pages
 */

import { describe, expect, it } from 'vitest';
import { estimateOutputTokens } from '../../../../src/dispatch/core/economy.js';
import { enforceResponseEconomy } from '../../../../src/dispatch/core/response-economy.js';
import { FLEET_ECONOMY_BUDGET_TOKENS } from '../../../../src/verbs/fleet/economy.js';
import { CappedDataSchema } from '../../../../src/output-schema-declaration.js';
import { FleetDataSchema, handleFleet, type FleetEventRow } from '../../../../src/verbs/fleet/handler.js';

/** The rows of one prepared workflow that waits for its first settlement. */
function preparedRows(featureId: string, minute: number): FleetEventRow[] {
  const timestamp = `2026-12-08T10:${String(minute).padStart(2, '0')}:00.000Z`;
  return [{ type: 'workflow.prepared', timestamp, data: { workflowId: featureId, workflowType: 'feature', capsuleVersion: 1, taskCount: 3 } }];
}

/** A store reader over sixty prepared workflows. */
function storeOfSixty() {
  const streams = new Map(Array.from({ length: 60 }, (_, index) => [`workflow-${String(index).padStart(2, '0')}`, preparedRows(`w${index}`, index % 60)]));
  return {
    eventStore: {
      listStreams: () => [...streams.keys()],
      query: (streamId: string) => Promise.resolve((streams.get(streamId) ?? []).map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
      readDesignUnits: () => ({ links: [] }),
    },
  };
}

describe('fleet economy', () => {
  /** The capped first page names the next page, and the pages together hold each workflow once. */
  it('CappedFleetPage_KeepsTheContinuation_AndDrainsEveryWorkflow', async () => {
    const ctx = storeOfSixty();
    const seen: string[] = [];
    let args: Record<string, unknown> = {};
    let cursor: unknown;
    for (let pages = 0; pages < 20; pages += 1) {
      const dispatched = enforceResponseEconomy(await handleFleet(args, ctx), 'fleet', 'fleet');
      const capped = CappedDataSchema.safeParse(dispatched.data);
      if (pages === 0) expect(capped.success).toBe(true);
      const data = capped.success ? capped.data : FleetDataSchema.parse(dispatched.data);
      const rows: unknown[] = capped.success ? capped.data.firstPage : FleetDataSchema.parse(dispatched.data).rows;
      seen.push(...rows.map((row) => String(Reflect.get(Object(row), 'featureId'))));
      cursor = Reflect.get(data, 'cursor');
      if (Reflect.get(data, 'truncated') !== true) break;
      expect(cursor).toBeNull();
      args = { offset: Reflect.get(data, 'nextOffset'), until: Reflect.get(data, 'until'), limit: 50 };
    }
    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
    expect(cursor).toBe('2026-12-08T10:59:00.000Z');
  });

  /** A page with a large inbox stays within the budget, and the summary names how many items it left out. */
  it('CappedFleetPage_LargeInbox_StaysInTheBudgetAndCountsTheOmittedItems', async () => {
    const streams = new Map(Array.from({ length: 30 }, (_, index) => [`w${index}`, [
      ...preparedRows(`w${index}`, index),
      { type: 'deviation.proposed', timestamp: '2026-12-08T11:00:00.000Z',
        data: { batchId: 'b1', deviationId: `d${index}`, deviationKind: 'missing-context', statement: `Question ${index}: ${'detail '.repeat(40)}`, affectedTasks: ['T-1'] } },
    ]]));
    const ctx = {
      eventStore: {
        listStreams: () => [...streams.keys()],
        query: (streamId: string) => Promise.resolve((streams.get(streamId) ?? []).map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
        readDesignUnits: () => ({ links: [] }),
      },
    };
    const dispatched = enforceResponseEconomy(await handleFleet({ inbox: true }, ctx), 'fleet', 'fleet');
    const data = CappedDataSchema.parse(dispatched.data);
    expect(estimateOutputTokens(data)).toBeLessThanOrEqual(FLEET_ECONOMY_BUDGET_TOKENS);
    expect(data.counts.inbox).toBe(30);
    const omitted = Reflect.get(data, 'omitted');
    expect(Reflect.get(Object(omitted), 'inbox')).toBeGreaterThan(0);
    expect(Reflect.get(data, 'nextOffset')).toBe(data.firstPage.length);
  });

  /** One row with many open decisions is cut to its first decisions, so the page stays within the budget. */
  it('CappedFleetPage_OneOversizedRow_StaysInTheBudget', async () => {
    const rows: FleetEventRow[] = [...preparedRows('big', 1), ...Array.from({ length: 40 }, (_, index): FleetEventRow => ({
      type: 'deviation.proposed', timestamp: '2026-12-08T11:00:00.000Z',
      data: { batchId: 'b1', deviationId: `d${index}`, deviationKind: 'missing-context', statement: `Question ${index}: ${'detail '.repeat(20)}`, affectedTasks: ['T-1'] },
    }))];
    const ctx = {
      eventStore: {
        listStreams: () => ['big'],
        query: () => Promise.resolve(rows.map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
        readDesignUnits: () => ({ links: [] }),
      },
    };
    const data = CappedDataSchema.parse(enforceResponseEconomy(await handleFleet({}, ctx), 'fleet', 'fleet').data);
    expect(estimateOutputTokens(data)).toBeLessThanOrEqual(FLEET_ECONOMY_BUDGET_TOKENS);
    expect(data.firstPage).toHaveLength(1);
    expect(Reflect.get(Object(Reflect.get(data, 'omitted')), 'rowItems')).toBeGreaterThan(0);
  });

  /** Rows go before the last conflict item, so a capped page still shows a conflict to act on. */
  it('CappedFleetPage_ManyRowsAndConflicts_KeepsAConflict', async () => {
    const streams = new Map(Array.from({ length: 30 }, (_, index) => [`w${index}`, [
      ...preparedRows(`w${index}`, index),
      { type: 'deviation.proposed', timestamp: '2026-12-08T11:00:00.000Z',
        data: { batchId: 'b1', deviationId: `d${index}`, deviationKind: 'scope', statement: `Scope ${index}: ${'detail '.repeat(120)}`, affectedTasks: ['T-1'] } },
    ]]));
    const ctx = {
      eventStore: {
        listStreams: () => [...streams.keys()],
        query: (streamId: string) => Promise.resolve((streams.get(streamId) ?? []).map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
        readDesignUnits: (streamId: string) => ({ links: [{ kind: 'touches', from: `${streamId}#T-1@1`, to: `src/file-${Math.floor(Number(streamId.slice(1)) / 2)}.ts` }] }),
      },
    };
    const data = CappedDataSchema.parse(enforceResponseEconomy(await handleFleet({ conflicts: true }, ctx), 'fleet', 'fleet').data);
    expect(estimateOutputTokens(data)).toBeLessThanOrEqual(FLEET_ECONOMY_BUDGET_TOKENS);
    expect(Reflect.get(data, 'conflicts')).not.toHaveLength(0);
    expect(Reflect.get(Object(Reflect.get(data, 'omitted')), 'conflicts')).toBeGreaterThan(0);
  });

  /** A parent with many child workflows is cut to its first children, so the page stays within the budget. */
  it('CappedFleetPage_ParentWithManyChildren_StaysInTheBudget', async () => {
    const children = Array.from({ length: 600 }, (_, index) => `child-workflow-${String(index).padStart(5, '0')}`);
    const streams = new Map([['parent', [{ type: 'workflow.prepared', timestamp: '2026-12-08T11:00:00.000Z', data: { workflowId: 'parent', workflowType: 'feature', capsuleVersion: 1, taskCount: 3 } }]], ...children.map((id, index): [string, FleetEventRow[]] => [id, preparedRows(id, index % 60)])]);
    const ctx = {
      eventStore: {
        listStreams: () => [...streams.keys()],
        query: (streamId: string) => Promise.resolve((streams.get(streamId) ?? []).map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
        readDesignUnits: (streamId: string) => ({ links: streamId === 'parent' ? [] : [{ kind: 'implements', from: `${streamId}#T-1@1`, to: 'parent#T-1@1' }] }),
      },
    };
    const data = CappedDataSchema.parse(enforceResponseEconomy(await handleFleet({}, ctx), 'fleet', 'fleet').data);
    expect(estimateOutputTokens(data)).toBeLessThanOrEqual(FLEET_ECONOMY_BUDGET_TOKENS);
    expect(Reflect.get(Object(data.firstPage[0]), 'featureId')).toBe('parent');
    expect(Reflect.get(Object(Reflect.get(data, 'omitted')), 'rowItems')).toBeGreaterThan(0);
  });
});
