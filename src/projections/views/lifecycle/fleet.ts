/**
 * `remit fleet` gives one ranked row for each workflow, so a fleet coordinator reads every workflow in one call.
 * It folds the event rows of each local stream, or the hash chain of each receipt file in a folder.
 * One fold reads both sources, so a row has the same meaning from either source.
 * The workflow that needs a person comes first. The verb appends no event.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { ToolResult } from '../../../format.js';
import { EnvelopeSchema } from '../../../contract/schemas/envelope.js';
import { settlementOutcomeVerifies } from '../../../contract/settlement-outcomes.js';
import { ReceiptFileSchema, payloadRecordOf, verifyReceipt } from '../../../lifecycle/receipt.js';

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

/** One proposed deviation that has no decision. */
export interface OpenDecision {
  readonly deviationId: string;
  readonly batchId: string;
  readonly statement: string;
  readonly affectedTasks: readonly string[];
}

/** The level of attention that a workflow needs, most urgent first. */
export const ATTENTION_LEVELS = ['unverified', 'decision', 'correction', 'not-settled', 'done'] as const;

/** The attention level of one row. */
export type Attention = (typeof ATTENTION_LEVELS)[number];

/** The receipt facts of a row that the folder read gives. */
export interface FleetReceiptFacts {
  readonly file: string;
  readonly valid: boolean;
  readonly trust: 'pinned-key' | 'embedded-key-only' | 'none';
  readonly gitRevision: string | null;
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

/** The attention level of a folded workflow. A held batch or an open deviation is a decision. */
function attentionOf(lastOutcome: string | null, openDecisions: number, unresolvedTasks: number): Attention {
  if (openDecisions > 0 || lastOutcome === 'deviation-pending') return 'decision';
  if (lastOutcome === null) return 'not-settled';
  if (!settlementOutcomeVerifies(lastOutcome) || unresolvedTasks > 0) return 'correction';
  return 'done';
}

/**
 * Folds the rows of one stream into its fleet row.
 * The latest prepared capsule gives the type, the version and the task count.
 * Each verifying settlement adds its accepted tasks. The latest settlement gives the outcome and the unresolved tasks.
 */
export function foldFleetRow(featureId: string, source: FleetRow['source'], rows: readonly FleetEventRow[]): FleetRow {
  let workflowType: string | null = null;
  let capsuleVersion: number | null = null;
  let taskCount = 0;
  let lastOutcome: string | null = null;
  let lastActivity: string | null = null;
  let unresolvedTasks: string[] = [];
  const accepted = new Set<string>();
  const proposed = new Map<string, OpenDecision>();
  const decided = new Set<string>();
  for (const row of rows) {
    if (row.timestamp !== undefined) lastActivity = row.timestamp;
    if (row.type === 'workflow.prepared') {
      workflowType = textOf(row.data, 'workflowType') ?? workflowType;
      capsuleVersion = numberOf(row.data, 'capsuleVersion') ?? capsuleVersion;
      taskCount = numberOf(row.data, 'taskCount') ?? taskCount;
    } else if (row.type === 'execution.settled') {
      lastOutcome = textOf(row.data, 'outcome') ?? lastOutcome;
      unresolvedTasks = textsOf(row.data, 'unresolvedTasks');
      if (lastOutcome !== null && settlementOutcomeVerifies(lastOutcome)) {
        for (const task of textsOf(row.data, 'acceptedTasks')) accepted.add(task);
      }
    } else if (row.type === 'deviation.proposed') {
      const deviationId = textOf(row.data, 'deviationId');
      if (deviationId !== undefined) {
        proposed.set(deviationId, {
          deviationId,
          batchId: textOf(row.data, 'batchId') ?? '',
          statement: textOf(row.data, 'statement') ?? '',
          affectedTasks: textsOf(row.data, 'affectedTasks'),
        });
      }
    } else if (row.type === 'deviation.decided') {
      const deviationId = textOf(row.data, 'deviationId');
      if (deviationId !== undefined) decided.add(deviationId);
    }
  }
  const openDecisions = [...proposed.values()].filter((entry) => !decided.has(entry.deviationId));
  return {
    featureId,
    source,
    attention: attentionOf(lastOutcome, openDecisions.length, unresolvedTasks.length),
    workflowType,
    capsuleVersion,
    taskCount,
    acceptedTasks: [...accepted].sort(),
    unresolvedTasks: [...unresolvedTasks].sort(),
    lastOutcome,
    lastActivity,
    openDecisions,
  };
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
  const folded = foldFleetRow(receipt.body.streamId, 'receipt', rows);
  const valid = verdict.valid && (pinnedKeyPem === undefined || verdict.trust === 'pinned-key');
  return {
    ...folded,
    attention: valid ? folded.attention : 'unverified',
    receipt: { file, valid, trust: verdict.trust, gitRevision: receipt.body.gitRevision },
  };
}

/** One file of the folder that the read skipped, and the reason. */
interface SkippedFile {
  readonly file: string;
  readonly reason: string;
}

/**
 * Reads every `*.json` file directly in a folder as a receipt.
 * Two receipts of one workflow keep the one whose chain is longer, because a later receipt holds every earlier row.
 */
export function fleetRowsOfFolder(dir: string, pinnedKeyPem: string | undefined): { rows: FleetRow[]; skipped: SkippedFile[] } {
  const best = new Map<string, { row: FleetRow; length: number }>();
  const skipped: SkippedFile[] = [];
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) {
      skipped.push({ file, reason: 'not a regular file within the size limit' });
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const row = fleetRowOfReceipt(file, text, pinnedKeyPem);
    if (row === undefined) {
      skipped.push({ file, reason: 'not a Remit receipt' });
      continue;
    }
    const length = text.length;
    const earlier = best.get(row.featureId);
    if (earlier === undefined || length > earlier.length) best.set(row.featureId, { row, length });
  }
  return { rows: [...best.values()].map((entry) => entry.row), skipped };
}

