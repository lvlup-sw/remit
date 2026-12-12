/**
 * The Git side of `remit push` and `remit pull`. This module is the only owner of the Remit ref namespace and of Git writes.
 * It writes blobs, trees and commits into the object database, moves one ref under the Remit namespace, and pushes it.
 * It never changes the working tree, the index, a branch or a commit message. It reads commit trailers and never writes one.
 */

import { processObservationalGitPath } from '../../utils/git-tree.js';
import { spawnCommandSync } from '../../utils/process.js';
import { CAPSULE_TRAILER_KEY } from '../../workflow/capsule/capsule-trailer.js';

/** The ref namespace of Remit. One ref holds the evidence of one workflow. */
const REF_NAMESPACE = 'refs/remit/';

/** The scratch namespace of one fetch. A real run and a dry run both delete the scratch ref. */
const INCOMING_NAMESPACE = 'refs/remit-incoming/';


/** The fixed identity of a ref commit. With the head timestamp as its date, one chain head gives one commit. */
const REF_IDENTITY: { readonly name: string; readonly email: string } = { name: 'Remit', email: 'remit@users.noreply.lvlup.software' };

/** Strict custody checks need unbroken history. Leave local branches and tags untouched. */
export function deepenForPrepare(repoRoot: string): void {
  try {
    if (gitText(repoRoot, ['rev-parse', '--is-shallow-repository']) !== 'true') return;
  } catch { return; }
  git(repoRoot, ['-c', 'core.hooksPath=/dev/null', 'fetch', '--unshallow', '--no-tags', '--no-write-fetch-head',
    '--no-recurse-submodules', '--refmap=', 'origin', 'HEAD']);
}

export function remitRefOf(featureId: string): string {
  return `${REF_NAMESPACE}${featureId}`;
}

/** The commit of the local Remit ref, or undefined when the ref is absent. */
export function localRemitCommit(repoRoot: string, featureId: string): string | undefined {
  try {
    const commit = gitText(repoRoot, ['rev-parse', '--verify', '--quiet', `${remitRefOf(featureId)}^{commit}`]);
    return commit.length > 0 ? commit : undefined;
  } catch {
    return undefined;
  }
}

/** The scratch ref of one fetch. Push and pull read it, then the fetch deletes it. */
export function incomingRefOf(featureId: string): string {
  return `${INCOMING_NAMESPACE}${featureId}`;
}

/** A Git call that failed. `stderr` holds the message of Git. */
export class GitRefError extends Error {
  readonly code: 'GIT_UNAVAILABLE' | 'GIT_FAILED' | 'REF_DIVERGED' | 'REF_MOVED';
  constructor(code: GitRefError['code'], message: string) {
    super(message);
    this.name = 'GitRefError';
    this.code = code;
  }
}

/** One file of a ref tree: its path in the tree and its bytes. A path has at most one directory level. */
export interface RefFile {
  readonly path: string;
  readonly bytes: Buffer;
}

/** The Git executable, or a typed failure when no usable Git is on the path. */
function gitPath(): string {
  const found = processObservationalGitPath();
  if (found === undefined) throw new GitRefError('GIT_UNAVAILABLE', 'No usable Git executable is on the path.');
  return found;
}

/** The time limit of one Git command. A remote that stops responding then gives `GIT_FAILED`, and the call does not block. */
const GIT_TIMEOUT_MS = 300_000;

/** The variables that select a repository or an object store. Each one can make Git ignore `repoRoot`, so the child gets none of them. */
const REPOSITORY_VARIABLES: readonly string[] = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX',
];

/** The environment of a Git child: the process environment with no repository selection and no terminal prompt. */
function gitEnvironment(extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of REPOSITORY_VARIABLES) delete env[name];
  return { ...env, GIT_TERMINAL_PROMPT: '0', ...extra };
}

/**
 * Runs one Git command in `repoRoot` with no terminal prompt. A non-zero exit or a timeout throws `GIT_FAILED` with the reason.
 * The output is read as latin1, which maps each byte to one character, so the returned bytes are exact.
 */
