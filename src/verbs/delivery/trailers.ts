/**
 * The capsule trailer of a commit range.
 * Settle and push compare each commit from the capsule base to a head.
 * A commit with no trailer, or a trailer of another capsule, is a gap.
 * Remit does not write the trailer.
 */

import { GitRefError, capsuleTrailersOf, commitsMissingCapsule, resolveCommit } from './git-ref.js';

/** One claimed task whose commit range lacks the capsule trailer. */
export interface TrailerFinding {
  readonly taskId: string;
  readonly code: 'TRAILER_MISSING';
  readonly base: string;
  readonly head: string;
  readonly commits: readonly string[];
  readonly flag: string;
  readonly message: string;
}

/** The words of a trailer gap, including the commits and the exact flag. */
export function trailerMessage(gap: { readonly base: string; readonly head: string; readonly commits: readonly string[]; readonly flag: string }): string {
  return `TRAILER_MISSING: ${gap.commits.length} commit(s) from ${gap.base} to ${gap.head} do not carry ${gap.flag}. Commits: ${gap.commits.join(', ')}.`;
}

/**
 * The gap from `base` to `head` when a commit lacks `expected`, or undefined when every commit carries it.
 * A range that Git cannot read is not a gap.
 */
export function gapOfRange(
  repoRoot: string,
  base: string,
  head: string,
  expected: ReadonlySet<string>,
  flag: string,
): { readonly base: string; readonly head: string; readonly commits: readonly string[]; readonly flag: string } | undefined {
  try {
    const resolved = resolveCommit(repoRoot, head);
    const missing = commitsMissingCapsule(capsuleTrailersOf(repoRoot, base, resolved), expected);
    if (missing.length === 0) return undefined;
    return { base, head: resolved, commits: missing.map((entry) => entry.commit), flag };
  } catch (error) {
    if (error instanceof GitRefError) return undefined;
    throw error;
  }
}
