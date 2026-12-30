/**
 * `fleet` folds the rows of each workflow into one row and ranks the rows by attention level.
 * The store and a receipt folder give the same row for the same rows. A receipt that does not verify is unverified.
 * The inbox groups open deviations by question, the conflict check names shared files, and the digest reads only changed workflows.
 */

import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rmrf } from '../../../../tools/test-helpers/temp-dir.js';
import { conflictsOf, deviationKey, inboxOf } from '../../../../src/verbs/fleet/inbox.js';
import {
  FleetDataSchema,
  foldFleetRow,
  fleetRowOfReceipt,
  fleetRowsOfFolder,
  handleFleet,
  rankFleetRows,
  type FleetEventRow,
} from '../../../../src/verbs/fleet/handler.js';
import { receiptKeyId, receiptSigningBytes, type ReceiptBody, type ReceiptFile } from '../../../../src/lifecycle/receipt.js';
import { signDetached } from '../../../../src/runtime/extensions/trust-root.js';
import { BOUND_KNOWLEDGE_NOTICE } from '../../../../src/utils/bound-knowledge-notice.js';
import { computeRowHash, GENESIS_ROW_HASH } from '../../../../src/utils/row-hash.js';

const BUNDLE = 'c'.repeat(64);

/** The move to the phase `completed` that settle writes after the last batch of a workflow. */
const COMPLETED: FleetEventRow = { type: 'workflow.transition', timestamp: '2026-12-08T11:00:00.000Z', data: { from: 'review', to: 'completed' } };

/** The rows of a workflow that prepared one capsule and settled it with the given outcome. A settled workflow then moves to `completed`. */
function settledRows(featureId: string, outcome: string, extra: readonly FleetEventRow[] = []): FleetEventRow[] {
  return [
    {
      type: 'workflow.prepared',
      timestamp: '2026-12-08T10:00:00.000Z',
      data: { workflowId: featureId, workflowType: 'feature', capsuleVersion: 1, capsuleDigest: 'a'.repeat(64), planRecordDigest: 'b'.repeat(64), taskCount: 2 },
    },
    ...extra,
    {
      type: 'execution.settled',
      timestamp: '2026-12-08T11:00:00.000Z',
      data: {
        workflowId: featureId, capsuleVersion: 1, batchId: 'b1', outcome,
        acceptedTasks: outcome === 'deviation-pending' ? [] : ['T-1', 'T-2'], unresolvedTasks: [],
        bundleRefs: [{ digest: { value: BUNDLE } }],
      },
    },
    ...(outcome === 'settled' ? [COMPLETED] : []),
  ];
}

/** A signed receipt over the given rows. The last settled row is the settled row of the body. */
function receiptOf(featureId: string, rows: readonly FleetEventRow[], privateKeyPem: string, publicKeyPem: string): ReceiptFile {
  let previous = GENESIS_ROW_HASH;
  const chain = rows.map((row, index) => {
    const payload = JSON.stringify({ streamId: featureId, sequence: index + 1, type: row.type, timestamp: row.timestamp, data: row.data });
    previous = computeRowHash(previous, payload);
    return { sequence: index + 1, payload, rowHash: previous };
  });
  const settledIndex = rows.findLastIndex((row) => row.type === 'execution.settled');
  const settled = chain[settledIndex];
  const head = chain.at(-1);
  if (settled === undefined || head === undefined) throw new Error('rows need a settled row');
  const body: ReceiptBody = {
    receiptVersion: 1,
    streamId: featureId,
    capsuleVersion: 1,
    batchId: 'b1',
    outcome: String(rows[settledIndex]?.data?.outcome),
    designDigest: 'b'.repeat(64),
    capsuleDigest: 'a'.repeat(64),
    settlementBundleDigest: BUNDLE,
    gitRevision: 'd'.repeat(40),
    claimedExecutor: null,
    detectedHarness: null,
    settled: { sequence: settled.sequence, rowHash: settled.rowHash },
    head: { sequence: head.sequence, rowHash: head.rowHash },
    notice: BOUND_KNOWLEDGE_NOTICE,
  };
  return {
    body,
    chain,
    signature: { algorithm: 'ed25519', keyId: receiptKeyId(publicKeyPem), publicKeyPem, value: signDetached(privateKeyPem, receiptSigningBytes(body)) },
  };
}

/** A fresh Ed25519 key pair as PEM text. */
function keyPair(): { privateKeyPem: string; publicKeyPem: string } {
  const pair = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKeyPem: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
}

const dirs: string[] = [];

/** A new empty folder that the test removes after it runs. */
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-fleet-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmrf(dir);
});

