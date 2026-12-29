/**
 * `remit fleet` gives one ranked row for each workflow, so a fleet coordinator reads every workflow in one call.
 * It folds the event rows of each local stream, or the hash chain of each receipt file in a folder.
 * One fold reads both sources, so a row has the same meaning from either source.
 * The workflow that needs a person comes first. The verb appends no event.
 *
 * Options add the decision inbox, the file conflict check, the parent and child links, and a digest since a cursor.
 * A receipt row is the workflow card: each fact on it comes from the signed receipt, and the reader verifies it again.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { ToolResult } from '../../format.js';
import { EnvelopeSchema } from '../../contract/schemas/envelope.js';
import { settlementOutcomeVerifies } from '../../contract/settlement-outcomes.js';
import { ReceiptFileSchema, payloadRecordOf, verifyReceipt } from '../../lifecycle/receipt.js';
import {
  FileConflictSchema,
  InboxItemSchema,
  conflictsOf,
  inboxOf,
  taskOfReference,
  type DecidedDeviation,
  type OpenDecision,
  type TouchLink,
  type WorkflowDeviations,
} from './inbox.js';

export type { OpenDecision } from './inbox.js';

/** The default number of rows. */
const DEFAULT_LIMIT = 50;

/** The largest receipt file that the folder read accepts, in bytes. */
const MAX_RECEIPT_BYTES = 32 * 1024 * 1024;

/** One stored row as the fold reads it: its type, its data and its time. */
export interface FleetEventRow {
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>> | undefined;
  readonly timestamp: string | undefined;
}

/** The level of attention that a workflow needs, most urgent first. */
const AttentionSchema = z.enum(['unverified', 'decision', 'correction', 'not-settled', 'done']);

/** The attention levels in rank order. */
export const ATTENTION_LEVELS = AttentionSchema.options;

/** The attention level of one row. */
export type Attention = z.infer<typeof AttentionSchema>;

/** The receipt facts of a row that the folder read gives. */
export interface FleetReceiptFacts {
  readonly file: string;
  readonly valid: boolean;
  readonly trust: 'pinned-key' | 'embedded-key-only' | 'none';
  readonly gitRevision: string | null;
  readonly keyId: string;
  readonly head: { readonly sequence: number; readonly rowHash: string };
  readonly capsuleDigest: string;
  readonly designDigest: string;
}

/** One workflow as the coordinator sees it. */
export interface FleetRow {
  readonly featureId: string;
  readonly source: 'store' | 'receipt';
  readonly attention: Attention;
  readonly workflowType: string | null;
  readonly capsuleVersion: number | null;
  readonly taskCount: number;
  readonly acceptedTasks: readonly string[];
  readonly unresolvedTasks: readonly string[];
  readonly lastOutcome: string | null;
  readonly lastActivity: string | null;
  readonly openDecisions: readonly OpenDecision[];
  readonly receipt?: FleetReceiptFacts;
  /** The workflows whose tasks this workflow implements. Only the store read gives it. */
  readonly parents?: readonly string[];
  /** The workflows whose tasks implement a task of this workflow. Only the store read gives it. */
  readonly children?: readonly string[];
  /** The number of rows after the `since` cursor. Only a digest read gives it. */
  readonly changedSince?: number;
}

/** One folded workflow: its row and its decided deviations, which the inbox reads as precedents. */
interface FleetFold {
  readonly row: FleetRow;
  readonly decided: readonly DecidedDeviation[];
  /** The design version number of the latest prepared row, or null when no row names one. */
  readonly designVersion: number | null;
}