function git(repoRoot: string, args: readonly string[], options: { readonly input?: Buffer; readonly env?: Readonly<Record<string, string>>; readonly reportStdout?: boolean } = {}): Buffer {
  const result = spawnCommandSync(gitPath(), ['-C', repoRoot, ...args], {
    encoding: 'latin1',
    ...(options.input === undefined ? {} : { input: options.input }),
    env: gitEnvironment(options.env),
    timeout: GIT_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error !== undefined) throw new GitRefError('GIT_FAILED', `git ${args[0] ?? ''} did not run: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = Buffer.from(result.stderr, 'latin1').toString('utf8').trim();
    const stdout = options.reportStdout === true ? Buffer.from(result.stdout, 'latin1').toString('utf8').trim() : '';
    const detail = [stderr, stdout].filter((part) => part !== '').join('\n');
    throw new GitRefError('GIT_FAILED', `git ${args[0] ?? ''} exited ${String(result.status)}: ${detail}`);
  }
  return Buffer.from(result.stdout, 'latin1');
}

/** The trimmed text output of one Git command. */
function gitText(repoRoot: string, args: readonly string[], options?: Parameters<typeof git>[2]): string {
  return git(repoRoot, args, options).toString('utf8').trim();
}

/**
 * Fetches one exact ref into the scratch namespace and returns its commit.
 * It returns undefined when Git exits 128 because the remote holds no such ref.
 * A real run then moves the confirmed ref to that commit and deletes the scratch ref.
 * A dry run deletes the scratch ref and moves nothing.
 * An empty refmap stops a configured fetch mapping, so the fetch moves no other ref.
 */
export function fetchRemitRef(repoRoot: string, remote: string, featureId: string, options: { readonly moveRef: boolean } = { moveRef: true }): string | undefined {
  const ref = remitRefOf(featureId);
  const incoming = incomingRefOf(featureId);
  try {
    git(repoRoot, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, `+${ref}:${incoming}`], { env: { LC_ALL: 'C' } });
  } catch (error) {
    if (missingRemoteRef(error, ref)) return undefined;
    throw error;
  }
  try {
    const commit = gitText(repoRoot, ['rev-parse', '--verify', `${incoming}^{commit}`]);
    if (options.moveRef) moveConfirmedRef(repoRoot, ref, commit);
    return commit;
  } finally {
    git(repoRoot, ['update-ref', '-d', incoming]);
  }
}

/** Exit 128 with the missing-ref text means the remote holds no such ref. Any other failure stays a Git failure. */
function missingRemoteRef(error: unknown, ref: string): boolean {
  return error instanceof GitRefError
    && error.code === 'GIT_FAILED'
    && error.message.includes('exited 128')
    && error.message.includes(`couldn't find remote ref ${ref}`);
}

/** The commit of a local ref, or undefined when the repository holds no such ref. */
function confirmedRef(repoRoot: string, ref: string): string | undefined {
  try {
    return gitText(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch (error) {
    if (error instanceof GitRefError) return undefined;
    throw error;
  }
}

/** Moves the confirmed ref to `commit`. The old value is the compare-and-swap when the ref already exists. */
function moveConfirmedRef(repoRoot: string, ref: string, commit: string): void {
  const old = confirmedRef(repoRoot, ref);
  if (old === commit) return;
  git(repoRoot, old === undefined ? ['update-ref', ref, commit] : ['update-ref', ref, commit, old]);
}

/** The bytes of one file of a ref commit, or undefined when the tree holds no such file. */
export function readRefFile(repoRoot: string, commit: string, filePath: string): Buffer | undefined {
  const listed = gitText(repoRoot, ['ls-tree', commit, '--', filePath]);
  if (listed === '') return undefined;
  return git(repoRoot, ['cat-file', 'blob', `${commit}:${filePath}`]);
}

/** Writes one tree from `entries` and returns its object id. */
function writeTree(repoRoot: string, entries: readonly { readonly mode: string; readonly type: 'blob' | 'tree'; readonly id: string; readonly name: string }[]): string {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const input = Buffer.from(sorted.map((entry) => `${entry.mode} ${entry.type} ${entry.id}\t${entry.name}\n`).join(''), 'utf8');
  return gitText(repoRoot, ['mktree'], { input });
}

/**
 * Writes the files as one commit object and returns its id. It does not move a ref.
 * The parent is the previous ref commit, so the history of the ref is the evidence chain.
 */
export function writeRefCommit(repoRoot: string, files: readonly RefFile[], parent: string | undefined, message: string, timestamp: string): string {
  const top: { mode: string; type: 'blob' | 'tree'; id: string; name: string }[] = [];
  const nested = new Map<string, { mode: string; type: 'blob'; id: string; name: string }[]>();
  for (const file of files) {
    const id = gitText(repoRoot, ['hash-object', '-w', '--stdin'], { input: file.bytes });
    const parts = file.path.split('/');
    if (parts.length === 1) top.push({ mode: '100644', type: 'blob', id, name: file.path });
    else if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
      const list = nested.get(parts[0]) ?? [];
      list.push({ mode: '100644', type: 'blob', id, name: parts[1] });
      nested.set(parts[0], list);
    } else throw new GitRefError('GIT_FAILED', `The ref file path '${file.path}' has more than one directory level.`);
  }
  for (const [name, entries] of nested) top.push({ mode: '040000', type: 'tree', id: writeTree(repoRoot, entries), name });
  const tree = writeTree(repoRoot, top);
  const date = `${Math.floor(Date.parse(timestamp) / 1000)} +0000`;
  const env = {
    GIT_AUTHOR_NAME: REF_IDENTITY.name, GIT_AUTHOR_EMAIL: REF_IDENTITY.email, GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: REF_IDENTITY.name, GIT_COMMITTER_EMAIL: REF_IDENTITY.email, GIT_COMMITTER_DATE: date,
  };
  const args = ['commit-tree', tree, ...(parent === undefined ? [] : ['-p', parent]), '-m', message];
  return gitText(repoRoot, args, { env });
}

/**
 * Pushes `commit` to the ref of one workflow on `remote` without force, then moves the local ref to it.
 * A remote that moved since the fetch rejects the push, and the call throws `REF_DIVERGED`. The push sends no tag.
 */
export function pushRemitRef(repoRoot: string, remote: string, featureId: string, commit: string): void {
  const ref = remitRefOf(featureId);
  try {
    git(repoRoot, ['push', '--quiet', '--porcelain', '--no-follow-tags', remote, `${commit}:${ref}`]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/non-fast-forward|fetch first|rejected/u.test(message)) {
      throw new GitRefError('REF_DIVERGED', `The remote ref ${ref} moved since the fetch: ${message}`);
    }
    throw error;
  }
  git(repoRoot, ['update-ref', ref, commit]);
}

/**
 * Deletes the remote ref when it still points at `expected`, then deletes the local ref.
 * A remote that moved since `expected` was read throws `REF_MOVED` and leaves both refs in place.
 */
export function deleteRemitRef(repoRoot: string, remote: string, featureId: string, expected: string): void {
  const ref = remitRefOf(featureId);
  try {
    git(repoRoot, ['push', '--quiet', '--porcelain', '--no-follow-tags', `--force-with-lease=${ref}:${expected}`, remote, `:${ref}`], { reportStdout: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/stale info/iu.test(message)) throw new GitRefError('REF_MOVED', `The remote ref ${ref} moved since the fetch.`);
    throw error;
  }
  if (localRemitCommit(repoRoot, featureId) !== undefined) git(repoRoot, ['update-ref', '-d', ref]);
}

/** One commit of a range with the values of its capsule trailer. */
export interface CommitTrailers {
  readonly commit: string;
  readonly capsuleDigests: readonly string[];
}

/** The capsule trailer values of each commit in `base..head`, oldest first. A merge commit is a commit of the range, so it is in the list. */
export function capsuleTrailersOf(repoRoot: string, base: string, head: string): CommitTrailers[] {
  const format = `%H%x1f%(trailers:key=${CAPSULE_TRAILER_KEY},valueonly,separator=%x1e)%x1d`;
  const text = git(repoRoot, ['log', '--reverse', `--format=${format}`, `${base}..${head}`]).toString('utf8');
  return text.split('\x1d').map((entry) => entry.trim()).filter((entry) => entry !== '').map((entry) => {
    const [commit = '', values = ''] = entry.split('\x1f');
    return { commit, capsuleDigests: values.split('\x1e').map((value) => value.trim()).filter((value) => value !== '') };
  });
}

/**
 * The commits in a range whose trailer is absent or names a capsule outside `expected`.
 * A commit that carries the expected digest and also another digest is in the list.
 */
export function commitsMissingCapsule(commits: readonly CommitTrailers[], expected: ReadonlySet<string>): CommitTrailers[] {
  return commits.filter((entry) => entry.capsuleDigests.length === 0 || entry.capsuleDigests.some((value) => !expected.has(value)));
}

/**
 * The remote name and its URL with any user and password removed.
 * A name that is already a URL is redacted and is not looked up.
 */
export function publicRemoteOf(repoRoot: string, remote: string): { readonly remote: string; readonly remoteUrl: string } {
  const raw = /^[a-z][a-z0-9+.-]*:\/\//iu.test(remote) ? remote : remoteUrlOf(repoRoot, remote);
  return { remote: redactUserinfo(remote), remoteUrl: redactUserinfo(raw ?? remote) };
}

/** The URL of a configured remote, or undefined when Git cannot read it. */
function remoteUrlOf(repoRoot: string, remote: string): string | undefined {
  try {
    return gitText(repoRoot, ['remote', 'get-url', remote]);
  } catch (error) {
    if (error instanceof GitRefError) return undefined;
    throw error;
  }
}

/** Removes the user and the password from an http or ssh URL. A name that is not a URL stays as it is. */
function redactUserinfo(value: string): string {
  try {
    const url = new URL(value);
    if (url.username === '' && url.password === '') return value;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return value;
  }
}

/** The commit of a revision in `repoRoot`. */
export function resolveCommit(repoRoot: string, revision: string): string {
  return gitText(repoRoot, ['rev-parse', '--verify', `${revision}^{commit}`]);
}

/** The root of the work tree and the common Git directory of `repoRoot`, as absolute paths. */
export function observeCheckout(repoRoot: string): { readonly toplevel: string; readonly repository: string } {
  const toplevel = gitText(repoRoot, ['rev-parse', '--show-toplevel']);
  const repository = gitText(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return { toplevel, repository };
}
