/**
 * These tests cover the parts that decide a pull refusal. The parts are the bundle digests, the prefix check and the trailer reader.
 * They also cover a push over a remote ref that moved. The Git cases run on a temporary repository.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitRefError, capsuleTrailersOf, fetchRemitRef, pushRemitRef, readRefFile, remitRefOf, writeRefCommit } from '../../../../src/verbs/delivery/git-ref.js';
import { bundleDigestsOf, firstPrefixBreak, sha256Hex } from '../../../../src/verbs/delivery/ref-content.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

/** Runs git and returns the trimmed stdout. */
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repository with one commit and a bare remote named origin. */
function repository(): { repo: string; remote: string } {
  const root = makeTempDir('delivery-ref-'); close.push(() => rmrfAsync(root));
  const repo = path.join(root, 'repo'); const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  git(root, 'init', '-q', '--bare', remote);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  return { repo, remote };
}

const D1 = 'a'.repeat(64);
const D2 = 'b'.repeat(64);

describe('delivery refusal inputs', () => {
  /** Bundle digests come from bundleRefs of any row, once each, sorted. Malformed references are left out. */
  it('BundleDigests_AreUniqueAndSorted', () => {
    const payload = (refs: unknown): string => JSON.stringify({ type: 'x', data: { bundleRefs: refs } });
    const ref = (value: string) => ({ artifactId: 'run-bundle:x', digest: { algorithm: 'sha256', value } });
    expect(bundleDigestsOf([
      { sequence: 1, payload: payload([ref(D2)]), rowHash: D1 },
      { sequence: 2, payload: payload([ref(D1), ref(D2), { digest: 'bad' }]), rowHash: D1 },
      { sequence: 3, payload: '{"type":"y"}', rowHash: D1 },
    ])).toEqual([D1, D2]);
  });

  /** A shorter equal chain is a prefix. A changed hash or a longer chain breaks at the first differing sequence. */
  it('PrefixBreak_NamesTheFirstDifferingRow', () => {
    const chain = [{ sequence: 1, rowHash: D1 }, { sequence: 2, rowHash: D2 }];
    expect(firstPrefixBreak(chain.slice(0, 1), chain)).toBeUndefined();
    expect(firstPrefixBreak(chain, chain)).toBeUndefined();
    expect(firstPrefixBreak([{ sequence: 1, rowHash: D1 }, { sequence: 2, rowHash: D1 }], chain)).toBe(2);
    expect(firstPrefixBreak([...chain, { sequence: 3, rowHash: D1 }], chain)).toBe(3);
  });

  /** The trailer reader gives each non-merge commit after the base with its capsule digests, oldest first. */
  it('Trailers_AreReadPerCommit', () => {
    const { repo } = repository();
    const base = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'commit', '-q', '--allow-empty', '-m', `one\n\nRemit-Capsule: ${D1}`);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'two with none');
    expect(capsuleTrailersOf(repo, base, 'HEAD').map((entry) => entry.capsuleDigests)).toEqual([[D1], []]);
  });

  /** A ref commit holds its files, and a push over a remote that moved past the fetch refuses REF_DIVERGED. */
  it('Push_OverMovedRemote_RefusesDiverged', () => {
    const { repo } = repository();
    expect(fetchRemitRef(repo, 'origin', 'feat')).toBeUndefined();
    const bytes = Buffer.from('{"x":1}\n');
    const first = writeRefCommit(repo, [{ path: 'receipt.json', bytes }, { path: `bundles/${sha256Hex(bytes)}`, bytes }], undefined, 'first', '2026-12-10T00:00:00.000Z');
    expect(writeRefCommit(repo, [{ path: 'receipt.json', bytes }, { path: `bundles/${sha256Hex(bytes)}`, bytes }], undefined, 'first', '2026-12-10T00:00:00.000Z')).toBe(first);
    pushRemitRef(repo, 'origin', 'feat', first);
    expect(fetchRemitRef(repo, 'origin', 'feat')).toBe(first);
    expect(readRefFile(repo, first, 'receipt.json')?.equals(bytes)).toBe(true);
    expect(readRefFile(repo, first, 'missing.json')).toBeUndefined();
    const second = writeRefCommit(repo, [{ path: 'receipt.json', bytes: Buffer.from('2') }], first, 'second', '2026-12-10T00:00:01.000Z');
    pushRemitRef(repo, 'origin', 'feat', second);
    const sibling = writeRefCommit(repo, [{ path: 'receipt.json', bytes: Buffer.from('3') }], first, 'sibling', '2026-12-10T00:00:02.000Z');
    expect(() => pushRemitRef(repo, 'origin', 'feat', sibling)).toThrow(GitRefError);
    expect(git(repo, 'rev-parse', remitRefOf('feat'))).toBe(second);
  });
});
