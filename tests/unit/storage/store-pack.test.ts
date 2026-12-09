/**
 * `store pack` writes a consistent copy of a state directory, and `store unpack` restores it.
 * `unpack` refuses a pack that does not hold each local row with the same row hash, so a handover never drops rows.
 * It also refuses a pack without the local signing key, and a pack folder that overlaps the store through a link.
 * A failed swap puts the store back.
 * @oracle-sources: ../../../src/storage/store-pack.ts, literal state directories and their expected files
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmrf } from '../../../tools/test-helpers/temp-dir.js';
import { LOCAL_DIAGNOSTIC_STREAMS, PACK_MANIFEST, PACK_RECEIPT_KEY_PATH, headsOf, packStore, runStoreCommand, unpackStore } from '../../../src/storage/store-pack.js';
import { DOCTOR_STREAM_ID, TELEMETRY_STREAM } from '../../../src/dispatch/core/infra-streams.js';
import { RECEIPT_KEY_PATH } from '../../../src/verbs/receipt/handler.js';
import { STORE_DB_FILENAME } from '../../../src/utils/paths.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

const dirs: string[] = [];

/** A new empty folder that the test removes after it runs. */
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-pack-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.mocked(fs.renameSync).mockRestore();
  for (const dir of dirs.splice(0)) rmrf(dir);
});

/** A state directory with a WAL-mode events table, a signing key and a bundle file. */
function stateDirWith(rows: readonly (readonly [string, number, string])[]): string {
  const dir = path.join(tempDir(), 'state');
  fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'run-bundles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys', 'receipt-ed25519.pem'), 'key');
  fs.writeFileSync(path.join(dir, 'run-bundles', 'blob'), 'bundle');
  appendRows(dir, rows);
  return dir;
}

/** Appends rows to the events table of a state directory, as stream id, sequence and row hash. */
function appendRows(dir: string, rows: readonly (readonly [string, number, string])[]): void {
  const db = new Database(path.join(dir, STORE_DB_FILENAME));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS events (streamId TEXT NOT NULL, sequence INTEGER NOT NULL, type TEXT NOT NULL, timestamp TEXT NOT NULL, row_hash TEXT NOT NULL, PRIMARY KEY (streamId, sequence))');
  const insert = db.prepare('INSERT INTO events (streamId, sequence, type, timestamp, row_hash) VALUES (?, ?, ?, ?, ?)');
  for (const [streamId, sequence, hash] of rows) insert.run(streamId, sequence, 'workflow.started', '2026-12-08T10:00:00.000Z', hash);
  db.close();
}

const A1 = '1'.repeat(64);
const A2 = '2'.repeat(64);
const B1 = '3'.repeat(64);

describe('store pack', () => {
  /** A pack holds the rows, the other files and a manifest of the stream heads. */
  it('PackStore_CopiesRowsFilesAndHeads', () => {
    const state = stateDirWith([['a', 1, A1], ['a', 2, A2], ['b', 1, B1]]);
    const pack = path.join(tempDir(), 'pack');
    expect(packStore(state, pack, () => new Date('2026-12-08T12:00:00.000Z'))).toMatchObject({ success: true, data: { streams: 2 } });
    expect(fs.readFileSync(path.join(pack, 'keys', 'receipt-ed25519.pem'), 'utf8')).toBe('key');
    expect(fs.readFileSync(path.join(pack, 'run-bundles', 'blob'), 'utf8')).toBe('bundle');
    expect(fs.existsSync(path.join(pack, `${STORE_DB_FILENAME}-wal`))).toBe(false);
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(pack, PACK_MANIFEST), 'utf8'));
    expect(manifest).toEqual({
      packVersion: 1,
      createdAt: '2026-12-08T12:00:00.000Z',
      heads: { a: { sequence: 2, rowHash: A2 }, b: { sequence: 1, rowHash: B1 } },
    });
  });

  /** A pack inside the state directory is refused. */
  it('PackStore_InsideTheStateDirectory_IsRefused', () => {
    const state = stateDirWith([['a', 1, A1]]);
    expect(packStore(state, path.join(state, 'pack'))).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
  });

  /** A folder that holds the state directory is refused, and the state directory stays. */
  it('PackStore_AncestorOfTheStateDirectory_IsRefusedAndKeepsTheStore', () => {
    const state = stateDirWith([['a', 1, A1]]);
    expect(packStore(state, path.dirname(state))).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
    expect(fs.existsSync(path.join(state, STORE_DB_FILENAME))).toBe(true);
  });

  /** A folder with files that is not an earlier pack is refused and keeps its files. An earlier pack is replaced. */
  it('PackStore_FolderThatIsNotAPack_IsRefused_AndAnEarlierPackIsReplaced', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const other = path.join(tempDir(), 'notes');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'keep.txt'), 'keep');
    expect(packStore(state, other)).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
    expect(fs.readFileSync(path.join(other, 'keep.txt'), 'utf8')).toBe('keep');
    const pack = path.join(tempDir(), 'pack');
    expect(packStore(state, pack)).toMatchObject({ success: true });
    expect(packStore(state, pack)).toMatchObject({ success: true });
  });
});

