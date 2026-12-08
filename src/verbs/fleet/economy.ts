/**
 * The response economy of `fleet`. An over-budget page keeps its first rows and the facts of the next page.
 * The summary gives `nextOffset`, `until` and `inventory` from the rows that it delivers, so a reader continues the same snapshot.
 */
import { SUMMARY_FIRST_PAGE_ITEMS } from '../../dispatch/core/economy.js';
import { FleetDataSchema } from './handler.js';

/**
 * Reduces an over-budget `fleet` page to its first rows. The inbox and the conflicts keep their first items, with their totals in `counts`.
 * The cursor stays at the `since` of the call while rows are left, so no workflow is skipped.
 * A payload that is not a `fleet` page throws, and the seam then keeps the whole payload.
 */
export function summarizeFleet(data: unknown): Record<string, unknown> {
  const parsed = FleetDataSchema.parse(data);
  const page = parsed.page ?? { offset: 0, since: null, asOf: null };
  const shown = parsed.rows.slice(0, SUMMARY_FIRST_PAGE_ITEMS);
  const delivered = page.offset + shown.length;
  const more = delivered < parsed.total;
  const until = parsed.until ?? page.asOf ?? undefined;
  const next = `--offset ${delivered}${until === undefined ? '' : ` --until ${until}`}${page.inventory === undefined ? '' : ` --inventory ${page.inventory}`}`;
  return {
    summary: `The page was over its token budget, so it shows ${shown.length} of the ${parsed.rows.length} rows that it read. `
      + (more ? `Read the next page with ${next} and the same --since and --limit ${SUMMARY_FIRST_PAGE_ITEMS}.` : 'No row is left.'),
    counts: {
      ...parsed.counts, total: parsed.total, shown: shown.length,
      ...(parsed.inbox === undefined ? {} : { inbox: parsed.inbox.length }),
      ...(parsed.conflicts === undefined ? {} : { conflicts: parsed.conflicts.length }),
    },
    firstPage: shown,
    source: parsed.source,
    cursor: more ? page.since : parsed.cursor,
    truncated: more,
    ...(more ? { nextOffset: delivered, ...(until === undefined ? {} : { until }), ...(page.inventory === undefined ? {} : { inventory: page.inventory }) } : {}),
    skipped: parsed.skipped.slice(0, SUMMARY_FIRST_PAGE_ITEMS),
    ...(parsed.inbox === undefined ? {} : { inbox: parsed.inbox.slice(0, SUMMARY_FIRST_PAGE_ITEMS) }),
    ...(parsed.conflicts === undefined ? {} : { conflicts: parsed.conflicts.slice(0, SUMMARY_FIRST_PAGE_ITEMS) }),
  };
}