describe('fleet fold', () => {
  /** A verifying settlement with no unresolved task is done, and its accepted tasks are listed. */
  it('FoldFleetRow_SettledWorkflow_IsDone', () => {
    const row = foldFleetRow('pay', 'store', settledRows('pay', 'settled'));
    expect(row).toMatchObject({ attention: 'done', workflowType: 'feature', capsuleVersion: 1, taskCount: 2, acceptedTasks: ['T-1', 'T-2'], lastOutcome: 'settled' });
  });

  /** A proposed deviation with no decision makes the workflow a decision, and the row carries its statement. */
  it('FoldFleetRow_OpenDeviation_IsDecision', () => {
    const proposal: FleetEventRow = {
      type: 'deviation.proposed', timestamp: '2026-12-08T10:30:00.000Z',
      data: { batchId: 'b1', deviationId: 'dev:1', deviationKind: 'missing-context', statement: 'Empty input?', affectedTasks: ['T-2'] },
    };
    const row = foldFleetRow('pay', 'store', settledRows('pay', 'settled', [proposal]));
    expect(row.attention).toBe('decision');
    expect(row.openDecisions).toEqual([{ deviationId: 'dev:1', batchId: 'b1', deviationKind: 'missing-context', statement: 'Empty input?', affectedTasks: ['T-2'] }]);
  });

  /** A decided deviation is not open. */
  it('FoldFleetRow_DecidedDeviation_IsNotOpen', () => {
    const rows: FleetEventRow[] = [
      { type: 'deviation.proposed', timestamp: undefined, data: { batchId: 'b1', deviationId: 'dev:1', statement: 'x' } },
      { type: 'deviation.decided', timestamp: undefined, data: { batchId: 'b1', deviationId: 'dev:1', decision: 'accepted' } },
    ];
    expect(foldFleetRow('pay', 'store', settledRows('pay', 'settled', rows)).openDecisions).toEqual([]);
  });

  /** An outcome that does not verify needs a correction, and a workflow with no settlement is not settled. */
  it('FoldFleetRow_RejectedAndUnsettled_HaveTheirLevels', () => {
    expect(foldFleetRow('a', 'store', settledRows('a', 'rejected')).attention).toBe('correction');
    expect(foldFleetRow('b', 'store', settledRows('b', 'settled').slice(0, 1)).attention).toBe('not-settled');
  });

  /** A corrective capsule verifies, but its unresolved tasks, each an object with a task id and a cause, need a correction. */
  it('FoldFleetRow_CorrectiveCapsuleWithUnresolvedTasks_IsCorrection', () => {
    const rows = settledRows('pay', 'corrective-capsule');
    const settled = rows.at(-1);
    if (settled?.data === undefined) throw new Error('rows need a settled row');
    rows[rows.length - 1] = { ...settled, data: { ...settled.data, acceptedTasks: ['T-1'], unresolvedTasks: [{ taskId: 'T-2', cause: 'gate-failed' }] } };
    const row = foldFleetRow('pay', 'store', rows);
    expect(row.unresolvedTasks).toEqual(['T-2']);
    expect(row.attention).toBe('correction');
  });

  /** A settled batch is not done until the workflow moves to `completed`, and a later batch that names other tasks keeps an earlier unresolved task. */
  it('FoldFleetRow_PartialSliceAndLaterBatch_KeepWorkOpen', () => {
    const [prepared] = settledRows('pay', 'settled');
    if (prepared === undefined) throw new Error('rows need a prepared row');
    const slice = (outcome: string, acceptedTasks: string[], unresolvedTasks?: { taskId: string; cause: string }[]): FleetEventRow => ({
      type: 'execution.settled', timestamp: '2026-12-08T11:00:00.000Z',
      data: { outcome, acceptedTasks, ...(unresolvedTasks === undefined ? {} : { unresolvedTasks }) },
    });
    expect(foldFleetRow('pay', 'store', [prepared, slice('settled', ['T-1'])]).attention).toBe('not-settled');
    const later = foldFleetRow('pay', 'store', [prepared, slice('corrective-capsule', [], [{ taskId: 'T-1', cause: 'gate-failed' }]), slice('settled', ['T-2'])]);
    expect(later).toMatchObject({ attention: 'correction', unresolvedTasks: ['T-1'] });
    const fixed = [prepared, slice('corrective-capsule', [], [{ taskId: 'T-1', cause: 'gate-failed' }]), slice('settled', ['T-1', 'T-2'])];
    expect(foldFleetRow('pay', 'store', fixed)).toMatchObject({ attention: 'not-settled', unresolvedTasks: [] });
    expect(foldFleetRow('pay', 'store', [...fixed, COMPLETED])).toMatchObject({ attention: 'done', unresolvedTasks: [] });
  });

  /** A later green batch clears the stage of a red integration tip, and a completed workflow keeps no unresolved stage. */
  it('FoldFleetRow_RedIntegrationTipThenGreen_ClearsTheStage', () => {
    const [prepared] = settledRows('pay', 'settled');
    if (prepared === undefined) throw new Error('rows need a prepared row');
    const settled = (outcome: string, acceptedTasks: string[], unresolvedTasks: { taskId: string; cause: string }[]): FleetEventRow => ({
      type: 'execution.settled', timestamp: '2026-12-08T11:00:00.000Z', data: { outcome, acceptedTasks, unresolvedTasks },
    });
    const red = [prepared, settled('corrective-capsule', ['T-1'], [{ taskId: 'synthesize', cause: 'integration-failed' }])];
    expect(foldFleetRow('pay', 'store', red)).toMatchObject({ attention: 'correction', acceptedTasks: ['T-1'], unresolvedTasks: ['synthesize'] });
    const green = foldFleetRow('pay', 'store', [...red, settled('settled', ['T-2'], [])]);
    expect(green).toMatchObject({ attention: 'not-settled', unresolvedTasks: [] });
    const failedReview = settled('corrective-capsule', ['T-1'], [{ taskId: 'review', cause: 'critic-needs-fixes' }]);
    expect(foldFleetRow('pay', 'store', [prepared, failedReview, COMPLETED, settled('settled', [], [])]).attention).toBe('done');
  });

  /** A new capsule version counts only its own accepted tasks, and a completed transition makes the workflow done. */
  it('FoldFleetRow_RePrepare_CountsOnlyTheNewCapsule', () => {
    const prepared = (capsuleVersion: number, taskCount: number): FleetEventRow => ({
      type: 'workflow.prepared', timestamp: '2026-12-08T10:00:00.000Z',
      data: { workflowType: 'feature', capsuleVersion, taskCount },
    });
    const settled = (capsuleVersion: number, acceptedTasks: string[]): FleetEventRow => ({
      type: 'execution.settled', timestamp: '2026-12-08T11:00:00.000Z',
      data: { capsuleVersion, outcome: 'settled', acceptedTasks },
    });
    const rows = [prepared(1, 2), settled(1, ['T-1', 'T-2']), prepared(2, 3), settled(2, ['T-3'])];
    expect(foldFleetRow('pay', 'store', rows)).toMatchObject({ attention: 'not-settled', capsuleVersion: 2, taskCount: 3 });
    const transition: FleetEventRow = { type: 'workflow.transition', timestamp: '2026-12-08T12:00:00.000Z', data: { from: 'executing', to: 'completed' } };
    expect(foldFleetRow('pay', 'store', [...rows, transition]).attention).toBe('done');
  });

  /** A new capsule version clears the unresolved tasks of the earlier capsule, so a removed task does not hold the workflow. */
  it('FoldFleetRow_RePrepare_ClearsEarlierUnresolvedTasks', () => {
    const rows: FleetEventRow[] = [
      { type: 'workflow.prepared', timestamp: '2026-12-08T10:00:00.000Z', data: { workflowType: 'feature', capsuleVersion: 1, taskCount: 2 } },
      { type: 'execution.settled', timestamp: '2026-12-08T11:00:00.000Z',
        data: { capsuleVersion: 1, outcome: 'corrective-capsule', acceptedTasks: ['T-1'], unresolvedTasks: [{ taskId: 'T-2', cause: 'gate-failed' }] } },
      { type: 'workflow.prepared', timestamp: '2026-12-08T12:00:00.000Z', data: { workflowType: 'feature', capsuleVersion: 2, taskCount: 1 } },
      { type: 'execution.settled', timestamp: '2026-12-08T13:00:00.000Z', data: { capsuleVersion: 2, outcome: 'settled', acceptedTasks: ['T-3'] } },
      COMPLETED,
    ];
    expect(foldFleetRow('pay', 'store', rows)).toMatchObject({ attention: 'done', unresolvedTasks: [] });
  });

  /** A next batch of the same design keeps the accepted tasks. A new design version clears them, so their files count for conflicts again. */
  it('FoldFleetRow_NewDesignVersion_ClearsAcceptedTasks', () => {
    const prepared = (capsuleVersion: number, designVersion: string): FleetEventRow => ({
      type: 'workflow.prepared', timestamp: '2026-12-08T10:00:00.000Z', data: { workflowType: 'feature', capsuleVersion, designVersion, taskCount: 1 },
    });
    const settled = (capsuleVersion: number, acceptedTasks: string[]): FleetEventRow => ({
      type: 'execution.settled', timestamp: '2026-12-08T11:00:00.000Z', data: { capsuleVersion, outcome: 'settled', acceptedTasks },
    });
    const sameDesign = [prepared(1, '1'), settled(1, ['T-1']), prepared(2, '1')];
    expect(foldFleetRow('pay', 'store', sameDesign).acceptedTasks).toEqual(['T-1']);
    expect(foldFleetRow('pay', 'store', [...sameDesign, settled(2, ['T-2']), prepared(3, '2')]).acceptedTasks).toEqual([]);
  });

  /** A new capsule after an outcome that does not verify is not settled. The row still shows the last outcome. */
  it('FoldFleetRow_NewCapsuleAfterRejection_IsNotSettled', () => {
    const rows: FleetEventRow[] = [
      ...settledRows('pay', 'rejected'),
      { type: 'workflow.prepared', timestamp: '2026-12-08T12:00:00.000Z', data: { workflowType: 'feature', capsuleVersion: 2, taskCount: 2 } },
    ];
    expect(foldFleetRow('pay', 'store', rows)).toMatchObject({ attention: 'not-settled', lastOutcome: 'rejected', capsuleVersion: 2 });
  });

  /** The ranking puts the most urgent level first, then the newest activity. */
  it('RankFleetRows_OrdersByAttentionThenActivity', () => {
    const done = foldFleetRow('done', 'store', settledRows('done', 'settled'));
    const held = foldFleetRow('held', 'store', settledRows('held', 'deviation-pending'));
    const open = foldFleetRow('open', 'store', settledRows('open', 'settled').slice(0, 1));
    expect(rankFleetRows([done, open, held]).map((row) => row.featureId)).toEqual(['held', 'open', 'done']);
  });
});

