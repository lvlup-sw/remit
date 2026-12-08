/**
 * `fleet` folds the rows of each workflow into one row and ranks the rows by attention level.
 * The store and a receipt folder give the same row for the same rows. A receipt that does not verify is unverified.
 */

import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { rmrf } from '../../../../../tools/test-helpers/temp-dir.js';
import {
  foldFleetRow,
  fleetRowOfReceipt,
  fleetRowsOfFolder,
  handleFleet,
  rankFleetRows,
  type FleetEventRow,
} from '../../../../../src/projections/views/lifecycle/fleet.js';
import { receiptKeyId, receiptSigningBytes, type ReceiptBody, type ReceiptFile } from '../../../../../src/lifecycle/receipt.js';
import { signDetached } from '../../../../../src/runtime/extensions/trust-root.js';
import { BOUND_KNOWLEDGE_NOTICE } from '../../../../../src/utils/bound-knowledge-notice.js';
import { computeRowHash, GENESIS_ROW_HASH } from '../../../../../src/utils/row-hash.js';

const BUNDLE = 'c'.repeat(64);

/** The rows of a workflow that prepared one capsule and settled it with the given outcome. */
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
        acceptedTasks: outcome === 'deviation-pending' ? [] : ['T-1'], unresolvedTasks: [],
        bundleRefs: [{ digest: { value: BUNDLE } }],
      },
    },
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
    expect(row).toMatchObject({ attention: 'done', workflowType: 'feature', capsuleVersion: 1, taskCount: 2, acceptedTasks: ['T-1'], lastOutcome: 'settled' });
  });

  /** A proposed deviation with no decision makes the workflow a decision, and the row carries its statement. */
  it('FoldFleetRow_OpenDeviation_IsDecision', () => {
    const proposal: FleetEventRow = {
      type: 'deviation.proposed', timestamp: '2026-12-08T10:30:00.000Z',
      data: { batchId: 'b1', deviationId: 'dev:1', deviationKind: 'missing-context', statement: 'Empty input?', affectedTasks: ['T-2'] },
    };
    const row = foldFleetRow('pay', 'store', settledRows('pay', 'settled', [proposal]));
    expect(row.attention).toBe('decision');
    expect(row.openDecisions).toEqual([{ deviationId: 'dev:1', batchId: 'b1', statement: 'Empty input?', affectedTasks: ['T-2'] }]);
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
    expect(row?.receipt).toEqual({ file: 'pay.json', valid: true, trust: 'pinned-key', gitRevision: 'd'.repeat(40) });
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
    const { rows, skipped } = fleetRowsOfFolder(dir, undefined);
    expect(rows.map((row) => [row.featureId, row.lastOutcome])).toEqual([['pay', 'settled']]);
    expect(skipped.map((entry) => path.basename(entry.file))).toEqual(['notes.json']);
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