/** The number in a design version id such as `design-v2`, or null for another text. */
function designVersionNumber(id: string | undefined): number | null {
  const match = id === undefined ? null : /^design-v([1-9][0-9]*)$/u.exec(id);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** The text value of a field, or undefined. */
function textOf(data: Readonly<Record<string, unknown>> | undefined, key: string): string | undefined {
  const value = data?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The text values of an array field. Other values are dropped. */
function textsOf(data: Readonly<Record<string, unknown>> | undefined, key: string): string[] {
  const value = data?.[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

/** The number value of a field, or undefined. */
function numberOf(data: Readonly<Record<string, unknown>> | undefined, key: string): number | undefined {
  const value = data?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The ids of the `unresolvedTasks` list of a settled row. Each entry is an object with `taskId` and `cause`.
 * With a cause, only the entries of that cause count.
 */
function unresolvedTaskIdsOf(data: Readonly<Record<string, unknown>> | undefined, cause?: string): string[] {
  const value = data?.['unresolvedTasks'];
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const taskId: unknown = typeof entry === 'object' && entry !== null ? Reflect.get(entry, 'taskId') : undefined;
    if (cause !== undefined && Reflect.get(Object(entry), 'cause') !== cause) return [];
    return typeof taskId === 'string' ? [taskId] : [];
  });
}

/**
 * The attention level of a folded workflow. A held batch or an open deviation is a decision.
 * A workflow is done only when settle moved it to the phase `completed`.
 * A capsule holds one batch, not the whole plan. Thus a verified batch with no move to `completed` is not settled.
 */
function attentionOf(lastOutcome: string | null, openDecisions: number, unresolvedTasks: number, completed: boolean): Attention {
  if (openDecisions > 0 || lastOutcome === 'deviation-pending') return 'decision';
  if (lastOutcome === null) return 'not-settled';
  if (!settlementOutcomeVerifies(lastOutcome) || unresolvedTasks > 0) return 'correction';
  return completed ? 'done' : 'not-settled';
}

/**
 * Folds the rows of one stream into its fleet row.
 * The latest prepared capsule gives the type, the version and the task count.
 * Each verifying settlement adds its accepted tasks, and the latest settlement gives the outcome.
 * A settlement batch can name only some tasks. Thus an unresolved task stays unresolved until a later batch accepts it.
 *
 * A new capsule version clears the move to `completed`, the outcome for the attention level and the unresolved tasks, because it starts new work.
 * The settlement of the new capsule then names its own unresolved tasks.
 * A new design version also clears the accepted tasks, because the revised design can change each task.
 */
export function foldFleetRow(featureId: string, source: FleetRow['source'], rows: readonly FleetEventRow[]): FleetRow {
  return foldFleet(featureId, source, rows).row;
}

/** Folds the rows of one stream into its row and its decided deviations. */
function foldFleet(featureId: string, source: FleetRow['source'], rows: readonly FleetEventRow[]): FleetFold {
  let workflowType: string | null = null;
  let capsuleVersion: number | null = null;
  let taskCount = 0;
  let lastOutcome: string | null = null;
  let lastActivity: string | null = null;
  const unresolved = new Set<string>();
  const failedTip = new Set<string>();
  const accepted = new Set<string>();
  let completed = false;
  let capsuleOutcome: string | null = null;
  let designVersion: string | undefined;
  const proposed = new Map<string, OpenDecision>();
  const decided = new Map<string, DecidedDeviation>();
  for (const row of rows) {
    if (row.timestamp !== undefined) lastActivity = row.timestamp;
    if (row.type === 'workflow.prepared') {
      workflowType = textOf(row.data, 'workflowType') ?? workflowType;
      const version: number | null = numberOf(row.data, 'capsuleVersion') ?? capsuleVersion;
      if (version !== capsuleVersion) {
        completed = false;
        capsuleOutcome = null;
        unresolved.clear();
      }
      capsuleVersion = version;
      const design = textOf(row.data, 'designVersion');
      if (design !== undefined && designVersion !== undefined && design !== designVersion) accepted.clear();
      designVersion = design ?? designVersion;
      taskCount = numberOf(row.data, 'taskCount') ?? taskCount;
    } else if (row.type === 'execution.settled') {
      lastOutcome = textOf(row.data, 'outcome') ?? lastOutcome;
      capsuleOutcome = textOf(row.data, 'outcome') ?? capsuleOutcome;
      for (const task of unresolvedTaskIdsOf(row.data)) unresolved.add(task);
      if (lastOutcome !== null && settlementOutcomeVerifies(lastOutcome)) {
        for (const task of textsOf(row.data, 'acceptedTasks')) {
          accepted.add(task);
          unresolved.delete(task);
        }
        if (lastOutcome !== 'corrective-capsule') for (const stage of failedTip) unresolved.delete(stage);
      }
      for (const stage of unresolvedTaskIdsOf(row.data, 'integration-failed')) failedTip.add(stage);
    } else if (row.type === 'workflow.transition') {
      completed = textOf(row.data, 'to') === 'completed';
      if (completed) unresolved.clear();
    } else if (row.type === 'deviation.proposed') {
      const deviationId = textOf(row.data, 'deviationId');
      if (deviationId !== undefined) {
        proposed.set(deviationId, {
          deviationId,
          batchId: textOf(row.data, 'batchId') ?? '',
          deviationKind: textOf(row.data, 'deviationKind') ?? '',
          statement: textOf(row.data, 'statement') ?? '',
          affectedTasks: textsOf(row.data, 'affectedTasks'),
        });
      }
    } else if (row.type === 'deviation.decided') {
      const deviationId = textOf(row.data, 'deviationId');
      if (deviationId !== undefined) {
        const asked = proposed.get(deviationId);
        decided.set(deviationId, {
          deviationId,
          deviationKind: asked?.deviationKind ?? '',
          statement: asked?.statement ?? '',
          decision: textOf(row.data, 'decision') ?? '',
          actor: textOf(row.data, 'actor') ?? '',
          rationale: textOf(row.data, 'rationale') ?? '',
          timestamp: row.timestamp,
        });
      }
    }
  }
  const openDecisions = [...proposed.values()].filter((entry) => !decided.has(entry.deviationId));
  const row: FleetRow = {
    featureId,
    source,
    attention: attentionOf(capsuleOutcome, openDecisions.length, unresolved.size, completed),
    workflowType,
    capsuleVersion,
    taskCount,
    acceptedTasks: [...accepted].sort(),
    unresolvedTasks: [...unresolved].sort(),
    lastOutcome,
    lastActivity,
    openDecisions,
  };
  return { row, decided: [...decided.values()], designVersion: designVersionNumber(designVersion) };
}

/** Orders rows by attention level, then by the latest activity, newest first, then by feature id. */
export function rankFleetRows(rows: readonly FleetRow[]): FleetRow[] {
  return [...rows].sort((a, b) =>
    ATTENTION_LEVELS.indexOf(a.attention) - ATTENTION_LEVELS.indexOf(b.attention)
    || (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '')
    || a.featureId.localeCompare(b.featureId));
}

/**
 * Reads one receipt file into its fleet row. The row folds the hash chain that the receipt holds.
 * A receipt that does not verify gets the attention level `unverified`.
 */
export function fleetRowOfReceipt(file: string, text: string, pinnedKeyPem: string | undefined): FleetRow | undefined {
  return fleetFoldOfReceipt(file, text, pinnedKeyPem)?.fold.row;
}

/** Reads one receipt file into its fold, with the length of its text. */
function fleetFoldOfReceipt(file: string, text: string, pinnedKeyPem: string | undefined): FleetEntry | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = ReceiptFileSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  const verdict = verifyReceipt(receipt, pinnedKeyPem);
  const rows = receipt.chain.map((entry) => {
    const record = payloadRecordOf(entry.payload);
    const timestamp: unknown = Reflect.get(record, 'timestamp');
    return {
      type: typeof record.type === 'string' ? record.type : '',
      data: record.data,
      timestamp: typeof timestamp === 'string' ? timestamp : undefined,
    };
  });
  const folded = foldFleet(receipt.body.streamId, 'receipt', rows);
  const valid = verdict.valid && (pinnedKeyPem === undefined || verdict.trust === 'pinned-key');
  const { body } = receipt;
  return {
    rows,
    fold: {
      designVersion: folded.designVersion,
      decided: valid ? folded.decided : [],
      row: {
        ...folded.row,
        attention: valid ? folded.row.attention : 'unverified',
        receipt: { file, valid, trust: verdict.trust, gitRevision: body.gitRevision, keyId: receipt.signature.keyId,
          head: body.head, capsuleDigest: body.capsuleDigest, designDigest: body.designDigest },
      },
    },
  };
}

/**
 * The fold of one workflow with its rows. `arrived` is the later of the modification time and the status change time of its receipt file, as whole milliseconds.
 * A copy that keeps the modification time still gets a new status change time, so the copy counts as an arrival.
 */
interface FleetEntry {
  readonly fold: FleetFold;
  readonly rows: FleetEventRow[];
  readonly arrived?: string;
}

/** One file of the folder that the read skipped, and the reason. */
interface SkippedFile {
  readonly file: string;
  readonly reason: string;
}

/**
 * Reads every `*.json` file directly in a folder as a receipt. A path to one file reads only that file.
 * Two receipts of one workflow keep the one whose chain head has the higher sequence, because a later receipt holds every earlier row.
 * A file that cannot be read is skipped with its reason.
 */
export function fleetRowsOfFolder(dir: string, pinnedKeyPem: string | undefined): { rows: FleetRow[]; skipped: SkippedFile[] } {
  const { folds, skipped } = fleetFoldsOfFolder(dir, pinnedKeyPem);
  return { rows: folds.map((entry) => entry.fold.row), skipped };
}

/** The `*.json` files directly in the folder `dir`, sorted by name. A path to one file gives only that file. */
function receiptFilesOf(dir: string): string[] {
  return fs.statSync(dir).isDirectory()
    ? fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort().map((name) => path.join(dir, name))
    : [dir];
}

/**
 * A digest of the receipt files at `dir`: the name, the modification time, the status change time and the content digest of each.
 * A file that is added, removed or written again changes the digest, also when its size and change time stay the same.
 * A change of the change time alone also changes the digest, because a later page leaves out a file that changed after `until`.
 * A file that cannot be read, or that is over the size limit, counts by its name and its size.
 */
function receiptInventoryOf(dir: string): string {
  const facts = receiptFilesOf(dir).map((file) => {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return [path.basename(file), stat.size];
      return [path.basename(file), Math.floor(stat.mtimeMs), Math.floor(stat.ctimeMs), createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    } catch {
      return [path.basename(file)];
    }
  });
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

/**
 * The folds of the receipts at `dir`, a folder or one file, with the rows of each.
 * With `until`, a file that changed after that time is left out, so later pages read the same files.
 */
function fleetFoldsOfFolder(dir: string, pinnedKeyPem: string | undefined, until?: string): { folds: FleetEntry[]; skipped: SkippedFile[] } {
  const best = new Map<string, { entry: FleetEntry; head: number }>();
  const skipped: SkippedFile[] = [];
  const files = receiptFilesOf(dir);
  for (const file of files) {
    let text: string;
    let arrivedMs: number;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) {
        skipped.push({ file, reason: 'not a regular file within the size limit' });
        continue;
      }
      arrivedMs = Math.floor(Math.max(stat.mtimeMs, stat.ctimeMs));
      if (until !== undefined && arrivedMs > Date.parse(until)) continue;
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      skipped.push({ file, reason: `cannot be read: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const folded = fleetFoldOfReceipt(file, text, pinnedKeyPem);
    if (folded === undefined) {
      skipped.push({ file, reason: 'not a Remit receipt' });
      continue;
    }
    const entry: FleetEntry = { ...folded, arrived: new Date(arrivedMs).toISOString() };
    const head = entry.fold.row.receipt?.head.sequence ?? 0;
    const earlier = best.get(entry.fold.row.featureId);
    if (earlier === undefined || head > earlier.head) best.set(entry.fold.row.featureId, { entry, head });
  }
  return { folds: [...best.values()].map((item) => item.entry), skipped };
}

export const FleetArgumentsSchema = z.object({
  receipts: z.string().min(1).optional().describe('Read the receipt files in this folder, or this one receipt file, in place of the local store'),
  trustedKey: z.string().min(1).optional().describe('A public key file. A receipt that this key did not sign is unverified.'),
  attention: AttentionSchema.optional().describe('Return only the rows at this attention level'),
  inbox: z.boolean().optional().describe('Add the decision inbox: the open deviations of all workflows, one item for each question'),
  conflicts: z.boolean().optional().describe('Add each file that tasks of two or more unfinished workflows touch. Only the store read gives it.'),
  since: z.string().datetime({ offset: true }).optional().describe('Return only the workflows with a row after this time. Pass the cursor of the last read.'),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional().describe('Skip this many ranked rows. Pass the nextOffset of the last read to get the next page.'),
  until: z.string().datetime({ offset: true }).optional().describe('Fold only the rows at or before this time. Pass the until of the last read with each later page.'),
  inventory: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('The digest of the receipt files at the first page. Pass the inventory of the last read with each later page of a receipts read.'),
}).strict();

/** The part of the event store that the fleet read uses. `readDesignUnits` gives the stored links of one stream. */
export interface FleetStoreReader {
  readonly eventStore: {
    listStreams(): string[];
    query(streamId: string): Promise<readonly { readonly type: string; readonly data?: Record<string, unknown> | undefined; readonly timestamp: string }[]>;
    readDesignUnits?(streamId: string): { readonly links: readonly TouchLink[] };
  };
}

/** The feature of a unit reference `<feature>#<id>@<version>`. */
function featureOfReference(reference: string): string | undefined {
  const index = reference.indexOf('#');
  return index > 0 ? reference.slice(0, index) : undefined;
}

/**
 * Adds the parent and child workflows to each store row. A parent is a workflow that an `implements` link of the row names.
 * Only the links of the newest design version of the row count, so a parent that a revised design dropped does not stay.
 */
function withFamily(rows: readonly FleetRow[], linksOf: ReadonlyMap<string, readonly TouchLink[]>): FleetRow[] {
  const parents = new Map(rows.map((row) => [row.featureId, new Set<string>()]));
  const children = new Map(rows.map((row) => [row.featureId, new Set<string>()]));
  for (const row of rows) {
    const links = linksOf.get(row.featureId) ?? [];
    const newest = Math.max(0, ...links.map((link) => taskOfReference(link.from)?.version ?? 0));
    for (const link of links) {
      if (taskOfReference(link.from)?.version !== newest) continue;
      const target = link.kind === 'implements' ? featureOfReference(link.to) : undefined;
      if (target === undefined || target === row.featureId) continue;
      parents.get(row.featureId)?.add(target);
      children.get(target)?.add(row.featureId);
    }
  }
  return rows.map((row) => ({ ...row, parents: [...(parents.get(row.featureId) ?? [])].sort(), children: [...(children.get(row.featureId) ?? [])].sort() }));
}

/**
 * Keeps only the links of the design versions that the snapshot folds know.
 * A later design revision adds links with a greater version. Thus each page of one `until` reads the same family and conflicts.
 * A workflow with no fold in the snapshot loses all its links.
 */
function pinLinksToSnapshot(linksOf: Map<string, readonly TouchLink[]>, folds: readonly FleetEntry[]): void {
  const versions = new Map(folds.map((entry) => [entry.fold.row.featureId, entry.fold.designVersion]));
  for (const [streamId, links] of linksOf) {
    if (!versions.has(streamId)) {
      linksOf.delete(streamId);
      continue;
    }
    const limit = versions.get(streamId);
    if (limit === null || limit === undefined) continue;
    linksOf.set(streamId, links.filter((link) => (taskOfReference(link.from)?.version ?? 0) <= limit));
  }
}

/**
 * The fold of one workflow from only its rows at or before `until`. A row with no time stays.
 * A store workflow with no prepared row by then is left out. A receipt that does not verify stays unverified.
 */
function snapshotAt(entry: FleetEntry, until: string): FleetEntry | undefined {
  const limit = Date.parse(until);
  const rows = entry.rows.filter((row) => row.timestamp === undefined || Date.parse(row.timestamp) <= limit);
  const { row: original } = entry.fold;
  if (rows.length === 0 || (original.source === 'store' && !rows.some((row) => row.type === 'workflow.prepared'))) return undefined;
  const folded = foldFleet(original.featureId, original.source, rows);
  const unverified = original.attention === 'unverified';
  return {
    rows,
    ...(entry.arrived === undefined ? {} : { arrived: entry.arrived }),
    fold: {
      designVersion: folded.designVersion,
      decided: unverified ? [] : folded.decided,
      row: { ...folded.row, attention: unverified ? 'unverified' : folded.row.attention, ...(original.receipt === undefined ? {} : { receipt: original.receipt }) },
    },
  };
}

/**
 * The number of rows after `since`. A row with no time does not count.
 * A receipt file that arrived after `since` counts as at least one changed row, also when its rows are older.
 */
function changedAfter(entry: FleetEntry, since: string): number {
  const cursor = Date.parse(since);
  const count = entry.rows.filter((row) => row.timestamp !== undefined && Date.parse(row.timestamp) > cursor).length;
  return count === 0 && entry.arrived !== undefined && Date.parse(entry.arrived) > cursor ? 1 : count;
}

/**
 * Runs `fleet`. With `receipts`, it reads that folder or file and opens no stream of the store.
 * `since` narrows only the rows. The inbox, the conflicts and the parent and child links always read every workflow.
 *
 * When `limit` drops a row, the result gives `nextOffset` and `until`, and the cursor stays at the `since` of the call.
 * Each later page passes the same `since` and that `until`, so a row that arrives between pages does not move the order.
 * The caller moves to the cursor only after the last page. The next read then returns the rows that arrived.
 * A receipts read also gives `inventory`. A later page with a changed set of receipt files is refused, and the caller starts again.
 */
export async function handleFleet(raw: Record<string, unknown>, ctx: FleetStoreReader): Promise<ToolResult> {
  const parsed = FleetArgumentsSchema.safeParse(raw);
  if (!parsed.success) return { success: false, error: { code: 'INVALID_INPUT', message: parsed.error.message } };
  const { receipts, trustedKey, attention, inbox, conflicts, since, until, inventory, limit = DEFAULT_LIMIT, offset = 0 } = parsed.data;
  if (trustedKey !== undefined && receipts === undefined) {
    return { success: false, error: { code: 'INVALID_INPUT', message: 'trustedKey applies only with receipts.' } };
  }
  if (conflicts === true && receipts !== undefined) {
    return { success: false, error: { code: 'INVALID_INPUT', message: 'conflicts reads the task files of the store, and a receipt holds none. Leave out receipts.' } };
  }
  let folds: FleetEntry[] = [];
  let skipped: SkippedFile[] = [];
  const linksOf = new Map<string, readonly TouchLink[]>();
  let currentInventory: string | undefined;
  if (receipts === undefined) {
    for (const streamId of ctx.eventStore.listStreams()) {
      const events = await ctx.eventStore.query(streamId);
      if (!events.some((event) => event.type === 'workflow.prepared')) continue;
      const rows = events.map((event) => ({ type: event.type, data: event.data, timestamp: event.timestamp }));
      folds.push({ fold: foldFleet(streamId, 'store', rows), rows });
      const links = ctx.eventStore.readDesignUnits?.(streamId).links;
      if (links !== undefined) linksOf.set(streamId, links);
    }
  } else {
    if (!fs.existsSync(receipts)) {
      return { success: false, error: { code: 'INVALID_INPUT', message: `The receipts path ${receipts} does not exist.` } };
    }
    let pinned: string | undefined;
    if (trustedKey !== undefined) {
      try {
        pinned = fs.readFileSync(trustedKey, 'utf8');
      } catch {
        return { success: false, error: { code: 'INVALID_INPUT', message: `The trusted key file ${trustedKey} cannot be read.` } };
      }
    }
    currentInventory = receiptInventoryOf(receipts);
    if (inventory !== undefined && currentInventory !== inventory) {
      return { success: false, error: { code: 'PAGES_CHANGED',
        message: 'A receipt file was added, removed or written again after the first page. Read again from the first page, with no offset, until or inventory.' } };
    }
    ({ folds, skipped } = fleetFoldsOfFolder(receipts, pinned, until));
  }
  if (until !== undefined) folds = folds.flatMap((entry) => snapshotAt(entry, until) ?? []);
  if (until !== undefined && receipts === undefined) pinLinksToSnapshot(linksOf, folds);
  const newest = folds.flatMap((entry) => [entry.fold.row.lastActivity, entry.arrived ?? null]).filter((time): time is string => time !== null).sort().at(-1) ?? null;
  const all = folds;
  const allRows = folds.map((entry) => entry.fold.row);
  const linked = new Map((receipts === undefined ? withFamily(allRows, linksOf) : allRows).map((row) => [row.featureId, row]));
  if (since !== undefined) folds = folds.filter((entry) => changedAfter(entry, since) > 0);
  const rows = folds.map((entry) => {
    const row = linked.get(entry.fold.row.featureId) ?? entry.fold.row;
    return since === undefined ? row : { ...row, changedSince: changedAfter(entry, since) };
  });
  const ranked = rankFleetRows(rows).filter((row) => attention === undefined || row.attention === attention);
  const truncated = offset + limit < ranked.length;
  const cursor = truncated ? since ?? null : newest;
  const counts = Object.fromEntries(ATTENTION_LEVELS.map((level) => [level, rows.filter((row) => row.attention === level).length]));
  const deviations: WorkflowDeviations[] = all.filter((entry) => entry.fold.row.attention !== 'unverified').map((entry) => ({ featureId: entry.fold.row.featureId, open: entry.fold.row.openDecisions, decided: entry.fold.decided }));
  const unfinished = allRows.filter((row) => row.attention !== 'done')
    .map((row) => ({ featureId: row.featureId, links: linksOf.get(row.featureId) ?? [], acceptedTasks: row.acceptedTasks }));
  return {
    success: true,
    data: {
      source: receipts === undefined ? 'store' : 'receipts', total: ranked.length, counts, cursor, truncated, ...(truncated ? { nextOffset: offset + limit, until: until ?? newest ?? undefined, ...(currentInventory === undefined ? {} : { inventory: currentInventory }) } : {}), rows: ranked.slice(offset, offset + limit), skipped,
      page: { offset, since: since ?? null, asOf: until ?? newest, ...(currentInventory === undefined ? {} : { inventory: currentInventory }) },
      ...(inbox === true ? { inbox: inboxOf(deviations) } : {}),
      ...(conflicts === true ? { conflicts: conflictsOf(unfinished) } : {}),
    },
  };
}

const OpenDecisionSchema = z.object({
  deviationId: z.string(),
  batchId: z.string(),
  deviationKind: z.string(),
  statement: z.string(),
  affectedTasks: z.array(z.string()),
}).strict();

const FleetRowSchema = z.object({
  featureId: z.string(),
  source: z.enum(['store', 'receipt']),
  attention: AttentionSchema,
  workflowType: z.string().nullable(),
  capsuleVersion: z.number().nullable(),
  taskCount: z.number(),
  acceptedTasks: z.array(z.string()),
  unresolvedTasks: z.array(z.string()),
  lastOutcome: z.string().nullable(),
  lastActivity: z.string().nullable(),
  openDecisions: z.array(OpenDecisionSchema),
  receipt: z.object({
    file: z.string(),
    valid: z.boolean(),
    trust: z.enum(['pinned-key', 'embedded-key-only', 'none']),
    gitRevision: z.string().nullable(),
    keyId: z.string(),
    head: z.object({ sequence: z.number(), rowHash: z.string() }).strict(),
    capsuleDigest: z.string(),
    designDigest: z.string(),
  }).strict().optional(),
  parents: z.array(z.string()).optional(),
  children: z.array(z.string()).optional(),
  changedSince: z.number().optional(),
}).strict();

/** The data of a `fleet` success: one row for each workflow, the one that needs a person first. */
export const FleetDataSchema = z.object({
  source: z.enum(['store', 'receipts']),
  total: z.number(),
  counts: z.record(z.string(), z.number()),
  cursor: z.string().nullable(),
  truncated: z.boolean(),
  nextOffset: z.number().optional(),
  until: z.string().optional(),
  inventory: z.string().optional(),
  rows: z.array(FleetRowSchema),
  skipped: z.array(z.object({ file: z.string(), reason: z.string() }).strict()),
  inbox: z.array(InboxItemSchema).optional(),
  conflicts: z.array(FileConflictSchema).optional(),
  page: z.object({
    offset: z.number(),
    since: z.string().nullable(),
    asOf: z.string().nullable(),
    inventory: z.string().optional(),
  }).strict().optional().describe('The request facts that a capped response needs to give the next page'),
}).strict();

/** `fleet` success in its envelope. */
export const FleetOutputSchema = EnvelopeSchema(FleetDataSchema);
