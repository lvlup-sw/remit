/**
 * A pull imports operation claims and segment inputs when they match the chain.
 * A claim that does not match returns PARTIAL_SETTLEMENT and writes no row.
 * The second pull of a settled workflow keeps the claim the first pull imported.
 * @oracle-sources: authored settlement rows, decide-once claims, segment input bindings
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactIdSchema } from '../../../../src/workflow/admission/types.js';
import { encodePreparedBundle, type PreparedBundleV1 } from '../../../../src/contract/capsule/prepared-bundle.js';
import { EventStore } from '../../../../src/events/store.js';
import { ExecutionSettledData } from '../../../../src/events/schemas.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import type { ToolResult } from '../../../../src/format.js';
import { SegmentInputBindingV1Schema } from '../../../../src/verbs/execute/run-bundle.js';
import { encodeSettlementBundle } from '../../../../src/verbs/settle/settlement-bundle.js';
import { settlementClaimKey, verificationOperationId } from '../../../../src/verbs/settle/settlement-reads.js';
import { handlePull } from '../../../../src/verbs/delivery/pull.js';
import { handlePush, receiptOfRef } from '../../../../src/verbs/delivery/push.js';
import { pushRemitRef, readRefFile, writeRefCommit, type RefFile } from '../../../../src/verbs/delivery/git-ref.js';
import { bundleDigestsOf, bundlePathOf, RECEIPT_FILE } from '../../../../src/verbs/delivery/ref-content.js';
import { CLAIMS_FILE } from '../../../../src/verbs/delivery/claims.js';
import { fixture, prepared } from '../../../helpers/capsule/prepared-authority.js';
import { task, textOf } from '../../../helpers/capsule/settlement-fixture.js';
import { execFileAsync, isolatedSync } from '../../../../tools/test-helpers/spawn.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const TIME = '2026-12-10T00:00:00.000Z';
const close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

/** Runs git and returns the trimmed stdout. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd })).trim();
}

/** A repository with one commit and a bare remote named origin. */
async function repository(): Promise<string> {
  const root = makeTempDir('claim-handoff-'); close.push(() => rmrfAsync(root));
  const repo = path.join(root, 'repo'); const remote = path.join(root, 'remote.git');
  fs.mkdirSync(repo);
  await git(root, 'init', '-q', '--bare', remote);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  await git(repo, 'remote', 'add', 'origin', remote);
  return repo;
}

/** One store and the prepared bundle of its workflow. */
async function source(text?: string): Promise<{ repo: string; events: EventStore; featureId: string; bundle: PreparedBundleV1 }> {
  const repo = await repository();
  const state = path.join(repo, 'state');
  const events = new EventStore(state); await events.initialize(); close.push(() => events.close());
  const bundle = text === undefined ? fixture() : fixture(text);
  const featureId = bundle.capsule.identity.workflowId;
  const digest = await events.bundleStore.put(encodePreparedBundle(bundle));
  const row = prepared(bundle);
  await events.append(featureId, { type: 'workflow.prepared', schemaVersion: '1.0', timestamp: TIME, data: {
    ...row.data, bundleRefs: [{ artifactId: ArtifactIdSchema.parse('run-bundle:prepared'), digest }],
  } });
  return { repo, events, featureId, bundle };
}

/** Records one settlement and its claim. The claim members are the settlement row. */
async function settle(events: EventStore, featureId: string, bundle: PreparedBundleV1, outcome: 'deviation-pending' | 'settled', acceptedTasks: readonly string[]): Promise<string> {
  const batchId = outcome === 'deviation-pending' ? 'held' : 'accepted';
  const identity = { ...bundle.capsule.identity, batchId };
  const operationId = settlementClaimKey(featureId, identity);
  const requestDigest = `sha256:${'c'.repeat(64)}`;
  const document = {
    bundleVersion: '1.0' as const, kind: 'settlement-adjudication' as const, operationId, streamId: featureId, requestDigest,
    capsule: identity, outcome, acceptedTasks: [...acceptedTasks], findings: [], claims: [], deviations: [],
    adjudicated: { claims: 0, requiredResults: acceptedTasks.length, fields: 0, evidence: 0, deviations: 0, verification: 0 },
    settledAt: TIME,
  };
  const digest = await events.bundleStore.put(encodeSettlementBundle(document));
  const bundleRefs = [{ artifactId: ArtifactIdSchema.parse('run-bundle:settlement'), digest }];
  const census = { claims: 0, requiredResults: acceptedTasks.length, fields: 0, evidence: 0, deviations: 0, verification: 0 };
  await events.getAppender().decideOnce(operationId, requestDigest, () => ({
    streamId: featureId,
    events: [{ type: 'execution.settled', timestamp: TIME, schemaVersion: '1.0', data: ExecutionSettledData.parse({
      operationId, workflowId: featureId, capsuleVersion: identity.capsuleVersion, definitionVersion: identity.definitionVersion,
      batchId, outcome, acceptedTasks: [...acceptedTasks], findingCounts: [], adjudicated: census, requestDigest, bundleRefs,
    }) }],
    result: { operationId, streamId: featureId, outcome, acceptedTasks: [...acceptedTasks], requestDigest },
  }));
  return operationId;
}

