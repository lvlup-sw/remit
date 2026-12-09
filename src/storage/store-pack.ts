/**
 * `remit store pack <dir>` and `remit store unpack <dir>` hand one state directory from one session to the next.
 * A pack is a consistent copy: `VACUUM INTO` writes the database as one file with no WAL, and the other files are copied.
 * A manifest names the head of each stream. `unpack` refuses a pack that does not hold each local row with the same row hash.
 * So a handover never drops rows that another session wrote.
 *
 * Both commands run with no open backend. Run them only when no other Remit process uses the same state directory.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { STORE_DB_FILENAME } from '../utils/paths.js';

/** The manifest file of a pack. */
export const PACK_MANIFEST = 'remit-pack.json';

/** The only pack version that this binary writes and reads. */
const PACK_VERSION: 1 = 1;

/** The files of SQLite that the pack does not copy as bytes. */
const DATABASE_FILES: ReadonlySet<string> = new Set([STORE_DB_FILENAME, `${STORE_DB_FILENAME}-wal`, `${STORE_DB_FILENAME}-shm`]);

/** The receipt signing key, relative to the state directory. A test holds it equal to the path that `remit receipt` writes. */
export const PACK_RECEIPT_KEY_PATH = path.join('keys', 'receipt-ed25519.pem');

/** The exit code of a refused or failed command. */
export const STORE_FAILURE_EXIT_CODE = 1;

/** The exit code of a call with an unknown or missing argument. */
export const STORE_USAGE_EXIT_CODE = 2;

const USAGE = 'Usage: remit store pack <dir> | remit store unpack <dir> [--json]\n';

