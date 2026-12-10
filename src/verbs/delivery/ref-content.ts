/**
 * The content of a workflow ref: the signed receipt and every run bundle that a row of its chain references.
 * Push writes this content, and pull reads and checks it. The layout is `receipt.json` and `bundles/<sha256>`.
 */

import { createHash } from 'node:crypto';
import { BUNDLE_REF_FIELD, BundleRefV1Schema } from '../../events/bundle/digest-references.js';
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
