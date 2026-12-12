/**
 * A leased delete removes the Remit ref and leaves the event store in place.
 * Unpushed local rows refuse the delete unless discard is set.
 * A diverged chain names the fork and three ways to continue, and it does not merge.
 * @oracle-sources: authored event rows, the remote Remit ref, the local ref
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactIdSchema } from '../../../../src/workflow/admission/types.js';
import { encodePreparedBundle } from '../../../../src/contract/capsule/prepared-bundle.js';
import { EventStore } from '../../../../src/events/store.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { handlePush } from '../../../../src/verbs/delivery/push.js';
import { deepenForPrepare, deleteRemitRef, GitRefError } from '../../../../src/verbs/delivery/git-ref.js';
import { divergenceFacts } from '../../../../src/verbs/delivery/ref-content.js';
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

/** A store, a repository and one prepared workflow pushed to origin. */
async function pushed(): Promise<{ repo: string; events: EventStore; ctx: DispatchContext; featureId: string }> {
  const root = makeTempDir('delete-ref-'); close.push(() => rmrfAsync(root));
  const repo = path.join(root, 'repo'); const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  await git(root, 'init', '-q', '--bare', remote);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'remote', 'add', 'origin', remote);
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const state = path.join(repo, 'state');
  const events = new EventStore(state); await events.initialize(); close.push(() => events.close());
  const bundle = fixture();
  const featureId = bundle.capsule.identity.workflowId;
  const digest = await events.bundleStore.put(encodePreparedBundle(bundle));
  const row = prepared(bundle);
  await events.append(featureId, { type: 'workflow.prepared', schemaVersion: '1.0', timestamp: TIME, data: {
    ...row.data, bundleRefs: [{ artifactId: ArtifactIdSchema.parse('run-bundle:prepared'), digest }],
  } });
  const ctx = { stateDir: state, eventStore: events, cwd: repo, enableTelemetry: false } as DispatchContext;
  const result = await handlePush({ featureId, repoRoot: repo, remote: 'origin' }, ctx);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return { repo, events, ctx, featureId };
}

