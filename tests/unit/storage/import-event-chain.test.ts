/**
 * The chain import loads the rows of one stream from another store with their row hashes.
 * The local rows must be a prefix of the imported rows. A refusal writes nothing.
 * @oracle-sources: rows that the event store appends, and row hashes recomputed from the genesis hash
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { EventStore } from '../../../src/events/store.js';
import { ChainImportError, type EventChainRow } from '../../../src/storage/backend.js';
import { firstChainBreak } from '../../../src/lifecycle/receipt.js';
import { rmrfAsync } from '../../../tools/test-helpers/temp-dir.js';

let dirA: string;
let dirB: string;
let storeA: EventStore;
let storeB: EventStore;

beforeEach(async () => {
  dirA = await mkdtemp(path.join(tmpdir(), 'import-chain-a-'));
  dirB = await mkdtemp(path.join(tmpdir(), 'import-chain-b-'));
  storeA = new EventStore(dirA);
  storeB = new EventStore(dirB);
});

afterEach(async () => {
  storeA.close();
  storeB.close();
  await rmrfAsync(dirA);
  await rmrfAsync(dirB);
});

/** The stored chain of one stream. */
function chainOf(store: EventStore, streamId: string): EventChainRow[] {
  const backend = store.getReadBackend();
  if (backend.readEventChain === undefined) throw new Error('The SQLite backend reads no chain.');
  return backend.readEventChain(streamId);
}

/** Imports rows into a store through its backend. */
function importInto(store: EventStore, streamId: string, rows: readonly EventChainRow[]): number {
  const backend = store.getReadBackend();
  if (backend.importEventChain === undefined) throw new Error('The SQLite backend imports no chain.');
  return backend.importEventChain(streamId, rows);
}

/** The refusal reason of an import, or undefined when it succeeds. */
function refusalOf(store: EventStore, streamId: string, rows: readonly EventChainRow[]): string | undefined {
  try {
    importInto(store, streamId, rows);
    return undefined;
  } catch (error) {
    if (error instanceof ChainImportError) return error.reason;
    throw error;
  }
}

/** Writes three rows to stream `s` of store A. */
async function seedA(): Promise<EventChainRow[]> {
  await storeA.append('s', { type: 'task.assigned', data: { i: 0 } });
  await storeA.append('s', { type: 'task.assigned', data: { i: 1 } });
  await storeA.append('s', { type: 'task.assigned', data: { i: 2 } });
  return chainOf(storeA, 's');
}

describe('chain import', () => {
  /** An empty store gets the same chain, and a later append extends it. */
  it('Import_IntoEmptyStore_KeepsPayloadsAndHashes', async () => {
    const rows = await seedA();
    expect(importInto(storeB, 's', rows)).toBe(3);
    expect(chainOf(storeB, 's')).toEqual(rows);
    expect(storeB.getReadBackend().getSequence('s')).toBe(3);
    await storeB.append('s', { type: 'task.assigned', data: { i: 3 } });
    const extended = chainOf(storeB, 's');
    expect(extended).toHaveLength(4);
    expect(firstChainBreak(extended)).toBeUndefined();
  });

  /** A local prefix takes only the new rows, and a repeat import inserts nothing. */
  it('Import_OverPrefix_InsertsOnlyNewRows', async () => {
    const rows = await seedA();
    importInto(storeB, 's', rows.slice(0, 2));
    expect(importInto(storeB, 's', rows)).toBe(1);
    expect(importInto(storeB, 's', rows)).toBe(0);
    expect(chainOf(storeB, 's')).toEqual(rows);
  });

  /** A changed payload byte, a wrong hash, a gap and a divergent local stream each refuse and write nothing. */
  it('Import_RefusedRows_LeaveStoreUnchanged', async () => {
    const rows = await seedA();
    importInto(storeB, 's', rows.slice(0, 1));
    const before = chainOf(storeB, 's');

    const changed = rows.map((row) => row.sequence === 3 ? { ...row, payload: row.payload.replace('"i":2', '"i":7') } : row);
    expect(refusalOf(storeB, 's', changed)).toBe('hash-mismatch');
    const wrongHash = rows.map((row) => row.sequence === 2 ? { ...row, rowHash: '0'.repeat(64) } : row);
    expect(refusalOf(storeB, 's', wrongHash)).toBe('hash-mismatch');
    expect(refusalOf(storeB, 's', [rows[0], rows[2]].filter((row) => row !== undefined))).toBe('not-contiguous');
    expect(refusalOf(storeB, 'other', [{ sequence: 1, payload: '[1]', rowHash: '0'.repeat(64) }])).toBe('malformed-payload');
    expect(chainOf(storeB, 's')).toEqual(before);
    expect(chainOf(storeB, 'other')).toEqual([]);

    await storeB.append('s', { type: 'task.assigned', data: { i: 99 } });
    const local = chainOf(storeB, 's');
    expect(refusalOf(storeB, 's', rows)).toBe('diverged');
    expect(chainOf(storeB, 's')).toEqual(local);
  });

  /** A local stream longer than the imported rows refuses, because the imported rows do not hold the local head. */
  it('Import_ShorterThanLocal_Refuses', async () => {
    const rows = await seedA();
    importInto(storeB, 's', rows);
    expect(refusalOf(storeB, 's', rows.slice(0, 2))).toBe('diverged');
  });

  /** A check-only import runs every check, returns the count that an import inserts, and writes nothing. */
  it('Import_CheckOnly_RefusesTheSameRowsAndWritesNothing', async () => {
    const rows = await seedA();
    const backend = storeB.getReadBackend();
    if (backend.importEventChain === undefined) throw new Error('The SQLite backend imports no chain.');
    expect(backend.importEventChain('s', rows, { checkOnly: true })).toBe(3);
    expect(chainOf(storeB, 's')).toEqual([]);
    const noTimestamp = rows.map((row) => row.sequence === 2 ? { ...row, payload: row.payload.replace(/"timestamp":"[^"]*",?/u, '') } : row);
    expect(() => backend.importEventChain?.('s', noTimestamp, { checkOnly: true })).toThrow(ChainImportError);
    expect(chainOf(storeB, 's')).toEqual([]);
  });
});
