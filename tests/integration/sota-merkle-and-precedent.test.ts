/**
 * Integration proof for Priorities 6 and 7.
 * Exercises real prepare, settle, propose-decision, and design calls for Merkle overlays and hybrid precedent retrieval.
 * @oracle-sources: ../../src/verbs/prepare/handler.ts, ../../src/verbs/settle/handler.ts, ../../src/verbs/preflight/propose-decision.ts, ../../src/projections/views/design-units/read.ts
 */
import { createHash } from 'node:crypto';
import { readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { execFileAsync } from '../../tools/test-helpers/spawn.js';

import { changedTasksBetweenMerkle } from '../../src/contract/capsule/capsule-digest.js';
import { RemitCapsuleV1Schema } from '../../src/contract/capsule/remit-capsule.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../src/dispatch/dispatch-context.js';
import { envelopeWrap } from '../../src/envelope-wrap.js';
import { EventStore } from '../../src/events/store.js';
import type { ToolResult } from '../../src/format.js';
import { handleDesign } from '../../src/projections/views/design-units/read.js';
import { DesignOutputSchema } from '../../src/projections/views/design-units/read-schema.js';
import { dispatch as testgen } from '../../src/testgen/contract/operations.js';
import { qualifiedVersions } from '../../src/testgen/contract/targets.js';
import { ACTION_HANDLERS } from '../../src/verbs/composite.js';
import { productionExecuteDeps } from '../../src/verbs/execute/executor.js';
import { handlePrepare } from '../../src/verbs/prepare/handler.js';
import type { PreparedCapsuleReceipt } from '../../src/verbs/prepare/types.js';
import {
  escalationToOverlayResolution,
  handleProposeDecision,
  ProposeDecisionOutputSchema,
  type ProposeDecisionOutput,
} from '../../src/verbs/preflight/propose-decision.js';
import { handleSettle } from '../../src/verbs/settle/handler.js';
import { SettlementReceiptData } from '../../src/verbs/settle/schemas.js';
import { createInMemoryResolver } from '../../src/workflow/capabilities/resolver.js';
import type { DecisionCheck } from '../../src/workflow/design-record/decision-check.js';
import type { DesignTask } from '../../src/workflow/design-record/schema.js';
import { makeTempDir, rmrfAsync } from '../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../helpers/capsule/prepared-authority.js';
import { scopedRepository, type FixtureFiles, type ScopedRepository } from '../helpers/scoped-repository.js';

const CAPS = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'subagent:spawn', 'admission:issue-gate-evidence'];
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Git blob sha1 digest for matching baseRuns coordinates. */
function gitBlobDigest(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, 'utf8');
  return createHash('sha1').update(header).update(bytes).digest('hex');
}

