/**
 * Multi-dimensional benchmark for Priorities 6 and 7.
 * Measures hybrid semantic plus 1-hop import-neighborhood reads over 20 KB records and Merkle slice isolation.
 * @oracle-sources: ../../src/projections/views/design-units/read.ts, ../../src/contract/capsule/capsule-digest.ts
 */
import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  changedTasksBetweenMerkle,
  computeCapsuleMerkle,
} from '../../src/contract/capsule/capsule-digest.js';
import type { RemitCapsuleV1 } from '../../src/contract/capsule/remit-capsule.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../src/dispatch/dispatch-context.js';
import { EventStore } from '../../src/events/store.js';
import { handleDesign } from '../../src/projections/views/design-units/read.js';
import { dispatch as testgen } from '../../src/testgen/contract/operations.js';
import { qualifiedVersions } from '../../src/testgen/contract/targets.js';
import { ACTION_HANDLERS } from '../../src/verbs/composite.js';
import { productionExecuteDeps } from '../../src/verbs/execute/executor.js';
import { handlePrepare, type PrepareDeps } from '../../src/verbs/prepare/handler.js';
import type { PreparedCapsuleReceipt } from '../../src/verbs/prepare/types.js';
import { handleSettle } from '../../src/verbs/settle/handler.js';
import { SettlementReceiptData } from '../../src/verbs/settle/schemas.js';
import { createInMemoryResolver } from '../../src/workflow/capabilities/resolver.js';
import type { DecisionCheck } from '../../src/workflow/design-record/decision-check.js';
import type { DesignTask } from '../../src/workflow/design-record/schema.js';
import { makeTempDir, rmrfAsync } from '../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../helpers/capsule/prepared-authority.js';
import { scopedRepository, type ScopedRepository } from '../helpers/scoped-repository.js';

vi.mock('bun:sqlite', async () => import('../helpers/fixtures/bun-sqlite-node.js'));

const LARGE_RECORD_BYTES = 20 * 1024;
const MAX_MEDIAN_SHARE = 0.15;
const MAX_MEDIAN_MS = 300;
const SETUP_TIMEOUT_MS = 180_000;
const CASE_TIMEOUT_MS = 60_000;
const TASK_COUNTS = [48, 96, 160] as const;
const CAPS = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'subagent:spawn', 'admission:issue-gate-evidence'];
const WRITERS = [
  'append',
  'appendValidated',
  'batchAppend',
  'appendTrailAtomically',
  'replaceDesignUnits',
  'advanceDesignUnits',
  'registerStream',
  'refreshSequence',
] as const;

/** Prepared large record metadata with its compiled capsule and byte size. */
interface PreparedLargeRecord {
  readonly stream: string;
  readonly bytes: number;
  readonly taskCount: number;
  readonly capsule: RemitCapsuleV1;
  readonly webhookFile: string;
}

let root = '';
let stateDir = '';
let events: EventStore;
let repo: ScopedRepository;
let ctx: DispatchContext;
const records: PreparedLargeRecord[] = [];
const writes = new Map<string, number>();

/** Wrap EventStore mutating methods to verify design reads write zero rows. */
function countWrites(store: EventStore): void {
  for (const name of WRITERS) {
    const original = store[name].bind(store) as (...args: unknown[]) => unknown;
    Object.defineProperty(store, name, {
      configurable: true,
      value: (...args: unknown[]) => {
        writes.set(name, (writes.get(name) ?? 0) + 1);
        return original(...args);
      },
    });
  }
}

/** Return total EventStore writes recorded since last clear. */
function writeCount(): number {
  return [...writes.values()].reduce((sum, count) => sum + count, 0);
}

/** Compute median of a non-empty numeric sample. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? Number.NaN;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Compute Git blob sha1 digest for baseRuns coordinates. */
function gitBlobDigest(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, 'utf8');
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

