/**
 * A receipt of a stream with no settlement binds the latest prepared capsule and has null settlement fields.
 * The verifier checks it against its prepared row and refuses a body that mixes null and set settlement fields.
 */

import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  RECEIPT_VERSION,
  ReceiptBodySchema,
  receiptKeyId,
  receiptSigningBytes,
  verifyReceipt,
  type ReceiptBody,
  type ReceiptChainRow,
  type ReceiptFile,
} from '../../../src/lifecycle/receipt.js';
import { signDetached } from '../../../src/runtime/extensions/trust-root.js';
import { BOUND_KNOWLEDGE_NOTICE } from '../../../src/utils/bound-knowledge-notice.js';
import { computeRowHash, GENESIS_ROW_HASH } from '../../../src/utils/row-hash.js';

const CAPSULE = 'a'.repeat(64);
const PLAN = 'b'.repeat(64);

/** Chains payload records into receipt rows from the genesis hash. */
function chainOf(records: readonly Record<string, unknown>[]): ReceiptChainRow[] {
  let previous = GENESIS_ROW_HASH;
  return records.map((record, index) => {
    const payload = JSON.stringify({ ...record, sequence: index + 1 });
    const rowHash = computeRowHash(previous, payload);
    previous = rowHash;
    return { sequence: index + 1, payload, rowHash };
  });
}

/** A started row and one prepared row of capsule 1. */
function preparedChain(extra: readonly Record<string, unknown>[] = []): ReceiptChainRow[] {
  return chainOf([
    { type: 'workflow.started', data: { workflowId: 'feat' } },
    { type: 'workflow.prepared', data: { workflowId: 'feat', capsuleVersion: 1, capsuleDigest: CAPSULE, planRecordDigest: PLAN } },
    ...extra,
  ]);
}

/** Signs a prepared body over `chain` with a fresh key. */
function signed(chain: ReceiptChainRow[], patch: Partial<ReceiptBody> = {}): ReceiptFile {
  const head = chain.at(-1);
  if (head === undefined) throw new Error('empty chain');
  const body: ReceiptBody = {
    receiptVersion: RECEIPT_VERSION, streamId: 'feat', capsuleVersion: 1, batchId: null, outcome: null,
    designDigest: PLAN, capsuleDigest: CAPSULE, settlementBundleDigest: null, gitRevision: null, claimedExecutor: null,
    detectedHarness: null, settled: null, head: { sequence: head.sequence, rowHash: head.rowHash }, notice: BOUND_KNOWLEDGE_NOTICE, ...patch,
  };
  const pair = generateKeyPairSync('ed25519');
  const publicKeyPem = pair.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return {
    body,
    chain,
    signature: { algorithm: 'ed25519', keyId: receiptKeyId(publicKeyPem), publicKeyPem, value: signDetached(privateKeyPem, receiptSigningBytes(body)) },
  };
}

describe('prepared receipt', () => {
  /** A prepared receipt verifies, and every check passes. */
  it('PreparedReceipt_VerifiesAgainstItsPreparedRow', () => {
    const verdict = verifyReceipt(signed(preparedChain()));
    expect(verdict.valid).toBe(true);
    expect(verdict.trust).toBe('embedded-key-only');
    expect(verdict.checks.find((check) => check.name === 'settled-row')?.detail).toContain('no settlement');
    expect(verdict.laterSettlements).toBe(0);
  });

  /** A prepared body over a chain that holds a settlement of the same capsule fails settled-row. */
  it('PreparedReceipt_OverSettledChain_Fails', () => {
    const chain = preparedChain([{ type: 'execution.settled', data: { workflowId: 'feat', capsuleVersion: 1, batchId: 'b', outcome: 'settled' } }]);
    const verdict = verifyReceipt(signed(chain));
    expect(verdict.valid).toBe(false);
    expect(verdict.checks.find((check) => check.name === 'settled-row')?.passed).toBe(false);
  });

  /** A body whose capsule digest differs from the prepared row fails prepared-row. */
  it('PreparedReceipt_WrongCapsuleDigest_Fails', () => {
    const verdict = verifyReceipt(signed(preparedChain(), { capsuleDigest: 'c'.repeat(64) }));
    expect(verdict.checks.find((check) => check.name === 'prepared-row')?.passed).toBe(false);
  });

  /** The schema refuses a body with some settlement fields set and others null. */
  it('ReceiptBody_MixedSettlementFields_IsRefused', () => {
    const file = signed(preparedChain());
    expect(ReceiptBodySchema.safeParse(file.body).success).toBe(true);
    expect(ReceiptBodySchema.safeParse({ ...file.body, batchId: 'b' }).success).toBe(false);
    expect(ReceiptBodySchema.safeParse({ ...file.body, settled: { sequence: 2, rowHash: 'd'.repeat(64) } }).success).toBe(false);
  });
});
