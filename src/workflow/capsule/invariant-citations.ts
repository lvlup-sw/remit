/**
 * The invariant ids that a capsule cites: the ids of its authority invariants and of its invariant policy rules.
 * The capsule read lists them, and the envelope search matches them.
 */

import type { RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';

/** The sorted, unique invariant ids that a capsule cites. An empty id is not a citation, so the list leaves it out. */
export function capsuleInvariantIds(capsule: RemitCapsuleV1): string[] {
  return [...new Set([
    ...capsule.authority.invariants.flatMap((statement) => (statement.id === undefined || statement.id === '' ? [] : [statement.id])),
    ...(capsule.settlementContract.invariantPolicy?.rules.map((rule) => rule.id).filter((id) => id !== '') ?? []),
  ])].sort();
}

/** The trailer line that each commit of a feature carries to name its capsule. */
export function capsuleTrailerLine(capsuleDigest: string): string {
  return `Remit-Capsule: ${capsuleDigest}`;
}

/** The Git commit flag that writes the trailer line of a capsule. Remit prints the flag and does not run it. */
export function trailerFlagOf(capsuleDigest: string): string {
  return `--trailer "${capsuleTrailerLine(capsuleDigest)}"`;
}