/** The head row of one stream. */
const HeadSchema = z.object({ sequence: z.number().int().positive(), rowHash: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();

/** The manifest of a pack. */
const PackManifestSchema = z.object({
  packVersion: z.literal(PACK_VERSION),
  createdAt: z.string().min(1),
  heads: z.record(z.string(), HeadSchema),
}).strict();
export type PackManifest = z.infer<typeof PackManifestSchema>;

/** One stream head, keyed by stream id. */
export type StreamHeads = Readonly<Record<string, z.infer<typeof HeadSchema>>>;

/** One local stream that a pack does not hold in full. */
export interface DroppedStream {
  readonly streamId: string;
  readonly localSequence: number;
  readonly reason: string;
}

/**
 * The local streams that only record diagnostics of one session: the doctor checks and telemetry.
 * They hold no workflow history, so an unpack replaces them with the rows of the pack and does not refuse for them.
 * A test holds these ids equal to the reserved stream ids of the dispatch core.
 */
export const LOCAL_DIAGNOSTIC_STREAMS: ReadonlySet<string> = new Set(['remit-doctor', 'telemetry']);

/** The head row of each stream of a database file. A missing file has no heads. */
export function headsOf(databaseFile: string): Record<string, z.infer<typeof HeadSchema>> {
  if (!fs.existsSync(databaseFile)) return {};
  const db = new Database(databaseFile, { readonly: true });
  try {
    const rows = db.query<{ streamId: string; sequence: number; row_hash: string }>(
      'SELECT e.streamId, e.sequence, e.row_hash FROM events e JOIN (SELECT streamId, MAX(sequence) AS top FROM events GROUP BY streamId) m ON e.streamId = m.streamId AND e.sequence = m.top ORDER BY e.streamId',
    ).all();
    return Object.fromEntries(rows.map((row) => [row.streamId, { sequence: row.sequence, rowHash: row.row_hash }]));
  } finally {
    db.close();
  }
}

/** The row hash of one row of a database file, or undefined when the row is absent. */
function rowHashAt(databaseFile: string, streamId: string, sequence: number): string | undefined {
  const db = new Database(databaseFile, { readonly: true });
  try {
    return db.query<{ row_hash: string }>('SELECT row_hash FROM events WHERE streamId = ? AND sequence = ?').get(streamId, sequence)?.row_hash;
  } finally {
    db.close();
  }
}

/**
 * The local streams that a pack does not hold in full. A pack keeps a local stream when it holds the local head row with the same row hash.
 * The chain of each stream links each row to the row before it, so an equal head hash proves that each earlier row is equal.
 */
export function droppedStreams(localHeads: StreamHeads, packDatabase: string, packHeads: StreamHeads): DroppedStream[] {
  const dropped: DroppedStream[] = [];
  for (const [streamId, local] of Object.entries(localHeads)) {
    const packed = packHeads[streamId];
    if (packed === undefined) {
      dropped.push({ streamId, localSequence: local.sequence, reason: 'the pack does not hold this stream' });
    } else if (packed.sequence < local.sequence) {
      dropped.push({ streamId, localSequence: local.sequence, reason: `the pack holds rows up to ${packed.sequence} only` });
    } else if (rowHashAt(packDatabase, streamId, local.sequence) !== local.rowHash) {
      dropped.push({ streamId, localSequence: local.sequence, reason: `row ${local.sequence} of the pack has another row hash` });
    }
  }
  return dropped;
}

/** Copies each file and folder of `from` into `to`, except the database files. */
function copyFiles(from: string, to: string): void {
  for (const name of fs.readdirSync(from)) {
    if (DATABASE_FILES.has(name) || name === PACK_MANIFEST) continue;
    fs.cpSync(path.join(from, name), path.join(to, name), { recursive: true, preserveTimestamps: true });
  }
}

/** The real path of `dir`. A part of the path that does not exist yet is joined to the real path of its nearest existing parent. */
function canonicalPath(dir: string): string {
  const resolved = path.resolve(dir);
  let existing = resolved;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  return path.join(fs.realpathSync.native(existing), path.relative(existing, resolved));
}

/**
 * True when one folder is the other, holds the other, or is a file system root. A swap of one then removes the other.
 * The check compares real paths, so a symbolic link to a parent folder does not hide an overlap.
 */
function foldersOverlap(packDir: string, stateDir: string): boolean {
  const pack = canonicalPath(packDir);
  const state = canonicalPath(stateDir);
  return pack === state || pack.startsWith(`${state}${path.sep}`) || state.startsWith(`${pack}${path.sep}`) || pack === path.parse(pack).root;
}

/** True when `dir` is an empty folder or a folder that holds a pack manifest. Pack replaces only such a folder. */
function replaceablePack(dir: string): boolean {
  if (!fs.statSync(dir).isDirectory()) return false;
  return fs.readdirSync(dir).length === 0 || fs.existsSync(path.join(dir, PACK_MANIFEST));
}

/** A new, unique sibling folder of `target` for one operation. Only that operation removes it. */
function siblingTemp(target: string, label: string): string {
  return fs.mkdtempSync(path.join(path.dirname(target), `${path.basename(target)}.${label}-`));
}

/**
 * A new staging folder for `target`, inside a unique holder folder.
 * The holder has mode 0700. The staging folder takes the default mode and the umask, so the swapped folder keeps the usual access.
 */
function stagingFolder(target: string): { readonly holder: string; readonly staged: string } {
  const holder = siblingTemp(target, 'staging');
  const staged = path.join(holder, 'folder');
  fs.mkdirSync(staged);
  return { holder, staged };
}

/**
 * Replaces the folder `target` with the folder `staged`. The earlier folder is removed only after the rename.
 * When the second rename fails, the earlier folder goes back to `target` before the error goes up.
 * The holder folder is removed also when the first rename fails.
 * When the rollback rename also fails, the holder stays, and the error names the path of the earlier folder.
 */
function swapIn(staged: string, target: string): void {
  const holder = siblingTemp(target, 'previous');
  const previous = path.join(holder, 'state');
  let keepHolder = false;
  try {
    const moved = fs.existsSync(target);
    if (moved) fs.renameSync(target, previous);
    try {
      fs.renameSync(staged, target);
    } catch (error) {
      if (moved) {
        try {
          fs.renameSync(previous, target);
        } catch (rollback) {
          keepHolder = true;
          const reason = rollback instanceof Error ? rollback.message : String(rollback);
          throw new Error(`The swap failed, and the earlier folder cannot go back to ${target} (${reason}). It is kept at ${previous}.`, { cause: error });
        }
      }
      throw error;
    }
  } finally {
    if (!keepHolder) fs.rmSync(holder, { recursive: true, force: true });
  }
}

/** The result of a pack or an unpack. */
export type StoreCommandResult =
  | { readonly success: true; readonly data: Readonly<Record<string, unknown>> }
  | { readonly success: false; readonly error: { readonly code: string; readonly message: string; readonly dropped?: readonly DroppedStream[] } };

/** Writes a pack of `stateDir` to `packDir`. An earlier pack at that path is replaced. */
export function packStore(stateDir: string, packDir: string, now: () => Date = () => new Date()): StoreCommandResult {
  const databaseFile = path.join(stateDir, STORE_DB_FILENAME);
  if (!fs.existsSync(databaseFile)) {
    return { success: false, error: { code: 'NO_STORE', message: `The state directory ${stateDir} holds no store.` } };
  }
  const resolvedPack = path.resolve(packDir);
  if (foldersOverlap(resolvedPack, stateDir)) {
    return { success: false, error: { code: 'INVALID_INPUT', message: 'The pack folder must be outside the state directory and must not contain it.' } };
  }
  if (fs.existsSync(resolvedPack) && !replaceablePack(resolvedPack)) {
    return { success: false, error: { code: 'INVALID_INPUT',
      message: `The folder ${resolvedPack} holds files and is not an earlier pack. Name an empty folder, a new folder, or an earlier pack.` } };
  }
  fs.mkdirSync(path.dirname(resolvedPack), { recursive: true });
  const { holder, staged } = stagingFolder(resolvedPack);
  try {
    const stagedDatabase = path.join(staged, STORE_DB_FILENAME);
    const db = new Database(databaseFile);
    try {
      db.exec(`VACUUM INTO '${stagedDatabase.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
    copyFiles(stateDir, staged);
    const manifest: PackManifest = { packVersion: PACK_VERSION, createdAt: now().toISOString(), heads: headsOf(stagedDatabase) };
    fs.writeFileSync(path.join(staged, PACK_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    swapIn(staged, resolvedPack);
    return { success: true, data: { pack: resolvedPack, streams: Object.keys(manifest.heads).length, createdAt: manifest.createdAt } };
  } finally {
    fs.rmSync(holder, { recursive: true, force: true });
  }
}

/**
 * Restores `stateDir` from the pack at `packDir`.
 * It refuses with `UNPACK_WOULD_DROP_ROWS` when a local stream has a row that the pack does not hold with the same row hash.
 * A local diagnostic stream does not refuse. The pack replaces it, and the result names it in `replacedDiagnosticStreams`.
 * It refuses with `UNPACK_WOULD_CHANGE_KEY` when the pack does not hold the local receipt signing key with the same bytes.
 * A receipt writes the key and no event, so the row check alone does not keep the key.
 */
export function unpackStore(stateDir: string, packDir: string): StoreCommandResult {
  if (foldersOverlap(packDir, stateDir)) {
    return { success: false, error: { code: 'INVALID_INPUT', message: 'The pack folder must be outside the state directory and must not contain it.' } };
  }
  const manifestFile = path.join(packDir, PACK_MANIFEST);
  const packDatabase = path.join(packDir, STORE_DB_FILENAME);
  if (!fs.existsSync(manifestFile) || !fs.existsSync(packDatabase)) {
    return { success: false, error: { code: 'NOT_A_PACK', message: `The folder ${packDir} holds no Remit pack.` } };
  }
  let manifest: PackManifest;
  try {
    manifest = PackManifestSchema.parse(JSON.parse(fs.readFileSync(manifestFile, 'utf8')));
  } catch (error) {
    return { success: false, error: { code: 'NOT_A_PACK', message: `The pack manifest is not valid: ${error instanceof Error ? error.message : String(error)}` } };
  }
  const packHeads = headsOf(packDatabase);
  const mismatch = Object.entries(manifest.heads).find(([streamId, head]) => packHeads[streamId]?.rowHash !== head.rowHash);
  if (mismatch !== undefined || Object.keys(packHeads).length !== Object.keys(manifest.heads).length) {
    return { success: false, error: { code: 'NOT_A_PACK', message: 'The pack database does not match its manifest.' } };
  }
  const compared = droppedStreams(headsOf(path.join(stateDir, STORE_DB_FILENAME)), packDatabase, packHeads);
  const dropped = compared.filter((entry) => !LOCAL_DIAGNOSTIC_STREAMS.has(entry.streamId));
  const replacedDiagnostics = compared.filter((entry) => LOCAL_DIAGNOSTIC_STREAMS.has(entry.streamId)).map((entry) => entry.streamId);
  if (dropped.length > 0) {
    return {
      success: false,
      error: {
        code: 'UNPACK_WOULD_DROP_ROWS',
        message: `The pack does not hold ${dropped.length} local stream(s) in full. Pack this store first, or merge the work by settling again.`,
        dropped,
      },
    };
  }
  const localKey = path.join(stateDir, PACK_RECEIPT_KEY_PATH);
  const packKey = path.join(packDir, PACK_RECEIPT_KEY_PATH);
  if (fs.existsSync(localKey) && (!fs.existsSync(packKey) || !fs.readFileSync(localKey).equals(fs.readFileSync(packKey)))) {
    return { success: false, error: { code: 'UNPACK_WOULD_CHANGE_KEY',
      message: 'The pack does not hold the receipt signing key of this store. Receipts signed after the unpack would not verify against the trusted key. Pack this store first.' } };
  }
  const resolvedState = path.resolve(stateDir);
  fs.mkdirSync(path.dirname(resolvedState), { recursive: true });
  const { holder, staged } = stagingFolder(resolvedState);
  try {
    fs.copyFileSync(packDatabase, path.join(staged, STORE_DB_FILENAME));
    copyFiles(packDir, staged);
    swapIn(staged, resolvedState);
  } finally {
    fs.rmSync(holder, { recursive: true, force: true });
  }
  return {
    success: true,
    data: {
      stateDir: resolvedState, streams: Object.keys(packHeads).length, packCreatedAt: manifest.createdAt,
      ...(replacedDiagnostics.length > 0 ? { replacedDiagnosticStreams: replacedDiagnostics } : {}),
    },
  };
}

/**
 * Runs `remit store`. It opens no backend.
 * It exits 0 on success, 1 on a refusal and 2 on a usage error.
 */
export function runStoreCommand(
  args: readonly string[],
  stateDir: string,
  out: (text: string) => void = (text) => process.stdout.write(text),
  err: (text: string) => void = (text) => process.stderr.write(text),
): number {
  const json = args.includes('--json');
  const rest = args.filter((arg) => arg !== '--json');
  const [mode, dir, extra] = rest;
  if ((mode !== 'pack' && mode !== 'unpack') || dir === undefined || dir.startsWith('-') || extra !== undefined) {
    err(USAGE);
    return STORE_USAGE_EXIT_CODE;
  }
  let result: StoreCommandResult;
  try {
    result = mode === 'pack' ? packStore(stateDir, dir) : unpackStore(stateDir, dir);
  } catch (error) {
    result = { success: false, error: { code: 'STORE_COPY_FAILED', message: error instanceof Error ? error.message : String(error) } };
  }
  if (json) {
    out(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.success) {
    out(`${mode === 'pack' ? 'Packed' : 'Unpacked'} ${String(result.data.streams)} stream(s).\n`);
  } else {
    err(`store ${mode}: ${result.error.code}: ${result.error.message}\n`);
    for (const entry of result.error.dropped ?? []) err(`  ${entry.streamId} (row ${entry.localSequence}): ${entry.reason}\n`);
  }
  return result.success ? 0 : STORE_FAILURE_EXIT_CODE;
}
