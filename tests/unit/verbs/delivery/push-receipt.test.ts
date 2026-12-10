/**
 * The receipt that push signs names the latest prepared capsule of the stream.
 * A settlement of an earlier capsule does not bind it, so a pull of the new capsule matches its approved plan digest.
 * @oracle-sources: authored prepared and settled rows, the digests that the rows name
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EventStore } from '../../../../src/events/store.js';
import { buildReceipt } from '../../../../src/verbs/receipt/handler.js';
import { makeTempDir, rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';

const close: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of close.splice(0).reverse()) await fn(); });

describe('push receipt', () => {
  /** After capsule 1 settles and capsule 2 is prepared, the push receipt names capsule 2 with null settlement fields. */
  it('PushReceipt_AfterANewCapsule_NamesTheLatestPreparedCapsule', async () => {
    const root = makeTempDir('push-receipt-'); close.push(() => rmrfAsync(root));
    const events = new EventStore(root); await events.initialize(); close.push(() => events.close());
    const prepared = (capsuleVersion: number, digit: string) => ({ type: 'workflow.prepared', schemaVersion: '1.0',
      data: { workflowId: 'feat', capsuleVersion, capsuleDigest: digit.repeat(64), planRecordDigest: String(capsuleVersion).repeat(64) } });
    await events.append('feat', prepared(1, 'a'));
    await events.append('feat', { type: 'execution.settled', schemaVersion: '1.0', data: { workflowId: 'feat', capsuleVersion: 1, batchId: 'b1', outcome: 'settled' } });
    await events.append('feat', prepared(2, 'c'));
    const ctx = { stateDir: root, eventStore: events };

    const built = await buildReceipt(ctx, 'feat', { requireSettlement: false });
    if (built.kind !== 'receipt') throw new Error(JSON.stringify(built));
    expect(built.receipt.body).toMatchObject({ capsuleVersion: 2, capsuleDigest: 'c'.repeat(64), designDigest: '2'.repeat(64), outcome: null, settled: null });
  });
});
