/**
 * The content of a workflow ref: the signed receipt and every run bundle that a row of its chain references.
 * Push writes this content, and pull reads and checks it. The layout is `receipt.json`, `claims.json` and `bundles/<sha256>`.
 */

import { createHash } from 'node:crypto';
import { BUNDLE_REF_FIELD, BundleRefV1Schema } from '../../events/bundle/digest-references.js';
import { WorkflowEventBase } from '../../events/schemas.js';
import { payloadRecordOf, type ReceiptChainRow } from '../../lifecycle/receipt.js';
import { CAPSULE_TRAILER_KEY } from './git-ref.js';

/** The path of the receipt file in a ref tree. */
export const RECEIPT_FILE = 'receipt.json';

/** The directory of the run bundles in a ref tree. */
export const BUNDLE_DIRECTORY = 'bundles';

/** The path of one bundle in a ref tree. */
export function bundlePathOf(digest: string): string {
  return `${BUNDLE_DIRECTORY}/${digest}`;
}

/** The bare SHA-256 hex digest of some bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The sorted, unique digests of every bundle reference in the data of the chain rows. */
export function bundleDigestsOf(chain: readonly ReceiptChainRow[]): string[] {
  const digests = new Set<string>();
  for (const row of chain) {
    const refs: unknown = payloadRecordOf(row.payload).data?.[BUNDLE_REF_FIELD];
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      const parsed = BundleRefV1Schema.safeParse(ref);
      if (parsed.success) digests.add(parsed.data.digest.value);
    }
  }
  return [...digests].sort();
}

/** The facts of two chains that forked, and the three ways to continue without merging them. */
export function divergenceFacts(
  featureId: string,
  local: readonly Pick<ReceiptChainRow, 'sequence' | 'rowHash'>[],
  remote: readonly Pick<ReceiptChainRow, 'sequence' | 'rowHash'>[],
  signerKeyId: string,
): {
  readonly forkSequence: number;
  readonly localHead: { readonly sequence: number; readonly rowHash: string } | null;
  readonly remoteHead: { readonly sequence: number; readonly rowHash: string } | null;
  readonly signerKeyId: string;
  readonly localOnly: number;
  readonly remoteOnly: number;
  readonly nextSteps: readonly string[];
} {
  let index = 0;
  while (index < local.length && index < remote.length) {
    const left = local[index];
    const right = remote[index];
    if (left === undefined || right === undefined || left.sequence !== right.sequence || left.rowHash !== right.rowHash) break;
    index += 1;
  }
  const fork = local[index] ?? remote[index];
  const point = (row: Pick<ReceiptChainRow, 'sequence' | 'rowHash'> | undefined) =>
    row === undefined ? null : { sequence: row.sequence, rowHash: row.rowHash };
  return {
    forkSequence: fork?.sequence ?? 0,
    localHead: point(local.at(-1)),
    remoteHead: point(remote.at(-1)),
    signerKeyId,
    localOnly: local.length - index,
    remoteOnly: remote.length - index,
    nextSteps: [
      `Keep the remote history. Run remit export -f ${featureId}, then remit pull into a new state directory and settle there.`,
      `Keep the local history. Run remit push -f ${featureId} --delete, then remit push -f ${featureId}.`,
      'Prepare a new feature id.',
    ],
  };
}

/** The position of the first row where `prefix` differs from `chain`, or undefined when `prefix` is a prefix of `chain`. */
export function firstPrefixBreak(prefix: readonly Pick<ReceiptChainRow, 'sequence' | 'rowHash'>[], chain: readonly Pick<ReceiptChainRow, 'sequence' | 'rowHash'>[]): number | undefined {
  for (const [index, row] of prefix.entries()) {
    const other = chain[index];
    if (other === undefined || other.sequence !== row.sequence || other.rowHash !== row.rowHash) return row.sequence;
  }
  return undefined;
}

/** The trailer line that names a capsule on a commit. */
export function capsuleTrailerLine(capsuleDigest: string): string {
  return `${CAPSULE_TRAILER_KEY}: ${capsuleDigest}`;
}

/** The Git commit flag that writes the trailer line of a capsule. Remit prints the flag and does not run it. */
export function trailerFlagOf(capsuleDigest: string): string {
  return `--trailer "${capsuleTrailerLine(capsuleDigest)}"`;
}

/** The outcomes whose accepted tasks complete. A rejected or stale batch lists tasks that did not complete. */
export const COMPLETING_OUTCOMES: ReadonlySet<string> = new Set(['settled', 'accepted-with-rationale', 'corrective-capsule']);

/**
 * The reason to refuse a chain that settle cannot continue in another store, or undefined.
 * Settle authenticates a held batch and the standing of an accepted task with operation claims.
 * A pull continues those chains when the transferred claims authenticate against the chain rows.
 * A claim that does not authenticate leaves the refusal in place.
 * The check reads the settlements of every capsule version, because a later capsule continues the standing of an earlier one.
 * A chain with no settlement row after the local rows, or with every task of the latest capsule accepted, imports.
 */
export function partialSettlementOf(
  capsuleVersion: number,
  chain: readonly ReceiptChainRow[],
  tasks: readonly string[],
  localRows: number,
  covered: { readonly deviation: boolean; readonly tasks: ReadonlySet<string> } = { deviation: false, tasks: new Set() },
): string | undefined {
  const settlements = chain
    .map((row) => ({ sequence: row.sequence, record: payloadRecordOf(row.payload) }))
    .filter(({ record }) => record.type === 'execution.settled');
  if (!settlements.some(({ sequence }) => sequence > localRows)) return undefined;
  const latest = settlements.at(-1)?.record.data;
  if (latest?.outcome === 'deviation-pending' && covered.deviation !== true) {
    return `The latest settlement holds batch '${String(latest.batchId)}' of capsule ${String(latest.capsuleVersion)} for a decision. Answer it on the machine that settled it, then push again.`;
  }
  const accepted = new Set<string>();
  for (const { record } of settlements) {
    const data = record.data;
    if (data === undefined || typeof data.outcome !== 'string' || !COMPLETING_OUTCOMES.has(data.outcome) || !Array.isArray(data.acceptedTasks)) continue;
    for (const task of data.acceptedTasks) if (typeof task === 'string') accepted.add(task);
  }
  const open = tasks.filter((task) => !accepted.has(task)).sort();
  const uncovered = [...accepted].filter((task) => !covered.tasks.has(task));
  if (uncovered.length > 0 && open.length > 0) {
    return `The workflow has accepted tasks, and capsule ${capsuleVersion} has ${open.length} open task(s): ${open.join(', ')}. Settle them on the machine that settled the others, then push again.`;
  }
  return undefined;
}

/**
 * The reason to refuse a chain row whose payload is not a valid event of the stream, or undefined.
 * A signed chain proves who wrote the rows and not that each row is an event. So pull parses each payload before an import.
 */
export function malformedEventOf(streamId: string, chain: readonly ReceiptChainRow[]): string | undefined {
  for (const row of chain) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch {
      return `The row ${row.sequence} of the ref is not JSON.`;
    }
    const event = WorkflowEventBase.safeParse(parsed);
    if (!event.success) return `The row ${row.sequence} of the ref is not a valid event: ${event.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`;
    if (event.data.streamId !== streamId || event.data.sequence !== row.sequence) {
      return `The row ${row.sequence} of the ref names stream '${event.data.streamId}' and sequence ${event.data.sequence}.`;
    }
  }
  return undefined;
}