/** Build one large typed design record exceeding 20 KB with a webhook entrypoint task. */
function buildLargeDesign(title: string, taskCount: number, webhookFile: string): string {
  const requirementCount = Math.ceil(taskCount / 4);
  const requirements = Array.from({ length: requirementCount }, (_, idx) => `DR-${idx + 1}`);
  const tasks: DesignTask[] = Array.from({ length: taskCount }, (_, idx) =>
    task(`T-${idx + 1}`, {
      title: idx === 0 ? `Handle webhook delivery for ${title}` : `Build ledger component ${idx + 1}`,
      files: [idx === 0 ? webhookFile : `src/parts/part-${idx + 1}.ts`],
      testFiles: [`tests/parts/part-${idx + 1}.test.ts`],
      implements: [requirements[idx % requirementCount] ?? 'DR-1'],
      blockedBy: idx === 0 ? [] : ['T-1'],
      instructions: `Implement component ${idx + 1} with deterministic ledger folds.`,
      acceptance: [`Component ${idx + 1} passes deterministic checks.`],
    }),
  );
  const decisions = Array.from({ length: Math.ceil(taskCount / 8) }, (_, idx) => ({
    id: `D-${idx + 1}`,
    question: `Which ordering applies to partition ${idx + 1}?`,
    default: 'Keep append-only sequence ordering.',
    status: 'approved',
    appliesTo: [requirements[idx % requirementCount] ?? 'DR-1'],
    round: 1,
  }));
  const prose = (n: number): string =>
    `Requirement ${n} preserves deterministic ledger ordering across rebuilds and avoids redundant file reads across slices.`;
  const sections = requirements.map((id, idx) => `### ${id}: Keep partition ${idx + 1}\n${prose(idx + 1)}\n`).join('');
  const plan = { version: 1, requirements, decisions, tasks };
  return `# ${title}\n## Design & Rationale\n${sections}## Tasks\n\`\`\`remit-plan-v1\n${JSON.stringify(plan)}\n\`\`\`\n`;
}

/** Emit a Vitest property test for a bound capsule decision check. */
function emitDecisionTest(
  capsule: RemitCapsuleV1,
  taskId: string,
  decisionId: string,
  testPath: string,
  bindingModule: string,
): string {
  const check = capsule.graph.tasks
    .find((entry) => entry.taskId === taskId)
    ?.taskContext?.boundKnowledge?.checks?.find((entry) => entry.decisionId === decisionId);
  if (check === undefined) throw new Error(`Missing bound check for ${taskId}/${decisionId}.`);
  const res = testgen('generate_property_tests', {
    ...check.request,
    framework: 'vitest',
    frameworkVersion: qualifiedVersions.vitest[0],
    target: { path: testPath, bindingModule },
  });
  if (!res.ok) throw new Error(JSON.stringify(res));
  const lines = res.patch.split('\n');
  const hunkStart = lines.findIndex((line) => line.startsWith('@@'));
  return `${lines.slice(hunkStart + 1).filter((line) => line.startsWith('+')).map((line) => line.slice(1)).join('\n')}\n`;
}

/** Run an async callback under a trusted local-operator dispatch context. */
async function asOperator<T>(fn: () => Promise<T>): Promise<T> {
  const identity = deriveLocalOperatorIdentity(stateDir);
  const auth = mintDispatchContext(undefined, snapshotCallerAuthorization(identity, createInMemoryResolver(CAPS)));
  return await runWithDispatchContext(auth, fn);
}

/** Commit a design file and run real handlePrepare in bootstrap mode. */
async function prepareWorkflow(stream: string, designRef: string, designText: string, now: string): Promise<PreparedCapsuleReceipt> {
  await repo.worktreeFor('prep');
  await repo.commitIn('prep', { [designRef]: designText });
  await repo.land('prep');
  const deps: PrepareDeps = { catalogInvariants: () => [], now: () => now };
  const result = await asOperator(() =>
    handlePrepare(
      {
        featureId: stream,
        repoRoot: repo.checkout,
        intent: {
          mode: 'bootstrap',
          workflowType: 'feature',
          designRef,
          baseRef: repo.integrationBranch,
          approval: {
            decision: 'approved',
            designDigest: createHash('sha256').update(designText, 'utf8').digest('hex'),
            verificationProfileDigest: approvedProfileDigest(repo.checkout),
          },
        },
      },
      stateDir,
      ctx,
      deps,
    ),
  );
  expect(result.success, JSON.stringify(result.error)).toBe(true);
  return result.data as PreparedCapsuleReceipt;
}

/** Execute one timed design read and return parsed payload, byte size, and elapsed ms. */
async function timedDesignRead(args: Record<string, unknown>): Promise<{
  readonly data: Record<string, unknown>;
  readonly bytes: number;
  readonly ms: number;
}> {
  const start = performance.now();
  const result = await handleDesign(args, ctx);
  const ms = performance.now() - start;
  expect(result.success, JSON.stringify(result.error)).toBe(true);
  const data = result.data;
  if (typeof data !== 'object' || data === null) {
    throw new Error('handleDesign returned no data.');
  }
  return {
    data: data as Record<string, unknown>,
    bytes: Buffer.byteLength(JSON.stringify(data), 'utf8'),
    ms,
  };
}

