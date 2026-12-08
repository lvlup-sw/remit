/**
 * The response economy of `fleet`. An over-budget page keeps the first rows that fit and the facts of the next page.
 * The summary gives `nextOffset`, `until` and `inventory` from the rows that it delivers, so a reader continues the same snapshot.
 */
import { estimateOutputTokens, SUMMARY_FIRST_PAGE_ITEMS } from '../../dispatch/core/economy.js';
import { FleetDataSchema } from './handler.js';

/** The response budget of `fleet` in estimated output tokens. It is the registry default. */
export const FLEET_ECONOMY_BUDGET_TOKENS = 2000;

/**
 * Reduces an over-budget `fleet` page to the first rows that fit the budget, with at least one row.
 * The inbox and the conflicts keep the first items that fit. `counts` gives the total of each list, and `omitted` gives the count that the summary left out.
 * The cursor stays at the `since` of the call while rows are left, so no workflow is skipped.
 * A payload that is not a `fleet` page throws, and the seam then keeps the whole payload.
 */
export function summarizeFleet(data: unknown): Record<string, unknown> {
  const parsed = FleetDataSchema.parse(data);
  const page = parsed.page ?? { offset: 0, since: null, asOf: null };
  const inbox = parsed.inbox ?? [];
  const conflicts = parsed.conflicts ?? [];
  const build = (rowCount: number, listCount: number): Record<string, unknown> => {
    const shown = parsed.rows.slice(0, rowCount);
    const delivered = page.offset + shown.length;
    const more = delivered < parsed.total;
    const until = parsed.until ?? page.asOf ?? undefined;
    const next = `--offset ${delivered}${until === undefined ? '' : ` --until ${until}`}${page.inventory === undefined ? '' : ` --inventory ${page.inventory}`}`;
    const keptInbox = inbox.slice(0, listCount);
    const keptConflicts = conflicts.slice(0, listCount);
    const omittedLists = inbox.length - keptInbox.length + conflicts.length - keptConflicts.length;
    return {
      summary: `The page was over its token budget, so it shows ${shown.length} of the ${parsed.rows.length} rows that it read. `
        + (more ? `Read the next page with ${next}, the same --since and a smaller --limit.` : 'No row is left.')
        + (omittedLists > 0 ? ` It also leaves out ${omittedLists} inbox or conflict items. Answer the items shown first. A decided item leaves the inbox, so the next read shows the rest.` : ''),
      counts: {
        ...parsed.counts, total: parsed.total, shown: shown.length,
        ...(parsed.inbox === undefined ? {} : { inbox: inbox.length }),
        ...(parsed.conflicts === undefined ? {} : { conflicts: conflicts.length }),
      },
      firstPage: shown,
      source: parsed.source,
      cursor: more ? page.since : parsed.cursor,
      truncated: more,
      ...(more ? { nextOffset: delivered, ...(until === undefined ? {} : { until }), ...(page.inventory === undefined ? {} : { inventory: page.inventory }) } : {}),
      skipped: parsed.skipped.slice(0, SUMMARY_FIRST_PAGE_ITEMS),
      ...(parsed.inbox === undefined ? {} : { inbox: keptInbox }),
      ...(parsed.conflicts === undefined ? {} : { conflicts: keptConflicts }),
      ...(omittedLists > 0 ? { omitted: { inbox: inbox.length - keptInbox.length, conflicts: conflicts.length - keptConflicts.length } } : {}),
    };
  };
  let rowCount = Math.min(SUMMARY_FIRST_PAGE_ITEMS, parsed.rows.length);
  let listCount = SUMMARY_FIRST_PAGE_ITEMS;
  let summary = build(rowCount, listCount);
  while (estimateOutputTokens(summary) > FLEET_ECONOMY_BUDGET_TOKENS && (rowCount > 1 || listCount > 0)) {
    if (listCount > 0) listCount -= 1;
    else rowCount -= 1;
    summary = build(rowCount, listCount);
  }
  return summary;
}