describe('fleet receipts', () => {
  /** A valid receipt folds to the same row as the store rows, with its receipt facts. */
  it('FleetRowOfReceipt_ValidReceipt_MatchesTheStoreRow', () => {
    const keys = keyPair();
    const rows = settledRows('pay', 'settled');
    const receipt = receiptOf('pay', rows, keys.privateKeyPem, keys.publicKeyPem);
    const row = fleetRowOfReceipt('pay.json', JSON.stringify(receipt), keys.publicKeyPem);
    const { attention, acceptedTasks, lastOutcome, capsuleVersion } = foldFleetRow('pay', 'store', rows);
    expect(row).toMatchObject({ source: 'receipt', attention, acceptedTasks, lastOutcome, capsuleVersion });
    expect(row?.receipt).toEqual({ file: 'pay.json', valid: true, trust: 'pinned-key', gitRevision: 'd'.repeat(40),
      keyId: receiptKeyId(keys.publicKeyPem), head: receipt.body.head, capsuleDigest: 'a'.repeat(64), designDigest: 'b'.repeat(64) });
  });

  /** A changed body breaks the signature, so the row is unverified. */
  it('FleetRowOfReceipt_TamperedReceipt_IsUnverified', () => {
    const keys = keyPair();
    const receipt = receiptOf('pay', settledRows('pay', 'settled'), keys.privateKeyPem, keys.publicKeyPem);
    const tampered = { ...receipt, body: { ...receipt.body, gitRevision: 'e'.repeat(40) } };
    expect(fleetRowOfReceipt('pay.json', JSON.stringify(tampered), undefined)?.attention).toBe('unverified');
  });

  /** A receipt that another key signed is unverified when a trusted key is given. */
  it('FleetRowOfReceipt_OtherKey_IsUnverified', () => {
    const signer = keyPair();
    const trusted = keyPair();
    const receipt = receiptOf('pay', settledRows('pay', 'settled'), signer.privateKeyPem, signer.publicKeyPem);
    expect(fleetRowOfReceipt('pay.json', JSON.stringify(receipt), trusted.publicKeyPem)?.attention).toBe('unverified');
  });

  /** The folder read keeps the longer receipt of one workflow and skips a file that is not a receipt. */
  it('FleetRowsOfFolder_KeepsTheLatestReceiptAndSkipsOthers', () => {
    const keys = keyPair();
    const dir = tempDir();
    const early = settledRows('pay', 'deviation-pending');
    const late = [...early, ...settledRows('pay', 'settled').slice(1)];
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(receiptOf('pay', early, keys.privateKeyPem, keys.publicKeyPem)));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify(receiptOf('pay', late, keys.privateKeyPem, keys.publicKeyPem)));
    fs.writeFileSync(path.join(dir, 'notes.json'), '{"hello":1}');
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify(receiptOf('pay', early, keys.privateKeyPem, keys.publicKeyPem), null, 8));
    fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling.json'));
    const { rows, skipped } = fleetRowsOfFolder(dir, undefined);
    expect(rows.map((row) => [row.featureId, row.lastOutcome])).toEqual([['pay', 'settled']]);
    expect(skipped.map((entry) => path.basename(entry.file))).toEqual(['dangling.json', 'notes.json']);
  });
});

