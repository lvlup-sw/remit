/**
 * These tests cover the parts that decide a pull refusal. The parts are the bundle digests, the prefix check and the trailer reader.
 * They also cover a push over a remote ref that moved. The Git cases run on a temporary repository.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitRefError, capsuleTrailersOf, fetchRemitRef, pushRemitRef, readRefFile, remitRefOf, writeRefCommit } from '../../../../src/verbs/delivery/git-ref.js';
import { bundleDigestsOf, firstPrefixBreak, partialSettlementOf, sha256Hex } from '../../../../src/verbs/delivery/ref-content.js';
import { execFileAsync, isolatedSync } from '../../../../tools/test-helpers/spawn.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

const GIT_IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

/** Runs git and returns the trimmed stdout. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd, env: { ...process.env, ...GIT_IDENTITY } })).trim();
}

/** A repository with one commit and a bare remote named origin. */
async function repository(): Promise<{ repo: string; remote: string }> {
  const root = makeTempDir('delivery-ref-'); close.push(() => rmrfAsync(root));
  const repo = path.join(root, 'repo'); const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  await git(root, 'init', '-q', '--bare', remote);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(repo, 'remote', 'add', 'origin', remote);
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
  it('Trailers_AreReadPerCommit', async () => {
    const { repo } = await repository();
    const base = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'commit', '-q', '--allow-empty', '-m', `one\n\nRemit-Capsule: ${D1}`);
    await git(repo, 'commit', '-q', '--allow-empty', '-m', 'two with none');
    expect((await isolatedSync(() => capsuleTrailersOf(repo, base, 'HEAD'))).map((entry) => entry.capsuleDigests)).toEqual([[D1], []]);
  });

  /** A ref commit holds its files, and a push over a remote that moved past the fetch refuses REF_DIVERGED. */
  it('Push_OverMovedRemote_RefusesDiverged', async () => {
    const { repo } = await repository();
    expect(await isolatedSync(() => fetchRemitRef(repo, 'origin', 'feat'))).toBeUndefined();
    const bytes = Buffer.from('{"x":1}\n');
    const files = [{ path: 'receipt.json', bytes }, { path: `bundles/${sha256Hex(bytes)}`, bytes }];
    const first = await isolatedSync(() => writeRefCommit(repo, files, undefined, 'first', '2026-12-10T00:00:00.000Z'));
    expect(await isolatedSync(() => writeRefCommit(repo, files, undefined, 'first', '2026-12-10T00:00:00.000Z'))).toBe(first);
    await isolatedSync(() => pushRemitRef(repo, 'origin', 'feat', first));
    expect(await isolatedSync(() => fetchRemitRef(repo, 'origin', 'feat'))).toBe(first);
    expect((await isolatedSync(() => readRefFile(repo, first, 'receipt.json')))?.equals(bytes)).toBe(true);
    expect(await isolatedSync(() => readRefFile(repo, first, 'missing.json'))).toBeUndefined();
    const second = await isolatedSync(() => writeRefCommit(repo, [{ path: 'receipt.json', bytes: Buffer.from('2') }], first, 'second', '2026-12-10T00:00:01.000Z'));
    await isolatedSync(() => pushRemitRef(repo, 'origin', 'feat', second));
    const sibling = await isolatedSync(() => writeRefCommit(repo, [{ path: 'receipt.json', bytes: Buffer.from('3') }], first, 'sibling', '2026-12-10T00:00:02.000Z'));
    await expect(isolatedSync(() => pushRemitRef(repo, 'origin', 'feat', sibling))).rejects.toThrow(GitRefError);
    expect(await git(repo, 'rev-parse', remitRefOf('feat'))).toBe(second);
  });

  /** A fetch that does not move the ref adds the commit and leaves the local ref where it was. */
  it('Fetch_WithoutMoveRef_LeavesTheLocalRef', async () => {
    const { repo } = await repository();
    const bytes = Buffer.from('1');
    const first = await isolatedSync(() => writeRefCommit(repo, [{ path: 'receipt.json', bytes }], undefined, 'first', '2026-12-10T00:00:00.000Z'));
    await isolatedSync(() => pushRemitRef(repo, 'origin', 'feat', first));
    const second = await isolatedSync(() => writeRefCommit(repo, [{ path: 'receipt.json', bytes: Buffer.from('2') }], first, 'second', '2026-12-10T00:00:01.000Z'));
    await git(repo, 'push', '-q', 'origin', `${second}:${remitRefOf('feat')}`);
    expect(await isolatedSync(() => fetchRemitRef(repo, 'origin', 'feat', { moveRef: false }))).toBe(second);
    expect(await git(repo, 'rev-parse', remitRefOf('feat'))).toBe(first);
    expect(await isolatedSync(() => fetchRemitRef(repo, 'origin', 'feat'))).toBe(second);
    expect(await git(repo, 'rev-parse', remitRefOf('feat'))).toBe(second);
  });

  /** A repository selection in the environment does not redirect Git away from repoRoot. */
  it('Git_WithGitDirInTheEnvironment_StillUsesRepoRoot', async () => {
    const { repo } = await repository();
    const other = await repository();
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = `${other.repo}/.git`;
    let commit: string;
    try {
      commit = await isolatedSync(() => writeRefCommit(repo, [{ path: 'receipt.json', bytes: Buffer.from('x') }], undefined, 'm', '2026-12-10T00:00:00.000Z'));
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
    }
    expect(await git(repo, 'cat-file', '-t', commit)).toBe('commit');
    await expect(git(other.repo, 'cat-file', '-t', commit)).rejects.toThrow();
  });

  /** A held batch, or accepted tasks with open siblings, refuses. A full acceptance, a local settlement or no settlement imports. */
  it('PartialSettlement_HeldOrPartlyAccepted_Refuses', () => {
    const row = (sequence: number, record: Record<string, unknown>) => ({ sequence, payload: JSON.stringify({ ...record, sequence }), rowHash: D1 });
    const settled = (sequence: number, outcome: string, acceptedTasks: string[]) =>
      row(sequence, { type: 'execution.settled', data: { capsuleVersion: 1, batchId: `b${sequence}`, outcome, acceptedTasks } });
    const prepared = row(1, { type: 'workflow.prepared', data: { capsuleVersion: 1 } });
    const tasks = ['t1', 't2'];
    expect(partialSettlementOf(1, [prepared], tasks, 0)).toBeUndefined();
    expect(partialSettlementOf(1, [prepared, settled(2, 'deviation-pending', [])], tasks, 0)).toContain('holds batch');
    expect(partialSettlementOf(1, [prepared, settled(2, 'corrective-capsule', ['t1'])], tasks, 0)).toContain('t2');
    expect(partialSettlementOf(1, [prepared, settled(2, 'rejected', ['t1'])], tasks, 0)).toBeUndefined();
    expect(partialSettlementOf(1, [prepared, settled(2, 'corrective-capsule', ['t1']), settled(3, 'settled', ['t2'])], tasks, 0)).toBeUndefined();
    expect(partialSettlementOf(1, [prepared, settled(2, 'corrective-capsule', ['t1'])], tasks, 2)).toBeUndefined();
  });
});