export const FleetArgumentsSchema = z.object({
  receipts: z.string().min(1).optional().describe('Read the receipt files in this folder in place of the local store'),
  trustedKey: z.string().min(1).optional().describe('A public key file. A receipt that this key did not sign is unverified.'),
  attention: z.enum(ATTENTION_LEVELS).optional().describe('Return only the rows at this attention level'),
  limit: z.number().int().min(1).max(500).optional(),
}).strict();

/** The part of the event store that the fleet read uses. */
export interface FleetStoreReader {
  readonly eventStore: {
    listStreams(): string[];
    query(streamId: string): Promise<readonly { readonly type: string; readonly data?: Record<string, unknown> | undefined; readonly timestamp: string }[]>;
  };
}

/** Runs `fleet`. With `receipts`, it reads that folder and opens no stream of the store. */
export async function handleFleet(raw: Record<string, unknown>, ctx: FleetStoreReader): Promise<ToolResult> {
  const parsed = FleetArgumentsSchema.safeParse(raw);
  if (!parsed.success) return { success: false, error: { code: 'INVALID_INPUT', message: parsed.error.message } };
  const { receipts, trustedKey, attention, limit = DEFAULT_LIMIT } = parsed.data;
  if (trustedKey !== undefined && receipts === undefined) {
    return { success: false, error: { code: 'INVALID_INPUT', message: 'trustedKey applies only with receipts.' } };
  }
  let rows: FleetRow[];
  let skipped: SkippedFile[] = [];
  if (receipts === undefined) {
    rows = [];
    for (const streamId of ctx.eventStore.listStreams()) {
      const events = await ctx.eventStore.query(streamId);
      if (!events.some((event) => event.type === 'workflow.prepared')) continue;
      rows.push(foldFleetRow(streamId, 'store', events.map((event) => ({ type: event.type, data: event.data, timestamp: event.timestamp }))));
    }
  } else {
    if (!fs.existsSync(receipts) || !fs.statSync(receipts).isDirectory()) {
      return { success: false, error: { code: 'INVALID_INPUT', message: `The receipts folder ${receipts} does not exist.` } };
    }
    let pinned: string | undefined;
    if (trustedKey !== undefined) {
      try {
        pinned = fs.readFileSync(trustedKey, 'utf8');
      } catch {
        return { success: false, error: { code: 'INVALID_INPUT', message: `The trusted key file ${trustedKey} cannot be read.` } };
      }
    }
    ({ rows, skipped } = fleetRowsOfFolder(receipts, pinned));
  }
  const ranked = rankFleetRows(rows).filter((row) => attention === undefined || row.attention === attention);
  const counts = Object.fromEntries(ATTENTION_LEVELS.map((level) => [level, rows.filter((row) => row.attention === level).length]));
  return {
    success: true,
    data: { source: receipts === undefined ? 'store' : 'receipts', total: ranked.length, counts, rows: ranked.slice(0, limit), skipped },
  };
}

const OpenDecisionSchema = z.object({
  deviationId: z.string(),
  batchId: z.string(),
  statement: z.string(),
  affectedTasks: z.array(z.string()),
}).strict();

const FleetRowSchema = z.object({
  featureId: z.string(),
  source: z.enum(['store', 'receipt']),
  attention: z.enum(ATTENTION_LEVELS),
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
  }).strict().optional(),
}).strict();

/** `fleet` success: one row for each workflow, the one that needs a person first. */
export const FleetOutputSchema = EnvelopeSchema(z.object({
  source: z.enum(['store', 'receipts']),
  total: z.number(),
  counts: z.record(z.string(), z.number()),
  rows: z.array(FleetRowSchema),
  skipped: z.array(z.object({ file: z.string(), reason: z.string() }).strict()),
}).strict());