/** Records the verification claim and segment input of one accepted task. */
async function segment(events: EventStore, featureId: string, bundle: PreparedBundleV1, taskId: string): Promise<string> {
  const operationId = verificationOperationId(settlementClaimKey(featureId, { ...bundle.capsule.identity, batchId: 'accepted' }), taskId);
  const requestDigest = `sha256:${'d'.repeat(64)}`;
  const payload = JSON.stringify(SegmentInputBindingV1Schema.parse({
    namespace: 'remit.segment-input.v1', bindingVersion: '1', operationId, streamId: featureId,
    callerDigest: { algorithm: 'sha256', value: 'd'.repeat(64) },
    inputDigest: { algorithm: 'sha256', value: 'd'.repeat(64) },
    inputRef: { artifactId: ArtifactIdSchema.parse('run-bundle:segment-input'), digest: { algorithm: 'sha256', value: 'd'.repeat(64) } },
  }));
  events.getAppender().ensureSqliteBackendSync().bindSegmentInput(operationId, payload);
  await events.getAppender().decideOnce(operationId, requestDigest, () => ({
    streamId: featureId,
    events: [{ type: 'orchestrate.intent_executed', timestamp: TIME, schemaVersion: '1.0', data: { operationId, intent: 'task-completion' } }],
    result: { operationId, streamId: featureId, requestDigest },
  }));
  return operationId;
}

/** Pushes the workflow and returns the author public key. */
async function push(repo: string, events: EventStore, featureId: string): Promise<{ key: string; commit: string }> {
  const result = await handlePush({ featureId, repoRoot: repo, remote: 'origin' }, { stateDir: path.join(repo, 'state'), eventStore: events, cwd: repo, enableTelemetry: false } as DispatchContext);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  const data = result.data;
  if (typeof data !== 'object' || data === null) throw new Error('push data');
  const key = Reflect.get(data, 'publicKeyPem');
  const commit = Reflect.get(data, 'commit');
  if (typeof key !== 'string' || typeof commit !== 'string') throw new Error('push key');
  return { key, commit };
}

/** Pulls the workflow into a new store. */
async function pull(repo: string, featureId: string, key: string): Promise<{ result: ToolResult; events: EventStore }> {
  const state = makeTempDir('claim-dest-'); close.push(() => rmrfAsync(state));
  const keyPath = path.join(state, 'author.pem');
  fs.writeFileSync(keyPath, key);
  const events = new EventStore(path.join(state, 'store')); await events.initialize(); close.push(() => events.close());
  const result = await pullInto(repo, featureId, keyPath, events);
  return { result, events };
}

/** Pulls the workflow into an existing store. */
async function pullInto(repo: string, featureId: string, keyPath: string, events: EventStore): Promise<ToolResult> {
  return handlePull({ featureId, repoRoot: repo, remote: 'origin', trustedKeys: [keyPath] }, { stateDir: events.dir, eventStore: events, cwd: repo, enableTelemetry: false } as DispatchContext);
}

