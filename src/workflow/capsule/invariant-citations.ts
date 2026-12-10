/**
 * The invariant ids that a capsule cites: the ids of its authority invariants and of its invariant policy rules.
 * The capsule read lists them, and the envelope search matches them.
 */

import type { RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';

/** The sorted, unique invariant ids that a capsule cites. */
export function capsuleInvariantIds(capsule: RemitCapsuleV1): string[] {
  return [...new Set([
    ...capsule.authority.invariants.flatMap((statement) => (statement.id === undefined ? [] : [statement.id])),
    ...(capsule.settlementContract.invariantPolicy?.rules.map((rule) => rule.id) ?? []),
  ])].sort();
}

/** The trailer line that each commit of a feature carries to name its capsule. */
export function capsuleTrailerLine(capsuleDigest: string): string {
  return `Remit-Capsule: ${capsuleDigest}`;
}
