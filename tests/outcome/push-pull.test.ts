/**
 * Outcome test for `remit push` and `remit pull`, run through the compiled binary.
 *
 * A workflow prepared with state directory A is pushed to a bare remote, pulled into an empty state directory B,
 * settled there and pushed back. The last receipt on the ref verifies the whole chain.
 * A changed byte, an unknown key or a wrong plan digest refuses with a typed code and leaves state B unchanged.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { execFileAsync } from '../../tools/test-helpers/spawn.js';
import {
  implementAndSettleFeature,
  prepareApprovedFeature,
  runCli,
  runGit,
  withOutcomeWorkspace,
  type CliRunResult,
  type OutcomeWorkspace,
} from './_helpers/cli-workflow.js';

/** The data of a successful JSON envelope. */
function dataOf(result: CliRunResult): Record<string, unknown> {
  expect(result.json?.success, `${result.stdout}\n${result.stderr}`).toBe(true);
  return result.json?.data as Record<string, unknown>;
}

/** The error code of a refused JSON envelope. */
function codeOf(result: CliRunResult): string | undefined {
  expect(result.json?.success, `${result.stdout}\n${result.stderr}`).toBe(false);
  return (result.json?.error as { code?: string } | undefined)?.code;
}

/** Lists the files of a state directory with their sizes, so a test can show that a refusal wrote nothing. */
function snapshot(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!entry.name.endsWith('-shm') && !entry.name.endsWith('-wal')) out.push(`${path.relative(dir, full)}:${fs.statSync(full).size}`);
    }
  };
  walk(dir);
  return out.sort();
}

/** Adds a bare remote named origin to the workspace repository. */
async function withRemote(ws: OutcomeWorkspace): Promise<string> {
  const remote = path.join(ws.root, 'remote.git');
  await runGit(ws.root, ['init', '-q', '--bare', remote]);
  await runGit(ws.repo, ['remote', 'add', 'origin', remote]);
  return remote;
}

