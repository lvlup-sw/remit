/**
 * The response economy of `fleet`. An over-budget page keeps the first rows that fit and the facts of the next page.
 * The summary gives `nextOffset`, `until` and `inventory` from the rows that it delivers, so a reader continues the same snapshot.
 */
import { estimateOutputTokens, SUMMARY_FIRST_PAGE_ITEMS } from '../../dispatch/core/economy.js';
import { FleetDataSchema } from './handler.js';

/** The response budget of `fleet` in estimated output tokens. It is the registry default. */
export const FLEET_ECONOMY_BUDGET_TOKENS = 2000;

/** The steps of the statement length that a summary row keeps, in characters. The first step keeps the whole text. */
const STATEMENT_LIMITS: readonly number[] = [Number.POSITIVE_INFINITY, 2000, 800, 300, 100];

/** The end of a cut statement. */
const CUT_MARK = ' [cut]';

/**
 * Reduces an over-budget `fleet` page to the first rows that fit the budget, with at least one row.
 * The inbox and the conflicts keep the first items that fit. They keep one item each until the rows are down to one.
 * When one row is still over the budget, its lists of decisions, tasks, parents and children keep only their first items. Then its long statements are cut.
 * Only then do the inbox and the conflicts go.
 *
 * `counts` gives the total of each list, and `omitted` gives the count that the summary left out.
 * The cursor stays at the `since` of the call while rows are left, so no workflow is skipped.
 * A payload that is not a `fleet` page throws, and the seam then keeps the whole payload.
 */
export function summarizeFleet(data: unknown): Record<string, unknown> {
  const parsed = FleetDataSchema.parse(data);
  const page = parsed.page ?? { offset: 0, since: null, asOf: null };
  const inbox = parsed.inbox ?? [];
  const conflicts = parsed.conflicts ?? [];
  const fullText = parsed.source === 'store'
    ? 'Run remit export with the feature id of the row. Its events.jsonl holds the full rows.'
    : 'The receipt file of the row holds the full rows.';
  let trimmedItems = 0;
  let cutStatements = 0;
  const cut = (text: string, textLimit: number): string => {
    if (text.length <= textLimit) return text;
    cutStatements += 1;
    return `${text.slice(0, textLimit)}${CUT_MARK}`;
  };
  const trimRow = (row: (typeof parsed.rows)[number], itemCount: number, textLimit: number): (typeof parsed.rows)[number] => {
    const keep = <T>(list: readonly T[]): T[] => {
      trimmedItems += Math.max(0, list.length - itemCount);
      return list.slice(0, itemCount);
    };
    const openDecisions = keep(row.openDecisions).map((decision) => ({ ...decision, statement: cut(decision.statement, textLimit) }));
    return {
      ...row, openDecisions, acceptedTasks: keep(row.acceptedTasks), unresolvedTasks: keep(row.unresolvedTasks),
      ...(row.parents === undefined ? {} : { parents: keep(row.parents) }),
      ...(row.children === undefined ? {} : { children: keep(row.children) }),
    };
  };
  const build = (rowCount: number, listCount: number, itemCount: number, textLimit: number): Record<string, unknown> => {
    trimmedItems = 0;
    cutStatements = 0;
    const shown = parsed.rows.slice(0, rowCount).map((row) => (itemCount === Number.POSITIVE_INFINITY ? row : trimRow(row, itemCount, textLimit)));
    const delivered = page.offset + shown.length;
    const more = delivered < parsed.total;
    const until = parsed.until ?? page.asOf ?? undefined;
    const next = `--offset ${delivered}${until === undefined ? '' : ` --until ${until}`}${page.inventory === undefined ? '' : ` --inventory ${page.inventory}`}`;
    const keptInbox = inbox.slice(0, listCount);
    const keptConflicts = conflicts.slice(0, listCount);
    const omittedLists = inbox.length - keptInbox.length + conflicts.length - keptConflicts.length;
    const omittedAny = omittedLists + trimmedItems + cutStatements > 0;
    return {
      summary: `The page was over its token budget, so it shows ${shown.length} of the ${parsed.rows.length} rows that it read. `
        + (more ? `Read the next page with ${next} and a smaller --limit. Keep every other flag of this call the same, such as --since, --attention, --inbox, --conflicts, --receipts and --trusted-key.` : 'No row is left.')
        + (omittedLists > 0 ? ` It also leaves out ${omittedLists} inbox or conflict items. Answer the items shown first. A decided item leaves the inbox, so the next read shows the rest.` : '')
        + (trimmedItems > 0 ? ` The row shows only its first decisions, tasks, parents and children and leaves out ${trimmedItems}. ${fullText} Each child row names its parent in its own parents list. Read the pages again with no --since and no --attention to see the rest of the family.` : '')
        + (cutStatements > 0 ? ` It cuts ${cutStatements} long decision statements and ends each one with [cut]. ${fullText}` : ''),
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
      ...(omittedAny ? { omitted: { inbox: inbox.length - keptInbox.length, conflicts: conflicts.length - keptConflicts.length, rowItems: trimmedItems, cutStatements } } : {}),
    };
  };
  let rowCount = Math.min(SUMMARY_FIRST_PAGE_ITEMS, parsed.rows.length);
  let listCount = SUMMARY_FIRST_PAGE_ITEMS;
  let itemCount = Number.POSITIVE_INFINITY;
  let textIndex = 0;
  const textLimit = (): number => STATEMENT_LIMITS[textIndex] ?? Number.POSITIVE_INFINITY;
  let summary = build(rowCount, listCount, itemCount, textLimit());
  const canShrink = (): boolean => rowCount > 1 || listCount > 0 || itemCount > 1 || textIndex < STATEMENT_LIMITS.length - 1;
  while (estimateOutputTokens(summary) > FLEET_ECONOMY_BUDGET_TOKENS && canShrink()) {
    if (listCount > 1) listCount -= 1;
    else if (rowCount > 1) rowCount -= 1;
    else if (itemCount > 1) itemCount = itemCount === Number.POSITIVE_INFINITY ? SUMMARY_FIRST_PAGE_ITEMS : itemCount - 1;
    else if (textIndex < STATEMENT_LIMITS.length - 1) textIndex += 1;
    else listCount -= 1;
    summary = build(rowCount, listCount, itemCount, textLimit());
  }
  return summary;
}