describe('fleet handler', () => {
  /** The store read skips a stream with no prepared capsule and counts each level. */
  it('HandleFleet_StoreRead_RanksPreparedStreams', async () => {
    const streams: Record<string, FleetEventRow[]> = {
      done: settledRows('done', 'settled'),
      held: settledRows('held', 'deviation-pending'),
      noise: [{ type: 'diagnostic.executed', timestamp: '2026-12-08T09:00:00.000Z', data: {} }],
    };
    const ctx = {
      eventStore: {
        listStreams: () => Object.keys(streams),
        query: (streamId: string) => Promise.resolve((streams[streamId] ?? []).map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
      },
    };
    const result = await handleFleet({}, ctx);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ source: 'store', total: 2, counts: { decision: 1, done: 1 } });
    const filtered = await handleFleet({ attention: 'done' }, ctx);
    expect(filtered.data).toMatchObject({ total: 1 });
  });

  /** A trusted key with no receipts folder is refused. */
  it('HandleFleet_TrustedKeyWithoutReceipts_IsRefused', async () => {
    const ctx = { eventStore: { listStreams: () => [], query: () => Promise.resolve([]) } };
    const result = await handleFleet({ trustedKey: 'k.pem' }, ctx);
    expect(result).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
  });
});

/** A proposed deviation row of batch `b1`. */
function proposal(deviationId: string, statement: string, affectedTasks: readonly string[], timestamp = '2026-12-08T10:30:00.000Z'): FleetEventRow {
  return { type: 'deviation.proposed', timestamp, data: { batchId: 'b1', deviationId, deviationKind: 'missing-context', statement, affectedTasks } };
}

/** A store reader over fixed rows and fixed links. */
function storeOf(streams: Record<string, FleetEventRow[]>, links: Record<string, { kind: string; from: string; to: string }[]> = {}) {
  return {
    eventStore: {
      listStreams: () => Object.keys(streams),
      query: (streamId: string) => Promise.resolve((streams[streamId] ?? []).map((row) => ({ type: row.type, data: row.data, timestamp: row.timestamp ?? '' }))),
      readDesignUnits: (streamId: string) => ({ links: links[streamId] ?? [] }),
    },
  };
}