describe('store unpack', () => {
  /** The pack key path is the path that the receipt verb writes. */
  it('PackReceiptKeyPath_IsTheReceiptKeyPath', () => {
    expect(PACK_RECEIPT_KEY_PATH).toBe(RECEIPT_KEY_PATH);
  });

  /** A pack without the local signing key, or with another key, is refused, and the local key stays. */
  it('UnpackStore_PackChangesTheSigningKey_IsRefused', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const pack = path.join(tempDir(), 'pack');
    packStore(state, pack);
    fs.writeFileSync(path.join(pack, PACK_RECEIPT_KEY_PATH), 'other key');
    expect(unpackStore(state, pack)).toMatchObject({ success: false, error: { code: 'UNPACK_WOULD_CHANGE_KEY' } });
    fs.rmSync(path.join(pack, PACK_RECEIPT_KEY_PATH));
    expect(unpackStore(state, pack)).toMatchObject({ success: false, error: { code: 'UNPACK_WOULD_CHANGE_KEY' } });
    expect(fs.readFileSync(path.join(state, PACK_RECEIPT_KEY_PATH), 'utf8')).toBe('key');
  });

  /** A pack path through a link to a parent folder of the store is refused. */
  it('UnpackStore_PackPathThroughALink_IsRefused', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const alias = path.join(tempDir(), 'alias');
    fs.symlinkSync(path.dirname(state), alias);
    const inside = path.join(alias, 'state', 'pack');
    expect(packStore(state, inside)).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
    expect(unpackStore(state, inside)).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
  });

  /** A folder named like a temporary folder of this process is not removed. */
  it('PackStore_PathLikeAStagingFolder_IsKept', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const root = tempDir();
    const lookalike = path.join(root, `pack.staging-${process.pid}`);
    fs.mkdirSync(lookalike);
    fs.writeFileSync(path.join(lookalike, 'keep.txt'), 'keep');
    expect(packStore(state, path.join(root, 'pack'))).toMatchObject({ success: true });
    expect(fs.readFileSync(path.join(lookalike, 'keep.txt'), 'utf8')).toBe('keep');
  });

  /** When the rename in fails, the earlier state directory goes back in place. */
  it('UnpackStore_RenameInFails_RestoresTheStore', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const pack = path.join(tempDir(), 'pack');
    packStore(state, pack);
    const rename = vi.mocked(fs.renameSync);
    const actual = rename.getMockImplementation();
    let calls = 0;
    rename.mockImplementation((from, to) => {
      calls += 1;
      if (calls === 2) throw new Error('rename failed');
      actual?.(from, to);
    });
    expect(() => unpackStore(state, pack)).toThrow('rename failed');
    expect(fs.existsSync(path.join(state, STORE_DB_FILENAME))).toBe(true);
    expect(fs.readdirSync(path.dirname(state)).filter((name) => name !== 'state')).toEqual([]);
  });

  /** When the first rename fails, for example on a mount point, the store stays and no holder folder is left. */
  it('UnpackStore_FirstRenameFails_LeavesNoHolder', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const pack = path.join(tempDir(), 'pack');
    packStore(state, pack);
    vi.mocked(fs.renameSync).mockImplementation(() => {
      throw new Error('EBUSY');
    });
    expect(() => unpackStore(state, pack)).toThrow('EBUSY');
    expect(fs.existsSync(path.join(state, STORE_DB_FILENAME))).toBe(true);
    expect(fs.readdirSync(path.dirname(state)).filter((name) => name !== 'state')).toEqual([]);
  });

  /** When the swap and the rollback both fail, the earlier store stays on disk, and the error names its path. */
  it('UnpackStore_RollbackFails_KeepsTheEarlierStore', async () => {
    const state = stateDirWith([['a', 1, A1]]);
    const pack = path.join(tempDir(), 'pack');
    packStore(state, pack);
    const actual = (await vi.importActual<typeof import('node:fs')>('node:fs')).renameSync;
    let calls = 0;
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      calls += 1;
      if (calls >= 2) throw new Error('EBUSY');
      actual(from, to);
    });
    let message = '';
    try {
      unpackStore(state, pack);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    const kept = /It is kept at (.+)\.$/.exec(message)?.[1];
    expect(kept).toBeDefined();
    expect(fs.existsSync(path.join(kept ?? '', STORE_DB_FILENAME))).toBe(true);
  });

  /** A pack inside the state directory, or a pack that holds it, is refused. The swap then removes neither. */
  it('UnpackStore_PackOverlapsTheStateDirectory_IsRefused', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const inside = path.join(state, 'pack');
    expect(unpackStore(state, inside)).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
    expect(unpackStore(state, path.dirname(state))).toMatchObject({ success: false, error: { code: 'INVALID_INPUT' } });
    expect(fs.existsSync(path.join(state, STORE_DB_FILENAME))).toBe(true);
  });

  /** An unpack into an empty state directory restores the rows and the files. */
  it('UnpackStore_IntoEmptyState_RestoresTheStore', () => {
    const pack = path.join(tempDir(), 'pack');
    packStore(stateDirWith([['a', 1, A1], ['a', 2, A2]]), pack);
    const target = path.join(tempDir(), 'next-state');
    expect(unpackStore(target, pack)).toMatchObject({ success: true, data: { streams: 1 } });
    expect(headsOf(path.join(target, STORE_DB_FILENAME))).toEqual({ a: { sequence: 2, rowHash: A2 } });
    expect(fs.readFileSync(path.join(target, 'keys', 'receipt-ed25519.pem'), 'utf8')).toBe('key');
    expect(fs.existsSync(path.join(target, PACK_MANIFEST))).toBe(false);
  });

  /** Pack and unpack folders get the default folder mode, not the private mode of a temporary folder. */
  it('PackAndUnpack_Folders_UseTheDefaultMode', () => {
    const defaultMode = 0o777 & ~process.umask();
    const pack = path.join(tempDir(), 'pack');
    packStore(stateDirWith([['a', 1, A1]]), pack);
    const target = path.join(tempDir(), 'next-state');
    unpackStore(target, pack);
    expect(fs.statSync(pack).mode & 0o777).toBe(defaultMode);
    expect(fs.statSync(target).mode & 0o777).toBe(defaultMode);
  });

  /** A pack that holds each local row and more rows replaces the local store. */
  it('UnpackStore_PackAheadOfLocal_Replaces', () => {
    const state = stateDirWith([['a', 1, A1]]);
    const pack = path.join(tempDir(), 'pack');
    const ahead = stateDirWith([['a', 1, A1], ['a', 2, A2], ['b', 1, B1]]);
    packStore(ahead, pack);
    expect(unpackStore(state, pack)).toMatchObject({ success: true });
    expect(Object.keys(headsOf(path.join(state, STORE_DB_FILENAME)))).toEqual(['a', 'b']);
  });

  /** A local row that the pack does not hold, or holds with another hash, refuses the unpack and keeps the local store. */
  it('UnpackStore_PackBehindOrForked_IsRefused', () => {
    const pack = path.join(tempDir(), 'pack');
    packStore(stateDirWith([['a', 1, A1]]), pack);
    const ahead = stateDirWith([['a', 1, A1], ['a', 2, A2]]);
    const behind = unpackStore(ahead, pack);
    expect(behind).toMatchObject({ success: false, error: { code: 'UNPACK_WOULD_DROP_ROWS' } });
    expect(headsOf(path.join(ahead, STORE_DB_FILENAME))).toEqual({ a: { sequence: 2, rowHash: A2 } });
    const forked = stateDirWith([['a', 1, B1]]);
    expect(unpackStore(forked, pack)).toMatchObject({ success: false, error: { code: 'UNPACK_WOULD_DROP_ROWS' } });
    const other = stateDirWith([['c', 1, A1]]);
    expect(unpackStore(other, pack)).toMatchObject({ success: false, error: { code: 'UNPACK_WOULD_DROP_ROWS' } });
  });

  /** The diagnostic streams are the reserved doctor and telemetry streams of the dispatch core. */
  it('LocalDiagnosticStreams_AreTheReservedDoctorAndTelemetryStreams', () => {
    expect([...LOCAL_DIAGNOSTIC_STREAMS].sort()).toEqual([DOCTOR_STREAM_ID, TELEMETRY_STREAM].sort());
  });

  /**
   * A local doctor row that differs from the doctor row of the pack does not refuse. The pack replaces it, and the result names the stream.
   * A workflow row that the pack does not hold still refuses in the same unpack.
   */
  it('UnpackStore_ForkedDoctorStream_ReplacesItAndNamesIt', () => {
    const pack = path.join(tempDir(), 'pack');
    packStore(stateDirWith([['a', 1, A1], [DOCTOR_STREAM_ID, 1, A2]]), pack);
    const session = stateDirWith([[DOCTOR_STREAM_ID, 1, B1]]);
    expect(unpackStore(session, pack)).toMatchObject({ success: true, data: { replacedDiagnosticStreams: [DOCTOR_STREAM_ID] } });
    expect(headsOf(path.join(session, STORE_DB_FILENAME))).toEqual({ a: { sequence: 1, rowHash: A1 }, [DOCTOR_STREAM_ID]: { sequence: 1, rowHash: A2 } });
    const withWork = stateDirWith([[DOCTOR_STREAM_ID, 1, B1], ['c', 1, B1]]);
    const refused = unpackStore(withWork, pack);
    expect(refused).toMatchObject({ success: false, error: { code: 'UNPACK_WOULD_DROP_ROWS' } });
    expect(refused.success ? [] : refused.error.dropped?.map((entry) => entry.streamId)).toEqual(['c']);
  });

  /** A folder with no manifest is not a pack. */
  it('UnpackStore_NoManifest_IsRefused', () => {
    expect(unpackStore(path.join(tempDir(), 'state'), tempDir())).toMatchObject({ success: false, error: { code: 'NOT_A_PACK' } });
  });
});

describe('store command', () => {
  /** A missing mode or folder is a usage error. A refusal exits 1. */
  it('RunStoreCommand_ExitCodes', () => {
    const lines: string[] = [];
    const sink = (text: string) => { lines.push(text); };
    expect(runStoreCommand([], tempDir(), sink, sink)).toBe(2);
    expect(runStoreCommand(['pack'], tempDir(), sink, sink)).toBe(2);
    expect(runStoreCommand(['unpack', tempDir(), '--json'], path.join(tempDir(), 'state'), sink, sink)).toBe(1);
    const state = stateDirWith([['a', 1, A1]]);
    expect(runStoreCommand(['pack', path.join(tempDir(), 'pack')], state, sink, sink)).toBe(0);
  });
});