beforeAll(async () => {
  root = makeTempDir('sota-multi-dim-bench-');
  stateDir = path.join(root, 'state');
  events = new EventStore(stateDir);
  await events.initialize();
  countWrites(events);

  const webhookFiles: Record<string, string> = {};
  for (const count of TASK_COUNTS) {
    webhookFiles[`src/webhooks/handler-${count}.ts`] =
      "import { storeReceipt } from '../ledger/receipt-store.js';\nexport function handle(id: string) { return storeReceipt(id); }\n";
  }

  repo = await scopedRepository({
    integrationBranch: 'integration',
    files: {
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({
        name: 'sota-bench-fixture',
        private: true,
        scripts: {
          lint: 'node verify.cjs lint',
          typecheck: 'node verify.cjs typecheck',
          'test:run': 'node verify.cjs integration',
          'test:files': 'vitest run',
        },
      }),
      'verify.cjs': 'process.exit(0);\n',
      'src/ledger/receipt-store.ts': 'export function storeReceipt(id: string) { return { id, stored: true }; }\n',
      'src/billing/charge.ts': 'export function replayCharge(id: string) { return { id, replayed: true }; }\n',
      ...webhookFiles,
    },
  });
  await symlink(
    path.resolve(import.meta.dirname, '../../node_modules'),
    path.join(repo.checkout, 'node_modules'),
    'dir',
  );
  ctx = { stateDir, eventStore: events, cwd: repo.checkout, enableTelemetry: false };

  const payCheck: DecisionCheck = {
    kind: 'testgen',
    domain: { input: { kind: 'enum', values: ['first', 'replay'] }, expected: { kind: 'boolean' } },
    cases: [
      { input: 'first', expected: false },
      { input: 'replay', expected: true },
    ],
  };
  const payPlan = {
    version: 1,
    requirements: ['DR-1'],
    decisions: [{
      id: 'D-replay',
      question: 'How should a payment replay behave?',
      default: 'Idempotent payment replay returns original receipt without double charging.',
      status: 'approved',
      appliesTo: ['DR-1'],
      round: 1,
      check: payCheck,
    }],
    tasks: [task('T-pay', { title: 'Handle payment replay', implements: ['DR-1'], files: ['src/billing/charge.ts'], testFiles: ['tests/billing/pay-replay.test.ts'] })],
  };
  const payDoc = `# Payments\n## Design & Rationale\n### DR-1: Replay\nIdempotent payment replay returns original receipt without double charging.\n## Tasks\n\`\`\`remit-plan-v1\n${JSON.stringify(payPlan)}\n\`\`\`\n`;
  const payPrep = await prepareWorkflow('payments-v1', 'payments-plan.md', payDoc, '2026-12-01T00:00:00.000Z');
  const payTest = emitDecisionTest(payPrep.capsule, 'T-pay', 'D-replay', 'tests/billing/pay-replay.test.ts', 'src/billing/pay-binding.ts');
  const payTree = await repo.worktreeFor('T-pay', {
    'src/billing/pay-binding.ts': [
      "export const isValid = (row: { input: string }) => row.input === 'first' || row.input === 'replay';",
      "export const observe = (row: { input: string }) => row.input === 'replay';",
      'export const predicate = (row: { expected: boolean }, actual: boolean) => row.expected === actual;',
    ].join('\n'),
    'tests/billing/pay-replay.test.ts': payTest,
  });
  await repo.land('T-pay');
  const paySettle = await asOperator(() =>
    handleSettle(
      {
        featureId: 'payments-v1',
        capsuleVersion: payPrep.capsule.identity.capsuleVersion,
        batchId: 'batch-pay',
        claims: [{
          taskId: 'T-pay',
          fields: { worktreePath: payTree },
          evidence: [],
          baseRuns: [{
            decisionId: 'D-replay',
            baseCommit: payPrep.capsule.settlementContract.taskVerification?.['T-pay']?.baseCommit ?? '',
            testBlob: gitBlobDigest(payTest),
            argv: ['npm', 'run', 'test:files', '--', 'tests/billing/pay-replay.test.ts'],
            exitCode: 1,
            output: 'AssertionError: expected false to equal true',
            baseFailureKind: 'assertion-failed',
          }],
        }],
      },
      stateDir,
      ctx,
      { execute: productionExecuteDeps(ACTION_HANDLERS, 'verb') },
    ),
  );
  expect(paySettle.success, JSON.stringify(paySettle.error)).toBe(true);
  expect(SettlementReceiptData.parse(paySettle.data).outcome).toBe('settled');

  const ledgerCheck: DecisionCheck = {
    kind: 'testgen',
    domain: { input: { kind: 'enum', values: ['fresh', 'dup'] }, expected: { kind: 'boolean' } },
    cases: [
      { input: 'fresh', expected: true },
      { input: 'dup', expected: false },
    ],
  };
  const ledgerPlan = {
    version: 1,
    requirements: ['DR-1'],
    decisions: [{
      id: 'D-ledger',
      question: 'How are ledger receipts stored?',
      default: 'Persist receipts atomically with unique key.',
      status: 'approved',
      appliesTo: ['DR-1'],
      round: 1,
      check: ledgerCheck,
    }],
    tasks: [task('T-ledger', { title: 'Persist ledger receipt', implements: ['DR-1'], files: ['src/ledger/receipt-store.ts'], testFiles: ['tests/ledger/ledger-receipt.test.ts'] })],
  };
  const ledgerDoc = `# Ledger\n## Design & Rationale\n### DR-1: Store\nPersist receipts atomically with unique key.\n## Tasks\n\`\`\`remit-plan-v1\n${JSON.stringify(ledgerPlan)}\n\`\`\`\n`;
  const ledgerPrep = await prepareWorkflow('ledger-v1', 'ledger-plan.md', ledgerDoc, '2026-12-02T00:00:00.000Z');
  const ledgerTest = emitDecisionTest(ledgerPrep.capsule, 'T-ledger', 'D-ledger', 'tests/ledger/ledger-receipt.test.ts', 'src/ledger/ledger-binding.ts');
  const ledgerTree = await repo.worktreeFor('T-ledger', {
    'src/ledger/ledger-binding.ts': [
      "export const isValid = (row: { input: string }) => row.input === 'fresh' || row.input === 'dup';",
      "export const observe = (row: { input: string }) => row.input === 'fresh';",
      'export const predicate = (row: { expected: boolean }, actual: boolean) => row.expected === actual;',
    ].join('\n'),
    'tests/ledger/ledger-receipt.test.ts': ledgerTest,
  });
  await repo.land('T-ledger');
  const ledgerSettle = await asOperator(() =>
    handleSettle(
      {
        featureId: 'ledger-v1',
        capsuleVersion: ledgerPrep.capsule.identity.capsuleVersion,
        batchId: 'batch-ledger',
        claims: [{
          taskId: 'T-ledger',
          fields: { worktreePath: ledgerTree },
          evidence: [],
          baseRuns: [{
            decisionId: 'D-ledger',
            baseCommit: ledgerPrep.capsule.settlementContract.taskVerification?.['T-ledger']?.baseCommit ?? '',
            testBlob: gitBlobDigest(ledgerTest),
            argv: ['npm', 'run', 'test:files', '--', 'tests/ledger/ledger-receipt.test.ts'],
            exitCode: 1,
            output: 'AssertionError: expected false to equal true',
            baseFailureKind: 'assertion-failed',
          }],
        }],
      },
      stateDir,
      ctx,
      { execute: productionExecuteDeps(ACTION_HANDLERS, 'verb') },
    ),
  );
  expect(ledgerSettle.success, JSON.stringify(ledgerSettle.error)).toBe(true);
  expect(SettlementReceiptData.parse(ledgerSettle.data).outcome).toBe('settled');

  await mkdir(path.join(repo.checkout, 'plans'), { recursive: true });
  for (const count of TASK_COUNTS) {
    const webhookFile = `src/webhooks/handler-${count}.ts`;
    const designText = buildLargeDesign(`Large ${count}`, count, webhookFile);
    const prep = await prepareWorkflow(`large-${count}`, `plans/large-${count}.md`, designText, '2026-12-03T00:00:00.000Z');
    records.push({
      stream: `large-${count}`,
      bytes: Buffer.byteLength(designText, 'utf8'),
      taskCount: count,
      capsule: prep.capsule,
      webhookFile,
    });
  }
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  events.close();
  await rmrfAsync(root);
  await rmrfAsync(repo.root);
});