describe('leased delete', () => {
  /** No remote ref is an absence, and the store is unchanged. */
  it('Delete_NoRemoteRef_RefusesNotFound', async () => {
    const seeded = await pushed();
    await git(seeded.repo, 'push', '--quiet', 'origin', `:refs/remit/${seeded.featureId}`);
    await git(seeded.repo, 'update-ref', '-d', `refs/remit/${seeded.featureId}`);
    const result = await handlePush({ featureId: seeded.featureId, repoRoot: seeded.repo, remote: 'origin', delete: true }, seeded.ctx);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('REF_NOT_FOUND');
    expect(seeded.events.getReadBackend().readEventChain?.(seeded.featureId)?.length).toBeGreaterThan(0);
  });

  /** A store with no row of the workflow still deletes the remote ref. It needs no receipt and no bundle. */
  it('Delete_FromAnEmptyStore_RemovesTheRef', async () => {
    const seeded = await pushed();
    const state = makeTempDir('delete-ref-empty-'); close.push(() => rmrfAsync(state));
    const events = new EventStore(state); await events.initialize(); close.push(() => events.close());
    const ctx = { stateDir: state, eventStore: events, cwd: seeded.repo, enableTelemetry: false } as DispatchContext;
    const result = await handlePush({ featureId: seeded.featureId, repoRoot: seeded.repo, remote: 'origin', delete: true }, ctx);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ deleted: true, workflowExists: false });
    expect(await git(seeded.repo, 'ls-remote', 'origin', `refs/remit/${seeded.featureId}`)).toBe('');
  });

  /** A local row the remote receipt does not hold blocks the delete. */
  it('Delete_UnpushedLocalRows_RefusesAhead', async () => {
    const seeded = await pushed();
    await seeded.events.append(seeded.featureId, { type: 'workflow.started', schemaVersion: '1.0', timestamp: TIME, data: { featureId: seeded.featureId, workflowType: 'feature' } });
    const result = await handlePush({ featureId: seeded.featureId, repoRoot: seeded.repo, remote: 'origin', delete: true }, seeded.ctx);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe('REF_AHEAD_LOCAL');
    expect(result.error.details).toMatchObject({ localOnly: 1, nextSteps: expect.any(Array) });
    expect(await git(seeded.repo, 'ls-remote', 'origin', `refs/remit/${seeded.featureId}`)).toContain(`refs/remit/${seeded.featureId}`);
  });

  /** Discard removes the remote ref and the local ref, and the stream stays. */
  it('Delete_DiscardUnpushed_RemovesTheRefAndKeepsTheStream', async () => {
    const seeded = await pushed();
    await seeded.events.append(seeded.featureId, { type: 'workflow.started', schemaVersion: '1.0', timestamp: TIME, data: { featureId: seeded.featureId, workflowType: 'feature' } });
    const before = seeded.events.getReadBackend().readEventChain?.(seeded.featureId)?.length ?? 0;
    const result = await handlePush({ featureId: seeded.featureId, repoRoot: seeded.repo, remote: 'origin', delete: true, discardUnpushed: true }, seeded.ctx);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ deleted: true, dryRun: false });
    expect(await git(seeded.repo, 'ls-remote', 'origin', `refs/remit/${seeded.featureId}`)).toBe('');
    await expect(git(seeded.repo, 'rev-parse', '--verify', `refs/remit/${seeded.featureId}`)).rejects.toThrow();
    expect(seeded.events.getReadBackend().readEventChain?.(seeded.featureId)?.length).toBe(before);
  });

  /** A dry run names the commit and moves no ref. */
  it('Delete_DryRun_ReportsTheCommitAndMovesNothing', async () => {
    const seeded = await pushed();
    const before = await git(seeded.repo, 'rev-parse', `refs/remit/${seeded.featureId}`);
    const result = await handlePush({ featureId: seeded.featureId, repoRoot: seeded.repo, remote: 'origin', delete: true, dryRun: true }, seeded.ctx);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({ deleted: false, dryRun: true, commit: before });
    expect(await git(seeded.repo, 'rev-parse', `refs/remit/${seeded.featureId}`)).toBe(before);
    expect(await git(seeded.repo, 'ls-remote', 'origin', `refs/remit/${seeded.featureId}`)).toContain(before);
  });

  /** A lease that names another commit refuses and leaves the ref. */
  it('Delete_StaleLease_RefusesMoved', async () => {
    const seeded = await pushed();
    const kept = await git(seeded.repo, 'rev-parse', `refs/remit/${seeded.featureId}`);
    await git(seeded.repo, 'commit', '-q', '--allow-empty', '-m', 'other');
    const other = await git(seeded.repo, 'rev-parse', 'HEAD');
    let caught: unknown;
    try {
      await isolatedSync(() => deleteRemitRef(seeded.repo, 'origin', seeded.featureId, other));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitRefError);
    if (caught instanceof GitRefError) expect(caught.code).toBe('REF_MOVED');
    expect(await git(seeded.repo, 'rev-parse', `refs/remit/${seeded.featureId}`)).toBe(kept);
  });

  /** The refusal names the fork, both heads, the signer and three next steps. */
  it('Divergence_NamesTheForkAndThreeNextSteps', () => {
    const local = [{ sequence: 1, rowHash: 'a' }, { sequence: 2, rowHash: 'b' }];
    const remote = [{ sequence: 1, rowHash: 'a' }, { sequence: 2, rowHash: 'c' }];
    const facts = divergenceFacts('feat', local, remote, 'signer');
    expect(facts).toMatchObject({
      forkSequence: 2, localOnly: 1, remoteOnly: 1, signerKeyId: 'signer',
      localHead: { sequence: 2, rowHash: 'b' }, remoteHead: { sequence: 2, rowHash: 'c' },
    });
    expect(facts.nextSteps).toHaveLength(3);
    expect(facts.nextSteps[0]).toContain('remit export -f feat');
    expect(facts.nextSteps[1]).toContain('remit push -f feat --delete --discard-unpushed');
    expect(facts.nextSteps[2]).toContain('Prepare a new feature id');
  });
});

it('fetches missing history without moving a shallow checkout', async () => {
  const root = makeTempDir('shallow-');
  close.push(() => rmrfAsync(root));
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(root, 'commit', '-q', '--allow-empty', '-m', 'tip');
  const checkout = path.join(root, 'clone');
  await git(root, 'clone', '-q', '--depth=1', '--no-local', root, checkout);
  const head = await git(checkout, 'rev-parse', 'HEAD');
  expect(await git(checkout, 'rev-parse', '--is-shallow-repository')).toBe('true');
  await isolatedSync(() => deepenForPrepare(checkout));
  expect(await git(checkout, 'rev-parse', '--is-shallow-repository')).toBe('false');
  expect(await git(checkout, 'rev-parse', 'HEAD')).toBe(head);
});
