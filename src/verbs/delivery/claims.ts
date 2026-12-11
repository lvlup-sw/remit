/**
 * Operation claims and segment inputs carried on a workflow ref.
 * Pull imports a claim only when its members match the chain rows.
 * A claim that does not match stays out of the store, and the chain stays partial.
 */

import { z } from 'zod';
import type { ReceiptChainRow } from '../../lifecycle/receipt.js';
import { payloadRecordOf } from '../../lifecycle/receipt.js';
import type { StoredClaimSet, StoredOperationClaim, StoredSegmentInput } from '../../storage/backend.js';
import { settlementClaimKey, verificationOperationId } from '../settle/settlement-reads.js';
import type { SettledCapsuleIdentity } from '../settle/types.js';
import { COMPLETING_OUTCOMES } from './ref-content.js';

/** The path of the claim file in a ref tree. */
export const CLAIMS_FILE = 'claims.json';

const ClaimRowSchema = z.object({
  operationId: z.string().min(1),
  eventIds: z.string().min(2),
  sequences: z.string().min(2),
  timestamps: z.string().min(2),
  envelope: z.string().min(2),
  claimedAt: z.string().min(1),
}).strict();

const InputRowSchema = z.object({
  operationId: z.string().min(1),
  payload: z.string().min(2),
  claimedAt: z.string().min(1),
}).strict();

/** The claim file. The text columns are the stored columns, unchanged. */
export const ClaimTransferSchema = z.object({
  claims: z.array(ClaimRowSchema),
  inputs: z.array(InputRowSchema),
}).strict();

export type ClaimTransfer = z.infer<typeof ClaimTransferSchema>;

/** The refusal when a transferred claim or segment input does not match the chain. */
function refusal(kind: string, operationId: string): string {
  return `The transferred ${kind} '${operationId}' does not authenticate.`;
}

/** A JSON object, or undefined when the text is not one. */
function jsonObject(text: string): object | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** A list of strings, or undefined when the value is not one. */
function textList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const texts: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    texts.push(item);
  }
  return texts;
}

/** A list of integers, or undefined when the value is not one. */
function numberList(value: unknown): readonly number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const numbers: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item)) return undefined;
    numbers.push(item);
  }
  return numbers;
}

/** The event id, timestamp and sequence stored in one chain payload. */
function eventIdentity(payload: string): { eventId: string; timestamp: string; sequence: number } | undefined {
  const parsed = jsonObject(payload);
  if (parsed === undefined) return undefined;
  const eventId = Reflect.get(parsed, 'eventId');
  const timestamp = Reflect.get(parsed, 'timestamp');
  const sequence = Reflect.get(parsed, 'sequence');
  if (typeof eventId !== 'string' || typeof timestamp !== 'string' || typeof sequence !== 'number') return undefined;
  return { eventId, timestamp, sequence };
}

/** The bare digest value of a content digest object, or undefined when the value is not one. */
function digestValue(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const inner = Reflect.get(value, 'value');
  return typeof inner === 'string' && inner.length > 0 ? inner : undefined;
}

/** Two claim rows name the same operation when their stored text matches. */
function sameClaim(left: StoredOperationClaim, right: StoredOperationClaim): boolean {
  return left.eventIds === right.eventIds && left.sequences === right.sequences
    && left.timestamps === right.timestamps && left.envelope === right.envelope;
}

/**
 * The reason a claim does not match the chain, or undefined when every member row matches.
 * The envelope must name the workflow, and each sequence must be that row's event id and timestamp.
 */
function claimMembers(featureId: string, rows: ReadonlyMap<number, ReceiptChainRow>, claim: StoredOperationClaim): string | undefined {
  const envelope = jsonObject(claim.envelope);
  const digest = envelope === undefined ? undefined : Reflect.get(envelope, 'requestDigest');
  if (envelope === undefined || Reflect.get(envelope, 'streamId') !== featureId || typeof digest !== 'string' || digest.length === 0) {
    return refusal('claim', claim.operationId);
  }
  let sequencesText: unknown;
  let eventText: unknown;
  let timeText: unknown;
  try {
    sequencesText = JSON.parse(claim.sequences);
    eventText = JSON.parse(claim.eventIds);
    timeText = JSON.parse(claim.timestamps);
  } catch {
    return refusal('claim', claim.operationId);
  }
  const sequences = numberList(sequencesText);
  const eventIds = textList(eventText);
  const timestamps = textList(timeText);
  if (sequences === undefined || eventIds === undefined || timestamps === undefined || sequences.length === 0
    || sequences.length !== eventIds.length || sequences.length !== timestamps.length) {
    return refusal('claim', claim.operationId);
  }
  for (let index = 0; index < sequences.length; index += 1) {
    const sequence = sequences[index];
    const eventId = eventIds[index];
    const timestamp = timestamps[index];
    if (sequence === undefined || eventId === undefined || timestamp === undefined) return refusal('claim', claim.operationId);
    const row = rows.get(sequence);
    const identity = row === undefined ? undefined : eventIdentity(row.payload);
    if (identity === undefined || identity.eventId !== eventId || identity.timestamp !== timestamp || identity.sequence !== sequence) {
      return refusal('claim', claim.operationId);
    }
  }
  return undefined;
}

/**
 * The reason a segment input does not match its claim, or undefined when it does.
 * An input that names a stream must name this workflow. A digest that both sides name must agree.
 */
