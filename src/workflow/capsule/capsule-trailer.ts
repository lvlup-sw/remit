/**
 * The capsule trailer that each commit of a feature carries, and the Git flag that writes it.
 * Remit prints the flag. It never runs the flag and writes no trailer of its own.
 * This module is the one place that names the flag, and the Git census holds it to that.
 */

/** The trailer key that names the capsule of a commit. */
export const CAPSULE_TRAILER_KEY = 'Remit-Capsule';

/** The pattern of one trailer flag that `trailerFlagOf` prints. */
export const TRAILER_FLAG_PATTERN = /^--trailer "Remit-Capsule: [a-f0-9]{64}"$/u;

/** The trailer line that each commit of a feature carries to name its capsule. */
export function capsuleTrailerLine(capsuleDigest: string): string {
  return `${CAPSULE_TRAILER_KEY}: ${capsuleDigest}`;
}

/** The Git commit flag that writes the trailer line of a capsule. Remit prints the flag and does not run it. */
export function trailerFlagOf(capsuleDigest: string): string {
  return `--trailer "${capsuleTrailerLine(capsuleDigest)}"`;
}