describe('push and pull outcome', () => {
  /** Prepare on A, pull and settle on B, push back, and verify the last receipt of the ref. */
  it('PushPull_PreparedOnA_SettledOnB_ChainVerifies', async () => {
    await withOutcomeWorkspace(async (ws) => {
      const remote = await withRemote(ws);
      const featureId = 'outcome-push-pull';
      const prepared = await prepareApprovedFeature(ws, featureId);
      expect(prepared.result.status, `${prepared.result.stdout}\n${prepared.result.stderr}`).toBe(0);
      const { capsule, capsuleVersion } = prepared.result.json?.data as { capsuleVersion: number; capsule: Record<string, unknown> };

      const pushedA = dataOf(await runCli(ws, ['push', '-f', featureId, '--json']));
      expect(pushedA).toMatchObject({ pushed: true, upToDate: false, outcome: null, settled: null, parent: null });
      expect(pushedA.trailer).toBe(`Remit-Capsule: ${String(pushedA.capsuleDigest)}`);
      const again = dataOf(await runCli(ws, ['push', '-f', featureId, '--json']));
      expect(again).toMatchObject({ pushed: false, upToDate: true, commit: pushedA.commit });

      const keyPath = path.join(ws.root, 'author.pem');
      fs.writeFileSync(keyPath, String(pushedA.publicKeyPem));
      const wsB: OutcomeWorkspace = { ...ws, stateDir: path.join(ws.root, 'state-b') };
      fs.mkdirSync(wsB.stateDir, { recursive: true });

      const pulled = dataOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', keyPath, '--plan-digest', ws.planDigest, '--json']));
      expect(pulled).toMatchObject({ pulled: true, commit: pushedA.commit, capsuleDigest: pushedA.capsuleDigest, checkout: { matches: true } });
      expect(pulled.imported).toBe(pulled.rows);
      const repeat = dataOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', keyPath, '--json']));
      expect(repeat.imported).toBe(0);
      const unchanged = dataOf(await runCli(wsB, ['push', '-f', featureId, '--json']));
      expect(unchanged).toMatchObject({ pushed: false, upToDate: true, commit: pushedA.commit, keyId: pushedA.keyId });

      const settled = await implementAndSettleFeature(wsB, featureId, capsuleVersion, capsule);
      expect(settled.result.status, `${settled.result.stdout}\n${settled.result.stderr}`).toBe(0);

      const pushedB = dataOf(await runCli(wsB, ['push', '-f', featureId, '--json']));
      expect(pushedB).toMatchObject({ pushed: true, parent: pushedA.commit, outcome: 'settled' });
      expect(await runGit(ws.repo, ['rev-parse', `${String(pushedB.commit)}^`])).toBe(pushedA.commit);

      const receiptPath = path.join(ws.root, 'ref-receipt.json');
      fs.writeFileSync(receiptPath, await runGit(remote, ['cat-file', 'blob', `refs/remit/${featureId}:receipt.json`]));
      const stewardKey = path.join(ws.root, 'steward.pem');
      fs.writeFileSync(stewardKey, String(pushedB.publicKeyPem));
      const verified = await runCli(ws, ['verify-receipt', receiptPath, '--trusted-key', stewardKey, '--json']);
      expect(verified.status, `${verified.stdout}\n${verified.stderr}`).toBe(0);
      expect(verified.json).toMatchObject({ valid: true, trust: 'pinned-key', laterSettlements: 0 });

      const backOnA = dataOf(await runCli(ws, ['pull', '-f', featureId, '--trusted-keys', stewardKey, '--json']));
      expect(backOnA.imported).toBeGreaterThan(0);
      expect(backOnA.outcome).toBe('settled');
    });
  });

  /** A changed bundle byte, an unknown key, a wrong plan digest and a commit with no trailer each refuse, and B stays unchanged. */
  it('Pull_TamperedOrUntrusted_RefusesAndWritesNothing', async () => {
    await withOutcomeWorkspace(async (ws) => {
      const remote = await withRemote(ws);
      const featureId = 'outcome-pull-refusals';
      const prepared = await prepareApprovedFeature(ws, featureId);
      expect(prepared.result.status, `${prepared.result.stdout}\n${prepared.result.stderr}`).toBe(0);
      const pushed = dataOf(await runCli(ws, ['push', '-f', featureId, '--json']));
      const keyPath = path.join(ws.root, 'author.pem');
      fs.writeFileSync(keyPath, String(pushed.publicKeyPem));
      const otherKey = path.join(ws.root, 'other.pem');
      fs.writeFileSync(otherKey, (await import('node:crypto')).generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString());

      const wsB: OutcomeWorkspace = { ...ws, stateDir: path.join(ws.root, 'state-b') };
      fs.mkdirSync(wsB.stateDir, { recursive: true });
      await runCli(wsB, ['doctor', '--json']);
      const before = snapshot(wsB.stateDir);

      expect(codeOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', otherKey, '--json']))).toBe('UNTRUSTED_AUTHOR');
      expect(codeOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', keyPath, '--plan-digest', 'f'.repeat(64), '--json']))).toBe('PLAN_DIGEST_MISMATCH');
      await runGit(ws.repo, ['commit', '-q', '--allow-empty', '-m', 'work with no capsule trailer']);
      expect(codeOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', keyPath, '--head', 'HEAD', '--json']))).toBe('TRAILER_MISMATCH');
      await runGit(ws.repo, ['commit', '-q', '--allow-empty', '-m', `work under the capsule\n\n${String(pushed.trailer)}`]);
      await runGit(ws.repo, ['reset', '-q', '--soft', 'HEAD~2']);
      await runGit(ws.repo, ['commit', '-q', '--allow-empty', '-m', `work under the capsule\n\n${String(pushed.trailer)}`]);
      const trailed = dataOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', keyPath, '--head', 'HEAD', '--dry-run', '--json']));
      expect(trailed).toMatchObject({ pulled: false, trailerCommits: 1 });
      expect(trailed.imported).toBe(trailed.rows);
      expect(snapshot(wsB.stateDir)).toEqual(before);

      const commit = String(pushed.commit);
      const bundles = (await runGit(remote, ['ls-tree', '--name-only', `${commit}:bundles`])).split('\n').filter((name) => name !== '');
      const first = bundles[0];
      if (first === undefined) throw new Error('The ref holds no bundle.');
      const bytes = Buffer.from(await runGit(remote, ['cat-file', 'blob', `${commit}:bundles/${first}`]));
      const changed = Buffer.from(bytes);
      changed[changed.length - 2] = (changed[changed.length - 2] ?? 0) ^ 1;
      const work = path.join(ws.root, 'tamper');
      await runGit(ws.root, ['clone', '-q', remote, work]);
      await runGit(work, ['fetch', '-q', 'origin', `refs/remit/${featureId}:refs/remit/${featureId}`]);
      fs.writeFileSync(path.join(ws.root, 'blob'), changed);
      const blob = await runGit(work, ['hash-object', '-w', path.join(ws.root, 'blob')]);
      const receiptBlob = await runGit(work, ['rev-parse', `${commit}:receipt.json`]);
      const others = bundles.slice(1).map(async (name) => `100644 blob ${await runGit(work, ['rev-parse', `${commit}:bundles/${name}`])}\t${name}`);
      const bundleTree = await runGitInput(work, ['mktree'], [`100644 blob ${blob}\t${first}`, ...(await Promise.all(others))].join('\n') + '\n');
      const tree = await runGitInput(work, ['mktree'], `100644 blob ${receiptBlob}\treceipt.json\n040000 tree ${bundleTree}\tbundles\n`);
      const forged = await runGit(work, ['commit-tree', tree, '-p', commit, '-m', 'forged']);
      await runGit(work, ['push', '-q', 'origin', `${forged}:refs/remit/${featureId}`]);

      expect(codeOf(await runCli(wsB, ['pull', '-f', featureId, '--trusted-keys', keyPath, '--json']))).toBe('CUSTODY_CORRUPT');
      expect(snapshot(wsB.stateDir)).toEqual(before);
    });
  });
});

/** Runs git with text on stdin and returns the trimmed stdout. */
async function runGitInput(cwd: string, args: readonly string[], input: string): Promise<string> {
  return (await execFileAsync('git', args, { cwd, input })).trim();
}
