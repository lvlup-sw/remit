/**
 * Push compares the capsule trailer before it writes the ref.
 * A commit with no trailer, or a trailer of another capsule, refuses and moves no ref.
 * The success names the Git flag that writes the trailer.
 * @oracle-sources: authored commits, the prepared capsule base, the signed push receipt
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactIdSchema } from '../../../../src/workflow/admission/types.js';
import { capsuleDigest } from '../../../../src/contract/capsule/capsule-digest.js';
import { encodePreparedBundle, type PreparedBundleV1 } from '../../../../src/contract/capsule/prepared-bundle.js';
import { EventStore } from '../../../../src/events/store.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { handlePush } from '../../../../src/verbs/delivery/push.js';
import { gapOfRange, trailerMessage } from '../../../../src/verbs/delivery/trailers.js';
import { trailerFlagOf } from '../../../../src/workflow/capsule/capsule-trailer.js';
import { fixture, prepared } from '../../../helpers/capsule/prepared-authority.js';
import { execFileAsync, isolatedSync } from '../../../../tools/test-helpers/spawn.js';
import { GIT_CONFIG } from '../../../../tools/test-helpers/repo-sandbox.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const TIME = '2026-12-10T00:00:00.000Z';
const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

/** Runs git and returns the trimmed stdout. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', [...GIT_CONFIG, ...args], { cwd })).trim();
}

/** A capsule whose tasks fork from `base`. */
function withBase(bundle: PreparedBundleV1, base: string): PreparedBundleV1 {
  const terms = bundle.capsule.settlementContract.taskVerification ?? {};
  const taskVerification = Object.fromEntries(Object.entries(terms).map(([id, term]) => [id, { ...term, baseCommit: base }]));
  return { ...bundle, capsule: { ...bundle.capsule, settlementContract: { ...bundle.capsule.settlementContract, taskVerification } } };
}

/** A store whose capsule base is the parent of `head`. `trailer` writes the capsule trailer on that commit. */
async function seeded(trailer: boolean): Promise<{ repo: string; ctx: DispatchContext; featureId: string; head: string; flag: string }> {
  const root = makeTempDir('trailer-flag-'); close.push(() => rmrfAsync(root));
  const repo = path.join(root, 'repo'); const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  await git(root, 'init', '-q', '--bare', remote);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'remote', 'add', 'origin', remote);
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = await git(repo, 'rev-parse', 'HEAD');
  const bundle = withBase(fixture(), base);
  const digest = capsuleDigest(bundle.capsule);
  const message = trailer ? `child\n\nRemit-Capsule: ${digest}` : 'child';
  await git(repo, 'commit', '-q', '--allow-empty', '-m', message);
  const head = await git(repo, 'rev-parse', 'HEAD');
  const state = path.join(repo, 'state');
  const events = new EventStore(state); await events.initialize(); close.push(() => events.close());
  const stored = await events.bundleStore.put(encodePreparedBundle(bundle));
  const row = prepared(bundle);
  const featureId = bundle.capsule.identity.workflowId;
  await events.append(featureId, { type: 'workflow.prepared', schemaVersion: '1.0', timestamp: TIME, data: {
    ...row.data, capsuleDigest: digest, bundleRefs: [{ artifactId: ArtifactIdSchema.parse('run-bundle:prepared'), digest: stored }],
  } });
  return { repo, featureId, head, flag: trailerFlagOf(digest), ctx: { stateDir: state, eventStore: events, cwd: repo, enableTelemetry: false } as DispatchContext };
}

describe('capsule trailer flag', () => {
  /** A range that Git cannot read is no clean range. It gives a gap with no commits, and its message says the trailers are unchecked. */
  it('GapOfRange_AnUnreadableRange_IsNoCleanRange', async () => {
    const dir = makeTempDir('trailer-unreadable-'); close.push(() => rmrfAsync(dir));
    const gap = await isolatedSync(() => gapOfRange(dir, 'a'.repeat(40), 'b'.repeat(40), new Set(['c'.repeat(64)]), 'flag'));
    expect(gap).toMatchObject({ unreadable: true, commits: [] });
    if (gap !== undefined) expect(trailerMessage(gap)).toContain('unchecked');
  });

  /** A head whose commit has no trailer refuses before any ref is written. */
  it('PushHead_ACommitWithoutTheTrailer_WritesNoRef', async () => {
    const seededRepo = await seeded(false);
    const result = await handlePush({ featureId: seededRepo.featureId, repoRoot: seededRepo.repo, remote: 'origin', head: seededRepo.head }, seededRepo.ctx);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('TRAILER_MISMATCH');
    expect(result.error.details).toMatchObject({ commits: [seededRepo.head], flag: seededRepo.flag });
    await expect(git(seededRepo.repo, 'rev-parse', '--verify', `refs/remit/${seededRepo.featureId}`)).rejects.toThrow();
  });

  /** A head that carries the trailer is pushed, and the result names the flag. */
  it('PushHead_ACommitWithTheTrailer_PushesAndNamesTheFlag', async () => {
    const seededRepo = await seeded(true);
    const result = await handlePush({ featureId: seededRepo.featureId, repoRoot: seededRepo.repo, remote: 'origin', head: seededRepo.head }, seededRepo.ctx);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ pushed: true, trailerFlag: seededRepo.flag, trailer: seededRepo.flag.slice('--trailer "'.length, -1) });
    expect(await git(seededRepo.repo, 'rev-parse', '--verify', `refs/remit/${seededRepo.featureId}`)).toMatch(/^[0-9a-f]{40}$/);
  });
});