describe('fleet inbox', () => {
  /** The key ignores case, spaces and end punctuation, and keeps the kind. */
  it('DeviationKey_NormalizesTheStatement', () => {
    expect(deviationKey('missing-context', '  Empty   INPUT? ')).toBe(deviationKey('missing-context', 'empty input'));
    expect(deviationKey('scope', 'empty input')).not.toBe(deviationKey('missing-context', 'empty input'));
  });

  /** Two workflows that ask one question give one item. An item with a precedent comes after an item that only a person can answer. */
  it('InboxOf_GroupsByQuestion_AndPutsPrecedentLast', () => {
    const items = inboxOf([
      { featureId: 'a', open: [{ deviationId: 'd1', batchId: 'b1', deviationKind: 'missing-context', statement: 'Empty input?', affectedTasks: ['T-1'] }], decided: [] },
      { featureId: 'b', open: [
        { deviationId: 'd2', batchId: 'b1', deviationKind: 'missing-context', statement: 'empty input', affectedTasks: ['T-2', 'T-3'] },
        { deviationId: 'd3', batchId: 'b1', deviationKind: 'missing-context', statement: 'Retry limit?', affectedTasks: ['T-4'] },
      ], decided: [] },
      { featureId: 'c', open: [], decided: [{ deviationId: 'd0', deviationKind: 'missing-context', statement: 'Retry limit.', decision: 'accepted',
        actor: 'reed', rationale: 'Three tries.', timestamp: '2026-12-07T00:00:00.000Z' }] },
    ]);
    expect(items.map((item) => [item.statement, item.occurrences.length, item.affectedTaskCount, item.precedent?.deviationId ?? null]))
      .toEqual([['Empty input?', 2, 3, null], ['Retry limit?', 1, 1, 'd0']]);
  });

  /** The handler builds the inbox from the store rows, and a decided deviation of one workflow answers the same question in another. */
  it('HandleFleet_Inbox_UsesDecidedDeviationsAsPrecedent', async () => {
    const decided: FleetEventRow[] = [proposal('d0', 'Retry limit?', ['T-1']),
      { type: 'deviation.decided', timestamp: '2026-12-08T10:40:00.000Z', data: { batchId: 'b1', deviationId: 'd0', decision: 'accepted', actor: 'reed', rationale: 'Three.' } }];
    const ctx = storeOf({ a: settledRows('a', 'settled', decided), b: settledRows('b', 'settled', [proposal('d1', 'retry limit', ['T-2'])]) });
    const result = await handleFleet({ inbox: true }, ctx);
    const inbox = FleetDataSchema.parse(result.data).inbox;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.precedent).toMatchObject({ featureId: 'a', rationale: 'Three.' });
  });
  /** An open deviation of a receipt that does not verify stays out of the inbox. */
  it('HandleFleet_Inbox_LeavesOutUnverifiedReceipts', async () => {
    const keys = keyPair();
    const other = keyPair();
    const dir = tempDir();
    const rows = settledRows('a', 'deviation-pending', [proposal('d1', 'Retry limit?', ['T-1'])]);
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify(receiptOf('a', rows, keys.privateKeyPem, keys.publicKeyPem)));
    const trusted = path.join(tempDir(), 'trusted.pem');
    fs.writeFileSync(trusted, other.publicKeyPem);
    const data = FleetDataSchema.parse((await handleFleet({ receipts: dir, trustedKey: trusted, inbox: true }, storeOf({}))).data);
    expect(data.rows.map((row) => row.attention)).toEqual(['unverified']);
    expect(data.inbox).toEqual([]);
  });
});