/** Replaces the event ids of the first claim in a claim file. */
function tamper(bytes: Buffer): Buffer {
  const parsed: unknown = JSON.parse(bytes.toString('utf8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('claims');
  const claims = Reflect.get(parsed, 'claims');
  if (!Array.isArray(claims) || typeof claims[0] !== 'object' || claims[0] === null) throw new Error('claim');
  Reflect.set(claims[0], 'eventIds', JSON.stringify(['00000000-0000-0000-0000-000000000000']));
  return Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
}

describe('claim handoff', () => {
  /** A held batch imports when its settlement claim matches the chain, so the other machine can decide it. */
  it('Handoff_AHeldBatch_ImportsTheSettlementClaim', async () => {
    const seeded = await source();
    const operationId = await settle(seeded.events, seeded.featureId, seeded.bundle, 'deviation-pending', []);
    const pushed = await push(seeded.repo, seeded.events, seeded.featureId);
    const loaded = await pull(seeded.repo, seeded.featureId, pushed.key);
    expect(loaded.result.success).toBe(true);
    const claim = loaded.events.getAppender().ensureSqliteBackendSync().lookupOperationClaim(operationId);
    const sourceClaim = seeded.events.getAppender().ensureSqliteBackendSync().lookupOperationClaim(operationId);
    expect(claim).toMatchObject({ streamId: seeded.featureId, sequences: sourceClaim?.sequences, eventIds: sourceClaim?.eventIds });
  });

  /** A claim whose event id is not the chain row stays partial, and the destination store stays empty. */
  it('Handoff_AClaimThatDoesNotMatch_StaysPartial', async () => {
    const seeded = await source();
    await settle(seeded.events, seeded.featureId, seeded.bundle, 'deviation-pending', []);
    const pushed = await push(seeded.repo, seeded.events, seeded.featureId);
    const receipt = await isolatedSync(() => receiptOfRef(seeded.repo, pushed.commit));
    const claims = await isolatedSync(() => readRefFile(seeded.repo, pushed.commit, CLAIMS_FILE));
    if (receipt === undefined || claims === undefined) throw new Error('ref files');
    const receiptBytes = await isolatedSync(() => readRefFile(seeded.repo, pushed.commit, RECEIPT_FILE));
    const bundleFiles: RefFile[] = [];
    for (const digest of bundleDigestsOf(receipt.chain)) {
      const bytes = await isolatedSync(() => readRefFile(seeded.repo, pushed.commit, bundlePathOf(digest)));
      bundleFiles.push({ path: bundlePathOf(digest), bytes: bytes ?? Buffer.from('') });
    }
    const files: RefFile[] = [
      { path: RECEIPT_FILE, bytes: receiptBytes ?? Buffer.from('') },
      ...bundleFiles,
      { path: CLAIMS_FILE, bytes: tamper(claims) },
    ];
    const commit = await isolatedSync(() => writeRefCommit(seeded.repo, files, pushed.commit, 'tampered claims\n', TIME));
    await isolatedSync(() => pushRemitRef(seeded.repo, 'origin', seeded.featureId, commit));
    const loaded = await pull(seeded.repo, seeded.featureId, pushed.key);
    expect(loaded.result.success).toBe(false);
    if (loaded.result.success) return;
    expect(loaded.result.error.code).toBe('PARTIAL_SETTLEMENT');
    expect(loaded.events.getReadBackend().readEventChain?.(seeded.featureId)).toEqual([]);
  });

  /** An accepted task with an open sibling imports when the verification claim and the segment input match. */
  it('Handoff_AcceptedTasks_ImportTheSegmentClaim', async () => {
    const seeded = await source(textOf([task('t1'), task('t2')]));
    const tasks = Object.keys(seeded.bundle.capsule.settlementContract.taskVerification ?? {});
    expect(tasks).toEqual(expect.arrayContaining(['t1', 't2']));
    await settle(seeded.events, seeded.featureId, seeded.bundle, 'settled', ['t1']);
    const refused = await push(seeded.repo, seeded.events, seeded.featureId);
    const blocked = await pull(seeded.repo, seeded.featureId, refused.key);
    expect(blocked.result.success).toBe(false);
    if (!blocked.result.success) expect(blocked.result.error.code).toBe('PARTIAL_SETTLEMENT');
    expect(blocked.events.getReadBackend().readEventChain?.(seeded.featureId)).toEqual([]);
    const operationId = await segment(seeded.events, seeded.featureId, seeded.bundle, 't1');
    const pushed = await push(seeded.repo, seeded.events, seeded.featureId);
    const loaded = await pull(seeded.repo, seeded.featureId, pushed.key);
    expect(loaded.result.success).toBe(true);
    const backend = loaded.events.getAppender().ensureSqliteBackendSync();
    expect(backend.lookupOperationClaim(operationId)?.streamId).toBe(seeded.featureId);
    expect(backend.lookupSegmentInput(operationId)).toContain(seeded.featureId);
  });

  /** The second pull adds a row and no settlement. The claim stays the one the first pull imported. */
  it('Handoff_ASecondPull_KeepsTheEarlierClaim', async () => {
    const seeded = await source(textOf([task('t1'), task('t2')]));
    const tasks = Object.keys(seeded.bundle.capsule.settlementContract.taskVerification ?? {});
    await settle(seeded.events, seeded.featureId, seeded.bundle, 'settled', tasks);
    const operationId = await segment(seeded.events, seeded.featureId, seeded.bundle, 't1');
    const first = await push(seeded.repo, seeded.events, seeded.featureId);
    const state = makeTempDir('claim-dest-'); close.push(() => rmrfAsync(state));
    const keyPath = path.join(state, 'author.pem');
    fs.writeFileSync(keyPath, first.key);
    const dest = new EventStore(path.join(state, 'store')); await dest.initialize(); close.push(() => dest.close());
    const opened = await pullInto(seeded.repo, seeded.featureId, keyPath, dest);
    expect(opened.success).toBe(true);
    const imported = dest.getAppender().ensureSqliteBackendSync().lookupOperationClaim(operationId);
    expect(imported?.eventIds).toEqual(seeded.events.getAppender().ensureSqliteBackendSync().lookupOperationClaim(operationId)?.eventIds);
    const firstRows = dest.getReadBackend().readEventChain?.(seeded.featureId)?.length ?? 0;
    await seeded.events.append(seeded.featureId, { type: 'workflow.started', schemaVersion: '1.0', timestamp: TIME, data: { featureId: seeded.featureId, workflowType: 'feature' } });
    const second = await push(seeded.repo, seeded.events, seeded.featureId);
    expect(second.commit).not.toBe(first.commit);
    const again = await pullInto(seeded.repo, seeded.featureId, keyPath, dest);
    expect(again.success).toBe(true);
    const kept = dest.getAppender().ensureSqliteBackendSync().lookupOperationClaim(operationId);
    expect(kept?.eventIds).toEqual(imported?.eventIds);
    expect(dest.getReadBackend().readEventChain?.(seeded.featureId)?.length).toBeGreaterThan(firstRows);
  });
});