describe('SOTA multi-dimensional benchmarks for Priorities 6 and 7', () => {
  /** Confirm each large prepared design record is at least 20 KB. */
  it('prepares large design records of at least 20 KB', () => {
    expect(records).toHaveLength(TASK_COUNTS.length);
    for (const record of records) {
      expect(record.bytes).toBeGreaterThanOrEqual(LARGE_RECORD_BYTES);
    }
  });

  /** Measure hybrid semantic plus 1-hop neighbor design reads against size and latency budgets. */
  it('retrieves neighbor and semantic verified decisions under 15 percent bytes and 300 ms at median', async () => {
    writes.clear();
    const shares: number[] = [];
    const times: number[] = [];
    const precedentShares: number[] = [];
    const precedentTimes: number[] = [];

    for (const record of records) {
      const hybridTask = await timedDesignRead({
        featureId: record.stream,
        taskId: 'T-1',
        includeNeighbors: true,
        intentQuery: 'duplicate webhook retry',
      });
      const precedents = hybridTask.data.precedents as { reference: string; match: string; viaFile?: string; verified?: boolean }[];
      expect(precedents.find((p) => p.reference === 'ledger-v1#D-ledger@1')).toMatchObject({
        match: 'neighbor',
        viaFile: 'src/ledger/receipt-store.ts',
        verified: true,
      });
      expect(precedents.find((p) => p.reference === 'payments-v1#D-replay@1')).toMatchObject({
        match: 'semantic',
        verified: true,
      });
      precedentShares.push(hybridTask.bytes / record.bytes);
      precedentTimes.push(hybridTask.ms);

      const hybridFiles = await timedDesignRead({
        files: [record.webhookFile],
        includeNeighbors: true,
        intentQuery: 'duplicate webhook retry',
      });
      const filePrecedents = hybridFiles.data.precedents as { reference: string; match: string; verified?: boolean }[];
      expect(filePrecedents.some((p) => p.reference === 'ledger-v1#D-ledger@1' && p.verified === true)).toBe(true);
      expect(filePrecedents.some((p) => p.reference === 'payments-v1#D-replay@1' && p.verified === true)).toBe(true);
      precedentShares.push(hybridFiles.bytes / record.bytes);
      precedentTimes.push(hybridFiles.ms);

      for (const taskId of [`T-${Math.ceil(record.taskCount / 2)}`, `T-${record.taskCount}`]) {
        const read = await timedDesignRead({ featureId: record.stream, taskId });
        shares.push(read.bytes / record.bytes);
        times.push(read.ms);
      }

      const unitRead = await timedDesignRead({ id: [`${record.stream}#DR-1`] });
      shares.push(unitRead.bytes / record.bytes);
      times.push(unitRead.ms);
    }

    const semanticOnly = await timedDesignRead({ intentQuery: 'duplicate webhook retry' });
    expect((semanticOnly.data.heads as { reference: string }[]).map((h) => h.reference)).toContain('payments-v1#D-replay@1');
    precedentTimes.push(semanticOnly.ms);

    expect(writeCount()).toBe(0);
    expect(median(shares)).toBeLessThanOrEqual(MAX_MEDIAN_SHARE);
    expect(median(times)).toBeLessThanOrEqual(MAX_MEDIAN_MS);
    expect(median(precedentShares)).toBeLessThanOrEqual(MAX_MEDIAN_SHARE);
    expect(median(precedentTimes)).toBeLessThanOrEqual(MAX_MEDIAN_MS);
  }, CASE_TIMEOUT_MS);

  /** Measure Merkle slice digest computation and single-slice diff isolation across large capsules. */
  it('computes Merkle unit digests and isolates single-task slice overlays under 300 ms at median', () => {
    const times: number[] = [];
    for (const record of records) {
      const startBase = performance.now();
      const baseMerkle = computeCapsuleMerkle(record.capsule);
      times.push(performance.now() - startBase);

      const targetId = `T-${record.taskCount}`;
      const updated: RemitCapsuleV1 = {
        ...record.capsule,
        graph: {
          ...record.capsule.graph,
          tasks: record.capsule.graph.tasks.map((entry) =>
            entry.taskId === targetId && entry.taskContext !== undefined
              ? { ...entry, taskContext: { ...entry.taskContext, instructions: `${entry.taskContext.instructions} Overlay.` } }
              : entry,
          ),
        },
      };

      const startOverlay = performance.now();
      const nextMerkle = computeCapsuleMerkle(updated, {
        capsuleVersion: String(record.capsule.identity.capsuleVersion),
        baseRootDigest: baseMerkle.rootDigest,
        changedTasks: [targetId],
      });
      const changed = changedTasksBetweenMerkle(baseMerkle, nextMerkle);
      times.push(performance.now() - startOverlay);

      expect(nextMerkle.authorityDigest).toBe(baseMerkle.authorityDigest);
      expect(changed).toEqual([targetId]);
    }
    expect(median(times)).toBeLessThanOrEqual(MAX_MEDIAN_MS);
  }, CASE_TIMEOUT_MS);
});