describe('fleet conflicts and family', () => {
  /** Only the newest design version counts, an accepted task does not count, and one workflow alone is no conflict. */
  it('ConflictsOf_NamesFilesOfTwoUnfinishedWorkflows', () => {
    const conflicts = conflictsOf([
      { featureId: 'a', acceptedTasks: ['T-9'], links: [
        { kind: 'touches', from: 'a#T-1@1', to: 'src/old.ts' },
        { kind: 'touches', from: 'a#T-1@2', to: 'src/shared.ts' },
        { kind: 'touches', from: 'a#T-9@2', to: 'src/done.ts' },
        { kind: 'touches', from: 'a#T-2@2', to: 'src/own.ts' },
      ] },
      { featureId: 'b', acceptedTasks: [], links: [
        { kind: 'touches', from: 'b#T-5@1', to: 'src/shared.ts' },
        { kind: 'touches', from: 'b#T-6@1', to: 'src/old.ts' },
        { kind: 'touches', from: 'b#T-7@1', to: 'src/done.ts' },
      ] },
    ]);
    expect(conflicts).toEqual([{ file: 'src/shared.ts', tasks: [{ featureId: 'a', taskId: 'T-1' }, { featureId: 'b', taskId: 'T-5' }] }]);
  });

  /** A store row names its parent and child workflows, and the conflict check skips a done workflow. */
  it('HandleFleet_StoreRead_NamesFamilyAndConflicts', async () => {
    const ctx = storeOf(
      { parent: settledRows('parent', 'settled').slice(0, 1), child: settledRows('child', 'settled').slice(0, 1), done: settledRows('done', 'settled') },
      {
        parent: [{ kind: 'touches', from: 'parent#T-1@1', to: 'src/a.ts' }],
        child: [{ kind: 'implements', from: 'child#T-1@1', to: 'parent#T-1@1' }, { kind: 'touches', from: 'child#T-1@1', to: 'src/a.ts' }],
        done: [{ kind: 'touches', from: 'done#T-2@1', to: 'src/a.ts' }],
      },
    );
    const result = await handleFleet({ conflicts: true }, ctx);
    const data = FleetDataSchema.parse(result.data);
    expect(data.rows.find((row) => row.featureId === 'child')).toMatchObject({ parents: ['parent'], children: [] });
    expect(data.rows.find((row) => row.featureId === 'parent')).toMatchObject({ parents: [], children: ['child'] });
    expect(data.conflicts).toEqual([{ file: 'src/a.ts', tasks: [{ featureId: 'parent', taskId: 'T-1' }, { featureId: 'child', taskId: 'T-1' }] }]);
  });

  /** A parent that only an earlier design version of the child named is not a parent. */
  it('HandleFleet_RevisedDesignDropsTheParent_HasNoFamily', async () => {
    const ctx = storeOf(
      { parent: settledRows('parent', 'settled').slice(0, 1), child: settledRows('child', 'settled').slice(0, 1) },
      { child: [{ kind: 'implements', from: 'child#T-1@1', to: 'parent#T-1@1' }, { kind: 'touches', from: 'child#T-1@2', to: 'src/a.ts' }] },
    );
    const data = FleetDataSchema.parse((await handleFleet({}, ctx)).data);
    expect(data.rows.find((row) => row.featureId === 'child')).toMatchObject({ parents: [], children: [] });
    expect(data.rows.find((row) => row.featureId === 'parent')).toMatchObject({ parents: [], children: [] });
  });

  /** A revised design whose tasks touch no file leaves the files of the earlier version out of the check. */
  it('ConflictsOf_NewestVersionTouchesNoFile_HasNoConflict', () => {
    const conflicts = conflictsOf([
      { featureId: 'a', acceptedTasks: [], links: [{ kind: 'touches', from: 'a#T-1@1', to: 'src/a.ts' }, { kind: 'implements', from: 'a#T-1@2', to: 'a#DR-1@2' }] },
      { featureId: 'b', acceptedTasks: [], links: [{ kind: 'touches', from: 'b#T-1@1', to: 'src/a.ts' }] },
    ]);
    expect(conflicts.map((conflict) => conflict.file)).not.toContain('src/a.ts');
  });

  /** Two spellings of one path are one file. */
  it('ConflictsOf_EquivalentPathSpellings_AreOneFile', () => {
    const conflicts = conflictsOf([
      { featureId: 'a', acceptedTasks: [], links: [{ kind: 'touches', from: 'a#T-1@1', to: 'src/./shared.ts' }] },
      { featureId: 'b', acceptedTasks: [], links: [{ kind: 'touches', from: 'b#T-1@1', to: 'src/shared.ts' }] },
    ]);
    expect(conflicts.map((entry) => entry.file)).toEqual(['src/shared.ts']);
  });

  /** With since, a changed parent still names a child that did not change. */
  it('HandleFleet_Since_KeepsFamilyOfUnchangedWorkflows', async () => {
    const ctx = storeOf(
      { parent: [...settledRows('parent', 'settled').slice(0, 1), { type: 'diagnostic.executed', timestamp: '2026-12-08T12:00:00.000Z', data: {} }],
        child: settledRows('child', 'settled').slice(0, 1) },
      { child: [{ kind: 'implements', from: 'child#T-1@1', to: 'parent#T-1@1' }] },
    );
    const data = FleetDataSchema.parse((await handleFleet({ since: '2026-12-08T11:00:00.000Z' }, ctx)).data);
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({ featureId: 'parent', children: ['child'] });
  });

  /** The conflict check needs the task files of the store, so it refuses a receipts read. */
  it('HandleFleet_ConflictsWithReceipts_IsRefused', async () => {
    const result = await handleFleet({ conflicts: true, receipts: tempDir() }, storeOf({}));
    expect(result).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('fleet digest and card', () => {
  /** With since, only a workflow with a later row is returned, with its count of new rows. The cursor is the newest activity. */
  it('HandleFleet_Since_ReturnsOnlyChangedWorkflows', async () => {
    const ctx = storeOf({ quiet: settledRows('quiet', 'settled'), busy: [...settledRows('busy', 'settled'), proposal('d1', 'x', [], '2026-12-08T12:00:00.000Z')] });
    const first = await handleFleet({}, ctx);
    expect(FleetDataSchema.parse(first.data).cursor).toBe('2026-12-08T12:00:00.000Z');
    const result = await handleFleet({ since: '2026-12-08T11:30:00.000Z' }, ctx);
    const data = FleetDataSchema.parse(result.data);
    expect(data.rows.map((row) => [row.featureId, row.changedSince])).toEqual([['busy', 1]]);
  });

  /** With since, the inbox still holds the open question of a workflow that did not change. */
  it('HandleFleet_SinceWithInbox_KeepsQuestionsOfUnchangedWorkflows', async () => {
    const ctx = storeOf({
      quiet: settledRows('quiet', 'settled', [proposal('d1', 'Empty input?', ['T-2'])]),
      busy: [...settledRows('busy', 'settled'), { type: 'diagnostic.executed', timestamp: '2026-12-08T12:00:00.000Z', data: {} }],
    });
    const data = FleetDataSchema.parse((await handleFleet({ since: '2026-12-08T11:30:00.000Z', inbox: true }, ctx)).data);
    expect(data.rows.map((row) => row.featureId)).toEqual(['busy']);
    expect(data.inbox?.map((item) => item.occurrences.map((entry) => entry.featureId))).toEqual([['quiet']]);
  });

  /** When limit drops a row, the cursor stays at since, so the next read returns the dropped row. */
  it('HandleFleet_LimitDropsARow_KeepsTheCursor', async () => {
    const ctx = storeOf({ a: [...settledRows('a', 'settled'), proposal('d1', 'x', [], '2026-12-08T12:00:00.000Z')], b: settledRows('b', 'deviation-pending') });
    const since = '2026-12-08T09:00:00.000Z';
    const limited = FleetDataSchema.parse((await handleFleet({ since, limit: 1 }, ctx)).data);
    expect(limited).toMatchObject({ truncated: true, cursor: since });
    const whole = FleetDataSchema.parse((await handleFleet({ since }, ctx)).data);
    expect(whole).toMatchObject({ truncated: false, cursor: '2026-12-08T12:00:00.000Z' });
  });

  /** Offset reads the next page, and nextOffset names it until the last page. */
  it('HandleFleet_Offset_ReadsTheNextPage', async () => {
    const ctx = storeOf({ a: settledRows('a', 'settled'), b: settledRows('b', 'deviation-pending'), c: settledRows('c', 'rejected') });
    const first = FleetDataSchema.parse((await handleFleet({ limit: 2 }, ctx)).data);
    expect(first).toMatchObject({ truncated: true, nextOffset: 2 });
    const second = FleetDataSchema.parse((await handleFleet({ limit: 2, offset: first.nextOffset }, ctx)).data);
    expect(second.truncated).toBe(false);
    expect(second.nextOffset).toBeUndefined();
    const featureIds = [...first.rows, ...second.rows].map((row) => row.featureId);
    expect(featureIds).toHaveLength(3);
    expect(featureIds).toEqual(expect.arrayContaining(['a', 'b', 'c']));
  });

  /** A row that arrives between pages does not move the order, and the next read from the cursor returns it. */
  it('HandleFleet_UpdateBetweenPages_KeepsThePageOrder', async () => {
    const streams = { a: settledRows('a', 'settled'), b: settledRows('b', 'settled') };
    const ctx = storeOf(streams);
    const first = FleetDataSchema.parse((await handleFleet({ limit: 1 }, ctx)).data);
    expect(first).toMatchObject({ truncated: true, nextOffset: 1, until: '2026-12-08T11:00:00.000Z' });
    expect(first.rows.map((row) => row.featureId)).toEqual(['a']);
    streams.b.push(proposal('d1', 'x', [], '2026-12-08T12:00:00.000Z'));
    const second = FleetDataSchema.parse((await handleFleet({ limit: 1, offset: first.nextOffset, until: first.until }, ctx)).data);
    expect(second.rows.map((row) => row.featureId)).toEqual(['b']);
    expect(second).toMatchObject({ truncated: false, cursor: '2026-12-08T11:00:00.000Z' });
    const next = FleetDataSchema.parse((await handleFleet({ since: second.cursor ?? undefined }, ctx)).data);
    expect(next.rows.map((row) => [row.featureId, row.attention])).toEqual([['b', 'decision']]);
  });

  /** A design revision between pages does not change the family or the conflicts of the next page. */
  it('HandleFleet_DesignRevisionBetweenPages_KeepsTheLinksOfTheSnapshot', async () => {
    const atVersion = (featureId: string): FleetEventRow[] => {
      const rows = settledRows(featureId, 'deviation-pending');
      const [prepared, ...rest] = rows;
      return prepared === undefined ? rows : [{ ...prepared, data: { ...prepared.data, designVersion: 'design-v1' } }, ...rest];
    };
    const streams = { parent: atVersion('parent'), child: atVersion('child') };
    const links: Record<string, { kind: string; from: string; to: string }[]> = {
      parent: [{ kind: 'touches', from: 'parent#T-1@1', to: 'src/a.ts' }],
      child: [{ kind: 'implements', from: 'child#T-1@1', to: 'parent#T-1@1' }, { kind: 'touches', from: 'child#T-1@1', to: 'src/a.ts' }],
    };
    const ctx = storeOf(streams, links);
    const first = FleetDataSchema.parse((await handleFleet({ limit: 1, conflicts: true }, ctx)).data);
    expect(first).toMatchObject({ truncated: true, nextOffset: 1 });
    streams.child.push({ type: 'workflow.prepared', timestamp: '2026-12-08T12:00:00.000Z',
      data: { workflowId: 'child', workflowType: 'feature', capsuleVersion: 2, designVersion: 'design-v2', taskCount: 1 } });
    links.child?.push({ kind: 'touches', from: 'child#T-1@2', to: 'src/b.ts' });
    const second = FleetDataSchema.parse((await handleFleet({ limit: 1, conflicts: true, offset: first.nextOffset, until: first.until }, ctx)).data);
    const rows = [...first.rows, ...second.rows];
    expect(rows.find((row) => row.featureId === 'child')).toMatchObject({ parents: ['parent'] });
    expect(rows.find((row) => row.featureId === 'parent')).toMatchObject({ children: ['child'] });
    expect(second.conflicts?.map((conflict) => conflict.file)).toContain('src/a.ts');
  });

  /**
   * A receipt file that arrives between pages, with older rows, does not move the order. The next read from the cursor returns it.
   * The arrival time is the later of the modification time and the change time, and the change time is the time of the write.
   * Thus the modification times are in the future, so the test does not depend on the time of the run.
   */
  it('HandleFleet_LateReceiptBetweenPages_KeepsThePageOrder', async () => {
    const keys = keyPair();
    const dir = tempDir();
    const base = Math.ceil(Date.now() / 1000) * 1000 + 3_600_000;
    const pinned = new Date(base).toISOString();
    const late = new Date(base + 3_600_000).toISOString();
    const write = (featureId: string, outcome: string, mtime: string): void => {
      const file = path.join(dir, `${featureId}.json`);
      fs.writeFileSync(file, JSON.stringify(receiptOf(featureId, settledRows(featureId, outcome), keys.privateKeyPem, keys.publicKeyPem)));
      fs.utimesSync(file, new Date(mtime), new Date(mtime));
    };
    write('a', 'settled', pinned);
    write('b', 'settled', pinned);
    const ctx = storeOf({});
    const first = FleetDataSchema.parse((await handleFleet({ receipts: dir, limit: 1 }, ctx)).data);
    expect(first).toMatchObject({ truncated: true, nextOffset: 1, until: pinned });
    write('c', 'deviation-pending', late);
    const second = FleetDataSchema.parse((await handleFleet({ receipts: dir, limit: 1, offset: first.nextOffset, until: first.until }, ctx)).data);
    expect([...first.rows, ...second.rows].map((row) => row.featureId)).toEqual(['a', 'b']);
    expect(second).toMatchObject({ truncated: false, cursor: pinned });
    const next = FleetDataSchema.parse((await handleFleet({ receipts: dir, since: second.cursor ?? undefined }, ctx)).data);
    expect(next.rows.map((row) => [row.featureId, row.attention])).toEqual([['c', 'decision']]);
  });

  /** A receipt copied with an old modification time and old rows still counts as an arrival after the cursor. */
  it('HandleFleet_CopyKeepsAnOldModificationTime_IsStillRead', async () => {
    const keys = keyPair();
    const dir = tempDir();
    const old = new Date('2026-12-01T00:00:00.000Z');
    const write = (featureId: string, outcome: string): void => {
      const file = path.join(dir, `${featureId}.json`);
      const rows = settledRows(featureId, outcome).map((row) => ({ ...row, timestamp: old.toISOString() }));
      fs.writeFileSync(file, JSON.stringify(receiptOf(featureId, rows, keys.privateKeyPem, keys.publicKeyPem)));
      fs.utimesSync(file, old, old);
    };
    write('a', 'settled');
    const ctx = storeOf({});
    const first = FleetDataSchema.parse((await handleFleet({ receipts: dir }, ctx)).data);
    await new Promise((resolve) => setTimeout(resolve, 20));
    write('c', 'deviation-pending');
    const next = FleetDataSchema.parse((await handleFleet({ receipts: dir, since: first.cursor ?? undefined }, ctx)).data);
    expect(next.rows.map((row) => row.featureId)).toEqual(['c']);
  });

  /** A later page after a first-page receipt is written again is refused, and a new first page reads every workflow. */
  it('HandleFleet_OverwrittenReceiptBetweenPages_IsRefused', async () => {
    const keys = keyPair();
    const dir = tempDir();
    const write = (featureId: string, outcome: string, mtime: string): void => {
      const file = path.join(dir, `${featureId}.json`);
      fs.writeFileSync(file, JSON.stringify(receiptOf(featureId, settledRows(featureId, outcome), keys.privateKeyPem, keys.publicKeyPem)));
      fs.utimesSync(file, new Date(mtime), new Date(mtime));
    };
    write('a', 'settled', '2026-12-08T12:00:00.000Z');
    write('b', 'settled', '2026-12-08T12:00:00.000Z');
    const ctx = storeOf({});
    const first = FleetDataSchema.parse((await handleFleet({ receipts: dir, limit: 1 }, ctx)).data);
    expect(first.rows.map((row) => row.featureId)).toEqual(['a']);
    expect(first.inventory).toMatch(/^[0-9a-f]{64}$/);
    write('a', 'rejected', '2026-12-08T13:00:00.000Z');
    const second = await handleFleet({ receipts: dir, limit: 1, offset: first.nextOffset, until: first.until, inventory: first.inventory }, ctx);
    expect(second).toMatchObject({ success: false, error: { code: 'PAGES_CHANGED' } });
    const again = FleetDataSchema.parse((await handleFleet({ receipts: dir }, ctx)).data);
    expect(again.rows.map((row) => [row.featureId, row.attention])).toEqual([['a', 'correction'], ['b', 'done']]);
  });

  /** A receipt written again with the same size and change time still changes the inventory. */
  it('HandleFleet_SameSizeAndTimeRewrite_IsRefused', async () => {
    const keys = keyPair();
    const dir = tempDir();
    const time = new Date('2026-12-08T12:00:00.000Z');
    for (const featureId of ['a', 'b']) {
      const file = path.join(dir, `${featureId}.json`);
      fs.writeFileSync(file, JSON.stringify(receiptOf(featureId, settledRows(featureId, 'settled'), keys.privateKeyPem, keys.publicKeyPem)));
      fs.utimesSync(file, time, time);
    }
    const first = FleetDataSchema.parse((await handleFleet({ receipts: dir, limit: 1 }, storeOf({}))).data);
    const file = path.join(dir, 'a.json');
    const text = fs.readFileSync(file, 'utf8');
    const rewritten = text.replaceAll('b1', 'b2');
    expect(rewritten).not.toBe(text);
    expect(rewritten.length).toBe(text.length);
    fs.writeFileSync(file, rewritten);
    fs.utimesSync(file, time, time);
    const second = await handleFleet({ receipts: dir, limit: 1, offset: first.nextOffset, until: first.until, inventory: first.inventory }, storeOf({}));
    expect(second).toMatchObject({ success: false, error: { code: 'PAGES_CHANGED' } });
  });

  /** A receipt whose change time moves past until with no content change is refused too, so no workflow is skipped. */
  it('HandleFleet_ChangeTimeOnlyBetweenPages_IsRefused', async () => {
    const keys = keyPair();
    const dir = tempDir();
    const time = new Date('2026-12-08T12:00:00.000Z');
    for (const featureId of ['a', 'b']) {
      const file = path.join(dir, `${featureId}.json`);
      fs.writeFileSync(file, JSON.stringify(receiptOf(featureId, settledRows(featureId, 'settled'), keys.privateKeyPem, keys.publicKeyPem)));
      fs.utimesSync(file, time, time);
    }
    const first = FleetDataSchema.parse((await handleFleet({ receipts: dir, limit: 1 }, storeOf({}))).data);
    const later = new Date('2026-12-08T13:00:00.000Z');
    fs.utimesSync(path.join(dir, 'a.json'), later, later);
    const second = await handleFleet({ receipts: dir, limit: 1, offset: first.nextOffset, until: first.until, inventory: first.inventory }, storeOf({}));
    expect(second).toMatchObject({ success: false, error: { code: 'PAGES_CHANGED' } });
  });

  /** A path to one receipt file gives the card of that workflow. */
  it('HandleFleet_OneReceiptFile_GivesItsCard', async () => {
    const keys = keyPair();
    const dir = tempDir();
    const file = path.join(dir, 'pay.json');
    fs.writeFileSync(file, JSON.stringify(receiptOf('pay', settledRows('pay', 'settled'), keys.privateKeyPem, keys.publicKeyPem)));
    const keyFile = path.join(dir, 'key.pem');
    fs.writeFileSync(keyFile, keys.publicKeyPem);
    const result = await handleFleet({ receipts: file, trustedKey: keyFile }, storeOf({}));
    const rows = FleetDataSchema.parse(result.data).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ attention: 'done', receipt: { trust: 'pinned-key', keyId: receiptKeyId(keys.publicKeyPem) } });
  });
});
