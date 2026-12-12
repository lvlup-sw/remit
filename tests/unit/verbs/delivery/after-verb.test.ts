/**
 * Prepare and settle push only when the flag or the delivery rule says so.
 * A push failure leaves the verb success flag unchanged.
 * Inspect and doctor report a chain that is ahead of the local Remit ref.
 * @oracle-sources: delivery.push, the local Remit ref, the stored hash chain
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactIdSchema } from '../../../../src/workflow/admission/types.js';
import { encodePreparedBundle } from '../../../../src/contract/capsule/prepared-bundle.js';
import { EventStore } from '../../../../src/events/store.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { handleViewInspect } from '../../../../src/projections/views/lifecycle/inspect.js';
import { deliveryOutgoing } from '../../../../src/verbs/doctor/checks/delivery-outgoing.js';
import type { DoctorProbes } from '../../../../src/verbs/doctor/probes.js';
import { finishDelivery, inspectDelivery, outgoingOf, outgoingWorkflows, pushRequested } from '../../../../src/verbs/delivery/after-verb.js';
import { fixture, prepared } from '../../../helpers/capsule/prepared-authority.js';
import { execFileAsync, isolatedSync } from '../../../../tools/test-helpers/spawn.js';
import { GIT_CONFIG } from '../../../../tools/test-helpers/repo-sandbox.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

/** A store in a temporary directory. */
async function store(): Promise<{ dir: string; events: EventStore; ctx: DispatchContext }> {
  const dir = makeTempDir('after-verb-'); close.push(() => rmrfAsync(dir));
  const events = new EventStore(dir); await events.initialize(); close.push(() => events.close());
  return { dir, events, ctx: { stateDir: dir, eventStore: events, cwd: dir, enableTelemetry: false } as DispatchContext };
}

/** A git repository with a bare origin. */
async function repository(): Promise<string> {
  const root = makeTempDir('after-verb-repo-'); close.push(() => rmrfAsync(root));
  const repo = path.join(root, 'repo'); const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  await execFileAsync('git', ['init', '-q', '--bare', remote]);
  await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', [...GIT_CONFIG, 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: repo });
  await execFileAsync('git', ['remote', 'add', 'origin', remote], { cwd: repo });
  return repo;
}

describe('delivery after a verb', () => {
  /** An infrastructure stream has no delivery ref, so it is never an outgoing workflow. */
  it('OutgoingWorkflows_SkipsInfrastructureStreams', async () => {
    const { dir } = await store();
    const chain = [{ sequence: 1, rowHash: 'a'.repeat(64) }];
    const found = await isolatedSync(() => outgoingWorkflows(dir, { listStreams: () => ['remit-doctor', 'my-feature'], readEventChain: () => chain }));
    expect(found.map((entry) => entry.featureId)).toEqual(['my-feature']);
  });

  /** The flag wins. Without a flag, on-settle pushes only settle and manual pushes neither verb. */
  it('PushRequested_FlagWinsOverTheRule', () => {
    expect(pushRequested('prepare', true, 'manual')).toBe(true);
    expect(pushRequested('settle', false, 'always')).toBe(false);
    expect(pushRequested('prepare', undefined, 'on-settle')).toBe(false);
    expect(pushRequested('settle', undefined, 'on-settle')).toBe(true);
    expect(pushRequested('prepare', undefined, 'manual')).toBe(false);
    expect(pushRequested('settle', undefined, 'always')).toBe(true);
  });

  /** A false flag records skipped and does not push. An absent workflow still leaves the verb success true. */
  it('FinishDelivery_APushFailure_KeepsTheVerbSuccess', async () => {
    const seeded = await store();
    const kept = { success: true as const, data: { streamId: 'feat', outcome: 'settled' } };
    const skipped = await finishDelivery(kept, 'settle', { push: false }, seeded.ctx);
    expect(skipped.success).toBe(true);
    expect(skipped.data).toMatchObject({ outcome: 'settled', delivery: { status: 'skipped', ref: 'refs/remit/feat' } });
    const failed = await finishDelivery(kept, 'settle', { push: true }, seeded.ctx);
    expect(failed.success).toBe(true);
    expect(failed.data).toMatchObject({ outcome: 'settled', delivery: { status: 'failed', code: 'WORKFLOW_NOT_FOUND' } });
    const manual = await finishDelivery(kept, 'prepare', {}, seeded.ctx);
    expect(manual.data).toEqual(kept.data);
  });

  /** on-settle pushes settle and leaves prepare unchanged. A real push then clears the outgoing fact. */
  it('FinishDelivery_OnSettle_PushesAndClearsOutgoing', async () => {
    const repo = await repository();
    fs.writeFileSync(path.join(repo, '.remit.yml'), 'delivery:\n  push: on-settle\n');
    const dir = path.join(repo, 'state');
    const events = new EventStore(dir); await events.initialize(); close.push(() => events.close());
    const bundle = fixture();
    const featureId = bundle.capsule.identity.workflowId;
    const digest = await events.bundleStore.put(encodePreparedBundle(bundle));
    const row = prepared(bundle);
    await events.append(featureId, { type: 'workflow.prepared', schemaVersion: '1.0', timestamp: '2026-12-10T00:00:00.000Z', data: {
      ...row.data, bundleRefs: [{ artifactId: ArtifactIdSchema.parse('run-bundle:prepared'), digest }],
    } });
    const ctx = { stateDir: dir, eventStore: events, cwd: repo, enableTelemetry: false } as DispatchContext;
    const body = { success: true as const, data: { streamId: featureId, outcome: 'prepared' } };
    const preparedOnly = await finishDelivery(body, 'prepare', { repoRoot: repo }, ctx);
    expect(preparedOnly.data).toEqual(body.data);
    expect((await isolatedSync(() => outgoingOf(repo, featureId, events.getReadBackend().readEventChain?.(featureId) ?? []))).outgoing).toBe(true);
    const waiting = await deliveryOutgoing({ eventStore: events, repoRoot: repo } as DoctorProbes, new AbortController().signal);
    expect(waiting.status).toBe('Warning');
    expect(waiting.message).toContain(featureId);
    const settled = await finishDelivery(body, 'settle', { repoRoot: repo }, ctx);
    expect(settled.success).toBe(true);
    expect(settled.data).toMatchObject({ outcome: 'prepared', delivery: { status: 'pushed', ref: `refs/remit/${featureId}` } });
    expect((await isolatedSync(() => outgoingOf(repo, featureId, events.getReadBackend().readEventChain?.(featureId) ?? []))).outgoing).toBe(false);
    const viewed = await handleViewInspect({ featureId }, { ...ctx, cwd: repo });
    const inspected = await isolatedSync(() => inspectDelivery(viewed, { featureId }, { ...ctx, cwd: repo }));
    expect(inspected.data).toMatchObject({ delivery: { outgoing: false, featureId } });
    const doctor = await deliveryOutgoing({ eventStore: events, repoRoot: repo } as DoctorProbes, new AbortController().signal);
    expect(doctor).toMatchObject({ name: 'delivery-outgoing', status: 'Pass' });
  });
});