function inputMembers(featureId: string, input: StoredSegmentInput, claim: StoredOperationClaim | undefined): string | undefined {
  const payload = jsonObject(input.payload);
  if (payload === undefined) return refusal('segment input', input.operationId);
  const streamId = Reflect.get(payload, 'streamId');
  const operationId = Reflect.get(payload, 'operationId');
  if (typeof streamId === 'string' && streamId !== featureId) return refusal('segment input', input.operationId);
  if (typeof operationId === 'string' && operationId !== input.operationId) return refusal('segment input', input.operationId);
  if (typeof streamId !== 'string' && claim === undefined) return refusal('segment input', input.operationId);
  if (claim !== undefined) {
    const envelope = jsonObject(claim.envelope);
    const requestDigest = envelope === undefined ? undefined : Reflect.get(envelope, 'requestDigest');
    const inputDigest = digestValue(Reflect.get(payload, 'inputDigest'));
    if (typeof requestDigest === 'string' && inputDigest !== undefined && requestDigest !== inputDigest && requestDigest !== `sha256:${inputDigest}`) {
      return refusal('segment input', input.operationId);
    }
  }
  return undefined;
}

/**
 * The reason the transferred claims do not authenticate, or undefined when every claim matches the chain.
 * A local row with the same operation and different text does not authenticate.
 */
export function authenticateClaims(featureId: string, chain: readonly ReceiptChainRow[], incoming: StoredClaimSet, local: StoredClaimSet): string | undefined {
  const rows = new Map(chain.map((row) => [row.sequence, row]));
  const byId = new Map(incoming.claims.map((claim) => [claim.operationId, claim]));
  for (const claim of incoming.claims) {
    const reason = claimMembers(featureId, rows, claim);
    if (reason !== undefined) return reason;
    const existing = local.claims.find((item) => item.operationId === claim.operationId);
    if (existing !== undefined && !sameClaim(existing, claim)) return refusal('claim', claim.operationId);
  }
  for (const input of incoming.inputs) {
    const reason = inputMembers(featureId, input, byId.get(input.operationId));
    if (reason !== undefined) return reason;
    const existing = local.inputs.find((item) => item.operationId === input.operationId);
    if (existing !== undefined && existing.payload !== input.payload) return refusal('segment input', input.operationId);
  }
  return undefined;
}

/** The settlement identity a claim key needs. The key hashes the workflow, the capsule version and the batch. */
function identityOf(featureId: string, data: Record<string, unknown>): SettledCapsuleIdentity | undefined {
  const workflowId = data.workflowId;
  const capsuleVersion = data.capsuleVersion;
  const batchId = data.batchId;
  if (workflowId !== featureId || typeof capsuleVersion !== 'number' || typeof batchId !== 'string') return undefined;
  return { workflowId: featureId, definitionVersion: 'recorded', designVersion: 'recorded', capsuleVersion, batchId };
}

/** The decision round of a settlement row. The first round has no round field. */
function positiveRound(data: Record<string, unknown>): number {
  const round = data.round;
  return typeof round === 'number' && Number.isInteger(round) && round > 0 ? round : 0;
}

/**
 * The held batch and the accepted tasks whose claims are in `ids`.
 * A held batch is covered only when the latest settlement is the held one and its claim is present.
 * An accepted task is covered when the verification claim of the settlement that accepted it is present.
 */
export function settlementCovered(featureId: string, chain: readonly ReceiptChainRow[], ids: ReadonlySet<string>): { readonly deviation: boolean; readonly tasks: ReadonlySet<string> } {
  const tasks = new Set<string>();
  let latest: { readonly outcome: unknown; readonly key: string } | undefined;
  for (const row of chain) {
    const record = payloadRecordOf(row.payload);
    if (record.type !== 'execution.settled' || record.data === undefined) continue;
    const identity = identityOf(featureId, record.data);
    if (identity === undefined) continue;
    const key = settlementClaimKey(featureId, identity, positiveRound(record.data));
    latest = { outcome: record.data.outcome, key };
    if (typeof record.data.outcome !== 'string' || !COMPLETING_OUTCOMES.has(record.data.outcome) || !Array.isArray(record.data.acceptedTasks)) continue;
    for (const task of record.data.acceptedTasks) {
      if (typeof task === 'string' && ids.has(verificationOperationId(key, task))) tasks.add(task);
    }
  }
  return { deviation: latest !== undefined && latest.outcome === 'deviation-pending' && ids.has(latest.key), tasks };
}

/**
 * The coverage of a pull, or the refusal when a transferred claim does not authenticate.
 * Local claims that match the chain count, so a second pull keeps a claim the first pull imported.
 */
export function claimHandoff(featureId: string, chain: readonly ReceiptChainRow[], incoming: StoredClaimSet, local: StoredClaimSet): { readonly refusal?: string; readonly covered: { readonly deviation: boolean; readonly tasks: ReadonlySet<string> } } {
  const reason = authenticateClaims(featureId, chain, incoming, local);
  if (reason !== undefined) return { refusal: reason, covered: { deviation: false, tasks: new Set() } };
  const rows = new Map(chain.map((row) => [row.sequence, row]));
  const ids = new Set(incoming.claims.map((claim) => claim.operationId));
  for (const claim of local.claims) {
    if (!ids.has(claim.operationId) && claimMembers(featureId, rows, claim) === undefined) ids.add(claim.operationId);
  }
  return { covered: settlementCovered(featureId, chain, ids) };
}

/** The claim file bytes, or undefined when the workflow has no claim and no segment input. */
export function claimFileBytes(claims: StoredClaimSet): Buffer | undefined {
  if (claims.claims.length === 0 && claims.inputs.length === 0) return undefined;
  return Buffer.from(`${JSON.stringify({ claims: claims.claims, inputs: claims.inputs }, null, 2)}\n`, 'utf8');
}