/** Sha256 hex digest of UTF-8 design text. */
function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Build a typed design record with requirements, tasks, and decisions. */
function buildDesignMarkdown(
  title: string,
  requirements: readonly { id: string; title: string; body: string }[],
  tasks: readonly DesignTask[],
  decisions: readonly Record<string, unknown>[],
): string {
  const sections = requirements.map((req) => `### ${req.id}: ${req.title}\n${req.body}\n`).join('');
  const plan = {
    version: 1,
    requirements: requirements.map((req) => req.id),
    decisions,
    tasks,
  };
  return `# ${title}\n## Design & Rationale\n${sections}## Tasks\n\`\`\`remit-plan-v1\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;
}

/** Emit a Vitest property test for a bound capsule decision check. */
function emitDecisionTest(
  capsule: PreparedCapsuleReceipt['capsule'],
  taskId: string,
  decisionId: string,
  testPath: string,
  bindingModule: string,
): string {
  const check = capsule.graph.tasks
    .find((entry) => entry.taskId === taskId)
    ?.taskContext?.boundKnowledge?.checks?.find((entry) => entry.decisionId === decisionId);
  if (check === undefined) {
    throw new Error(`Missing bound check for ${taskId}/${decisionId}.`);
  }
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

/** Create a real git repository, EventStore, and trusted caller runner. */
async function createRealHarness(initialFiles: FixtureFiles) {
  const stateDir = makeTempDir('sota-int-state-');
  cleanup.push(() => rmrfAsync(stateDir));
  const events = new EventStore(stateDir);
  await events.initialize();
  cleanup.push(() => events.close());

  const repo: ScopedRepository = await scopedRepository({
    integrationBranch: 'integration',
    files: {
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({
        name: 'sota-integration-fixture',
        private: true,
        scripts: {
          lint: 'node verify.cjs lint',
          typecheck: 'node verify.cjs typecheck',
          'test:run': 'node verify.cjs integration',
          'test:files': 'vitest run',
        },
      }),
      'verify.cjs': 'process.exit(0);\n',
      ...initialFiles,
    },
  });
  cleanup.push(() => rmrfAsync(repo.root));
  await symlink(
    path.resolve(import.meta.dirname, '../../node_modules'),
    path.join(repo.checkout, 'node_modules'),
    'dir',
  );

  const ctx: DispatchContext = { stateDir, eventStore: events, cwd: repo.checkout, enableTelemetry: false };
  const asOperator = async <T>(fn: () => Promise<T>): Promise<T> => {
    const identity = deriveLocalOperatorIdentity(stateDir);
    const auth = mintDispatchContext(undefined, snapshotCallerAuthorization(identity, createInMemoryResolver(CAPS)));
    return await runWithDispatchContext(auth, fn);
  };

  const prepare = async (
    streamId: string,
    designRef: string,
    designText: string,
    intentOverrides: Record<string, unknown>,
    now = '2026-12-06T12:00:00.000Z',
  ): Promise<PreparedCapsuleReceipt> => {
    const existing = await readFile(path.join(repo.checkout, designRef), 'utf8').catch(() => undefined);
    if (existing !== designText) {
      await repo.worktreeFor('prep');
      await repo.commitIn('prep', { [designRef]: designText });
      await repo.land('prep');
    }
    const result = await asOperator(() =>
      handlePrepare(
        {
          featureId: streamId,
          repoRoot: repo.checkout,
          intent: {
            designRef,
            baseRef: repo.integrationBranch,
            approval: {
              decision: 'approved',
              designDigest: sha256Hex(designText),
              verificationProfileDigest: approvedProfileDigest(repo.checkout),
            },
            ...intentOverrides,
          },
        },
        stateDir,
        ctx,
        { catalogInvariants: () => [], now: () => now },
      ),
    );
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    return result.data as PreparedCapsuleReceipt;
  };

  const settle = async (raw: Record<string, unknown>) => {
    const result: ToolResult = await asOperator(() =>
      handleSettle(raw, stateDir, ctx, { execute: productionExecuteDeps(ACTION_HANDLERS, 'verb') }),
    );
    return result;
  };

  const designRead = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = await handleDesign(args, ctx);
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    expect(DesignOutputSchema.safeParse(envelopeWrap(result, Date.now())).success, JSON.stringify(result)).toBe(true);
    return result.data as Record<string, unknown>;
  };

  return { stateDir, events, repo, ctx, prepare, settle, designRead };
}

describe('Priorities 6 and 7 real prepare, settle, propose-decision, and design integration', () => {
  /** Prove incremental slice settlement settles the foundational task without missing-claim refusal on the downstream task. */
  it('settles T-01 slice while leaving downstream T-02 pending without missing-claim refusal, then settles T-02', async () => {
    const s = await createRealHarness({});
    const stream = 'feat-slice-only';
    const tasks: DesignTask[] = [
      task('T-01', {
        title: 'Build parser core',
        implements: ['DR-1'],
        files: ['src/parser.ts'],
        testFiles: ['tests/parser.test.ts'],
      }),
      task('T-02', {
        title: 'Build merge-patch consumer',
        implements: ['DR-2'],
        files: ['src/merge.ts'],
        testFiles: ['tests/merge.test.ts'],
        blockedBy: ['T-01'],
      }),
    ];
    const designText = buildDesignMarkdown(
      'Incremental Slice DAG',
      [
        { id: 'DR-1', title: 'Parser', body: 'Parse normalized records.' },
        { id: 'DR-2', title: 'Merge', body: 'Apply merge-patch updates.' },
      ],
      tasks,
      [],
    );

    const prep1 = await s.prepare(
      stream,
      'design.md',
      designText,
      { mode: 'bootstrap', workflowType: 'feature' },
      '2026-12-06T12:00:00.000Z',
    );
    const v1 = RemitCapsuleV1Schema.parse(prep1.capsule);

    const t02PrematureTree = await s.repo.worktreeFor('T-02-premature', {
      'src/merge.ts': 'export const merge = (a: object, b: object) => ({ ...a, ...b });\n',
      'tests/merge.test.ts': "import { expect, it } from 'vitest';\nit('merges', () => expect(true).toBe(true));\n",
    });
    const prematureSlice = await s.settle({
      featureId: stream,
      capsuleVersion: v1.identity.capsuleVersion,
      batchId: 'slice-premature-t02',
      taskSlice: ['T-02'],
      claims: [{
        taskId: 'T-02',
        fields: { worktreePath: t02PrematureTree, forkCommit: s.repo.baseCommit },
        evidence: [],
      }],
    });
    expect(prematureSlice).toMatchObject({
      success: false,
      error: { code: 'SLICE_DEPENDENCIES_UNSATISFIED' },
    });

    const t01Tree = await s.repo.worktreeFor('T-01', {
      'src/parser.ts': 'export const parse = (value: string) => value.trim();\n',
      'tests/parser.test.ts': "import { expect, it } from 'vitest';\nimport { parse } from '../src/parser.js';\nit('trims', () => expect(parse(' a ')).toBe('a'));\n",
    });
    await s.repo.land('T-01');

    const slice1Res = await s.settle({
      featureId: stream,
      capsuleVersion: v1.identity.capsuleVersion,
      batchId: 'slice-t01',
      taskSlice: ['T-01'],
      claims: [{ taskId: 'T-01', fields: { worktreePath: t01Tree }, evidence: [] }],
    });
    expect(slice1Res.success, JSON.stringify(slice1Res.error)).toBe(true);
    const slice1Receipt = SettlementReceiptData.parse(slice1Res.data);
    expect(slice1Receipt.outcome).toBe('settled');
    expect(slice1Receipt.acceptedTasks).toEqual(['T-01']);
    expect(slice1Receipt.findings).toEqual([]);
    expect(slice1Receipt.phaseMove?.kind).toBe('not-decided');

    const t01Design = await s.designRead({ featureId: stream, taskId: 'T-01' });
    const t01View = (t01Design.units as { reference: string; state?: { state: string } }[])
      .find((u) => u.reference === `${stream}#T-01@1`);
    expect(t01View?.state?.state).toBe('settled');

    const t02Design = await s.designRead({ featureId: stream, taskId: 'T-02' });
    const t02View = (t02Design.units as { reference: string; state?: { state: string } }[])
      .find((u) => u.reference === `${stream}#T-02@1`);
    expect(t02View?.state?.state).toBe('approved');

    const t01Head = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: t01Tree })).trim();
    const t02Tree = await s.repo.worktreeFor('T-02', {
      'src/merge.ts': 'export const merge = (a: object, b: object) => ({ ...a, ...b });\n',
      'tests/merge.test.ts': "import { expect, it } from 'vitest';\nit('merges', () => expect(true).toBe(true));\n",
    });
    await s.repo.land('T-02');
    const slice2Res = await s.settle({
      featureId: stream,
      capsuleVersion: v1.identity.capsuleVersion,
      batchId: 'slice-t02',
      taskSlice: ['T-02'],
      claims: [{
        taskId: 'T-02',
        fields: { worktreePath: t02Tree, forkCommit: t01Head },
        evidence: [],
      }],
    });
    expect(slice2Res.success, JSON.stringify(slice2Res.error)).toBe(true);
    const slice2Receipt = SettlementReceiptData.parse(slice2Res.data);
    expect(slice2Receipt.outcome).toBe('settled');
    expect(slice2Receipt.acceptedTasks).toEqual(['T-02']);
    expect(slice2Receipt.phaseMove).toMatchObject({ kind: 'moved', from: 'delegate', to: 'review' });
  }, 60_000);

  /** Prove incremental slice settlement, mid-build escalation, and Merkle overlay prepare. */
  it('settles T-01 slice without missing-claim on T-02, then overlays T-02 while preserving T-01 digest and standing', async () => {
    const s = await createRealHarness({});
    const stream = 'feat-merkle-slice';
    const tasks: DesignTask[] = [
      task('T-01', {
        title: 'Build parser core',
        implements: ['DR-1'],
        files: ['src/parser.ts'],
        testFiles: ['tests/parser.test.ts'],
      }),
      task('T-02', {
        title: 'Build merge-patch consumer',
        implements: ['DR-2'],
        files: ['src/merge.ts'],
        testFiles: ['tests/merge.test.ts'],
        blockedBy: ['T-01'],
      }),
    ];
    const designText = buildDesignMarkdown(
      'Incremental Merkle Slice',
      [
        { id: 'DR-1', title: 'Parser', body: 'Parse normalized records.' },
        { id: 'DR-2', title: 'Merge', body: 'Apply merge-patch updates.' },
      ],
      tasks,
      [{
        id: 'D-base',
        question: 'Trim parsed strings?',
        default: 'Trim surrounding whitespace.',
        status: 'approved',
        appliesTo: ['DR-1'],
        round: 1,
      }],
    );

    const prep1 = await s.prepare(
      stream,
      'design.md',
      designText,
      { mode: 'bootstrap', workflowType: 'feature' },
      '2026-12-06T12:00:00.000Z',
    );
    const v1 = RemitCapsuleV1Schema.parse(prep1.capsule);
    expect(v1.identity.merkle).toBeDefined();

    const t01Tree = await s.repo.worktreeFor('T-01', {
      'src/parser.ts': 'export const parse = (value: string) => value.trim();\n',
      'tests/parser.test.ts': "import { expect, it } from 'vitest';\nimport { parse } from '../src/parser.js';\nit('trims', () => expect(parse(' a ')).toBe('a'));\n",
    });
    await s.repo.land('T-01');

    const slice1Res = await s.settle({
      featureId: stream,
      capsuleVersion: v1.identity.capsuleVersion,
      batchId: 'slice-t01',
      taskSlice: ['T-01'],
      claims: [{ taskId: 'T-01', fields: { worktreePath: t01Tree }, evidence: [] }],
    });
    expect(slice1Res.success, JSON.stringify(slice1Res.error)).toBe(true);
    const slice1Receipt = SettlementReceiptData.parse(slice1Res.data);
    expect(slice1Receipt.outcome).toBe('settled');
    expect(slice1Receipt.acceptedTasks).toEqual(['T-01']);
    expect(slice1Receipt.findings).toEqual([]);
    expect(slice1Receipt.phaseMove?.kind).toBe('not-decided');

    const unitsAfterSlice1 = await s.designRead({ featureId: stream, id: undefined, taskId: 'T-01' });
    const t01View = (unitsAfterSlice1.units as { reference: string; state?: { state: string } }[])
      .find((u) => u.reference === `${stream}#T-01@1`);
    expect(t01View?.state?.state).toBe('settled');

    const proposeRes = await handleProposeDecision(
      {
        featureId: stream,
        taskId: 'T-02',
        decisionId: 'D-null-field',
        question: 'Should explicit null clear an existing key or be ignored?',
        contrast: {
          input: { existing: 'x', patch: { existing: null } },
          optionA: 'Delete key when patch sets null',
          optionB: 'Ignore null patch entries',
          frame: 'JSON merge-patch null handling',
        },
        rationale: 'Ambiguity discovered while implementing T-02.',
      },
      s.stateDir,
      s.ctx,
      { now: () => '2026-12-06T12:01:00.000Z' },
    );
    expect(proposeRes.success, JSON.stringify(proposeRes.error)).toBe(true);
    const proposal = ProposeDecisionOutputSchema.parse(proposeRes.data) as ProposeDecisionOutput;
    expect(proposal.affectedTasks).toEqual(['T-02']);
    expect(proposal.siblingTasksPreserved).toEqual(['T-01']);

    const check: DecisionCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'nullable', value: { kind: 'string', alphabet: 'xy', minLength: 1, maxLength: 3 } },
        expected: { kind: 'boolean' },
      },
      cases: [
        { input: null, expected: true },
        { input: 'x', expected: false },
      ],
    };
    const overlayOf = escalationToOverlayResolution(proposal, 'Delete key when patch sets null.', check);
    const prep2 = await s.prepare(
      stream,
      'design.md',
      designText,
      { mode: 'compile', overlayOf },
      '2026-12-06T12:02:00.000Z',
    );
    const v2 = RemitCapsuleV1Schema.parse(prep2.capsule);

    expect(v2.identity.capsuleVersion).toBe(2);
    expect(v2.identity.merkle?.authorityDigest).toBe(v1.identity.merkle?.authorityDigest);
    expect(v2.identity.merkle?.taskSliceDigests['T-01']).toBe(v1.identity.merkle?.taskSliceDigests['T-01']);
    expect(v2.identity.merkle?.taskSliceDigests['T-02']).not.toBe(v1.identity.merkle?.taskSliceDigests['T-02']);
    expect(changedTasksBetweenMerkle(v1.identity.merkle!, v2.identity.merkle!)).toEqual(['T-02']);
  }, 60_000);

  /** Prove hybrid semantic + 1-hop import-neighborhood precedent retrieval over real settled decisions. */
  it('retrieves a verified decision from an imported module and a semantically matching cross-module decision', async () => {
    const s = await createRealHarness({
      'src/ledger/receipt-store.ts': 'export function storeReceipt(id: string) { return { id, stored: true }; }\n',
      'src/webhooks/handler.ts': "import { storeReceipt } from '../ledger/receipt-store.js';\nexport function handleWebhook(id: string) { return storeReceipt(id); }\n",
      'tests/webhooks/webhook.test.ts': "import { expect, it } from 'vitest';\nit('ok', () => expect(true).toBe(true));\n",
      'src/billing/charge.ts': 'export function replayCharge(id: string) { return { id, replayed: true }; }\n',
    });

    const payStream = 'payments-v1';
    const payDecisionCheck: DecisionCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'enum', values: ['first', 'replay'] },
        expected: { kind: 'boolean' },
      },
      cases: [
        { input: 'first', expected: false },
        { input: 'replay', expected: true },
      ],
    };
    const payDoc = buildDesignMarkdown(
      'Payments Replay',
      [{ id: 'DR-1', title: 'Payment replay idempotency', body: 'Idempotent payment replay returns the original receipt without double charging.' }],
      [task('T-pay', { title: 'Handle payment replay', implements: ['DR-1'], files: ['src/billing/charge.ts'], testFiles: ['tests/billing/pay-replay.test.ts'] })],
      [{
        id: 'D-replay',
        question: 'How should a payment replay behave?',
        default: 'Idempotent payment replay returns the original receipt without double charging.',
        status: 'approved',
        appliesTo: ['DR-1'],
        round: 1,
        check: payDecisionCheck,
      }],
    );
    const payPrep = await s.prepare(payStream, 'payments-design.md', payDoc, { mode: 'bootstrap', workflowType: 'feature' }, '2026-12-01T00:00:00.000Z');
    const payTestText = emitDecisionTest(payPrep.capsule, 'T-pay', 'D-replay', 'tests/billing/pay-replay.test.ts', 'src/billing/pay-binding.ts');
    const payTree = await s.repo.worktreeFor('T-pay', {
      'src/billing/pay-binding.ts': [
        "export const isValid = (row: { input: string }) => row.input === 'first' || row.input === 'replay';",
        "export const observe = (row: { input: string }) => row.input === 'replay';",
        'export const predicate = (row: { expected: boolean }, actual: boolean) => row.expected === actual;',
      ].join('\n'),
      'tests/billing/pay-replay.test.ts': payTestText,
    });
    await s.repo.land('T-pay');
    const paySettle = await s.settle({
      featureId: payStream,
      capsuleVersion: payPrep.capsule.identity.capsuleVersion,
      batchId: 'batch-pay',
      claims: [{
        taskId: 'T-pay',
        fields: { worktreePath: payTree },
        evidence: [],
        baseRuns: [{
          decisionId: 'D-replay',
          baseCommit: payPrep.capsule.settlementContract.taskVerification!['T-pay']!.baseCommit!,
          testBlob: gitBlobDigest(payTestText),
          argv: ['npm', 'run', 'test:files', '--', 'tests/billing/pay-replay.test.ts'],
          exitCode: 1,
          output: 'AssertionError: expected false to equal true',
          baseFailureKind: 'assertion-failed',
        }],
      }],
    });
    expect(paySettle.success, JSON.stringify(paySettle.error)).toBe(true);
    expect(SettlementReceiptData.parse(paySettle.data).outcome).toBe('settled');

    const ledgerStream = 'ledger-v1';
    const ledgerDecisionCheck: DecisionCheck = {
      kind: 'testgen',
      domain: {
        input: { kind: 'enum', values: ['fresh', 'dup'] },
        expected: { kind: 'boolean' },
      },
      cases: [
        { input: 'fresh', expected: true },
        { input: 'dup', expected: false },
      ],
    };
    const ledgerDoc = buildDesignMarkdown(
      'Ledger Receipt Store',
      [{ id: 'DR-1', title: 'Atomic receipt write', body: 'Write receipts atomically to storage.' }],
      [task('T-ledger', { title: 'Persist ledger receipt', implements: ['DR-1'], files: ['src/ledger/receipt-store.ts'], testFiles: ['tests/ledger/ledger-receipt.test.ts'] })],
      [{
        id: 'D-ledger',
        question: 'How are ledger receipts stored?',
        default: 'Persist receipts atomically with unique constraint.',
        status: 'approved',
        appliesTo: ['DR-1'],
        round: 1,
        check: ledgerDecisionCheck,
      }],
    );
    const ledgerPrep = await s.prepare(ledgerStream, 'ledger-design.md', ledgerDoc, { mode: 'bootstrap', workflowType: 'feature' }, '2026-12-02T00:00:00.000Z');
    const ledgerTestText = emitDecisionTest(ledgerPrep.capsule, 'T-ledger', 'D-ledger', 'tests/ledger/ledger-receipt.test.ts', 'src/ledger/ledger-binding.ts');
    const ledgerTree = await s.repo.worktreeFor('T-ledger', {
      'src/ledger/ledger-binding.ts': [
        "export const isValid = (row: { input: string }) => row.input === 'fresh' || row.input === 'dup';",
        "export const observe = (row: { input: string }) => row.input === 'fresh';",
        'export const predicate = (row: { expected: boolean }, actual: boolean) => row.expected === actual;',
      ].join('\n'),
      'tests/ledger/ledger-receipt.test.ts': ledgerTestText,
    });
    await s.repo.land('T-ledger');
    const ledgerSettle = await s.settle({
      featureId: ledgerStream,
      capsuleVersion: ledgerPrep.capsule.identity.capsuleVersion,
      batchId: 'batch-ledger',
      claims: [{
        taskId: 'T-ledger',
        fields: { worktreePath: ledgerTree },
        evidence: [],
        baseRuns: [{
          decisionId: 'D-ledger',
          baseCommit: ledgerPrep.capsule.settlementContract.taskVerification!['T-ledger']!.baseCommit!,
          testBlob: gitBlobDigest(ledgerTestText),
          argv: ['npm', 'run', 'test:files', '--', 'tests/ledger/ledger-receipt.test.ts'],
          exitCode: 1,
          output: 'AssertionError: expected false to equal true',
          baseFailureKind: 'assertion-failed',
        }],
      }],
    });
    expect(ledgerSettle.success, JSON.stringify(ledgerSettle.error)).toBe(true);
    expect(SettlementReceiptData.parse(ledgerSettle.data).outcome).toBe('settled');

    const webhookStream = 'webhooks-v1';
    const webhookDoc = buildDesignMarkdown(
      'Webhook Handler',
      [{ id: 'DR-1', title: 'Webhook ingestion', body: 'Accept incoming webhook notifications.' }],
      [task('T-wh', { title: 'Process webhook event', implements: ['DR-1'], files: ['src/webhooks/handler.ts'], testFiles: ['tests/webhooks/webhook.test.ts'] })],
      [],
    );
    await s.prepare(webhookStream, 'webhooks-design.md', webhookDoc, { mode: 'bootstrap', workflowType: 'feature' }, '2026-12-03T00:00:00.000Z');

    const data = await s.designRead({
      featureId: webhookStream,
      taskId: 'T-wh',
      includeNeighbors: true,
      intentQuery: 'duplicate webhook retry',
    });
    const precedents = data.precedents as { reference: string; match: string; viaFile?: string; verified?: boolean }[];
    const refs = (data.units as { reference: string }[]).map((u) => u.reference);

    expect(refs).toContain(`${ledgerStream}#D-ledger@1`);
    expect(precedents.find((p) => p.reference === `${ledgerStream}#D-ledger@1`)).toMatchObject({
      match: 'neighbor',
      viaFile: 'src/ledger/receipt-store.ts',
      verified: true,
    });

    expect(refs).toContain(`${payStream}#D-replay@1`);
    expect(precedents.find((p) => p.reference === `${payStream}#D-replay@1`)).toMatchObject({
      match: 'semantic',
      verified: true,
    });
  }, 60_000);
});
