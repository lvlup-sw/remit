/**
 * Removes the scratch directories that earlier vitest runs left behind.
 *
 * Tests must not delete a directory tree themselves (#2027). Setup files
 * must not import the temp-dir helper, because it loads storage
 * modules before a test file can mock them. This module imports only
 * `node:fs` and `node:path`, so a setup file can use it.
 */
import fs from 'node:fs';
import path from 'node:path';

/** A run's scratch name after its prefix: `<host pid>` or `<host pid>-<run id>`. */
const RUN_SUFFIX = /^([1-9]\d*)(?:-[A-Za-z0-9]+)?$/;

/**
 * Removes scratch directories for dead hosts and older runs of this host.
 * Retains `keep` and names outside the scratch prefix. Returns the removed
 * names. The next run retries incomplete removals.
 */
export function sweepOrphanScratchDirs(
  tmp: string,
  prefix: string,
  keep: string,
  hostPid: number,
  isAlive: (pid: number) => boolean,
): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(tmp);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || entry === keep) continue;
    const match = RUN_SUFFIX.exec(entry.slice(prefix.length));
    if (match?.[1] === undefined) continue;
    const pid = Number.parseInt(match[1], 10);
    if (pid !== hostPid && isAlive(pid)) continue;
    try {
      fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
      removed.push(entry);
    } catch {
      continue;
    }
  }
  return removed;
}
