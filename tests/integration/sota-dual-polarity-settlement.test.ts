/**
 * End-to-end integration tests for Priority 1 (dual-polarity oracle perturbation, requirement
 * boundary checks, and metamorphic properties) and Priority 4c (multi-check single-file settlement).
 * Exercises real `handlePrepare` and `handleSettle` flows over real Git repositories and SQLite stores.
 * @oracle-sources: ../../src/verbs/settle/handler.ts, ../../.remit/invariants.md, real Git repositories and authored decision-check fixtures in this file
 */
import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { BaseDecisionRun } from '../../src/contract/verification/decision-run.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../src/dispatch/dispatch-context.js';
import { EventStore } from '../../src/events/store.js';
import type { ToolResult } from '../../src/format.js';
import { handleDesign } from '../../src/projections/views/design-units/read.js';
import { isVerifiedCheckRun } from '../../src/projections/views/design-units/settled.js';
import { SqliteBackend } from '../../src/storage/sqlite-backend.js';
import { emitApprovedChecksVitest } from '../../src/testgen/index.js';
import { ACTION_HANDLERS } from '../../src/verbs/composite.js';
import { productionExecuteDeps } from '../../src/verbs/execute/executor.js';
import { handlePrepare } from '../../src/verbs/prepare/handler.js';
import type { PreparedCapsuleReceipt } from '../../src/verbs/prepare/types.js';
import { handleSettle } from '../../src/verbs/settle/handler.js';
import { classifyBaseFailure } from '../../src/verbs/settle/oracle-perturbation.js';
import { decodeSettlementBundle } from '../../src/verbs/settle/settlement-bundle.js';
import type { SettlementReceipt } from '../../src/verbs/settle/types.js';
import { createInMemoryResolver } from '../../src/workflow/capabilities/resolver.js';
import type { DesignDecision, DesignTask } from '../../src/workflow/design-record/schema.js';
import { execFileAsync, spawnAsync } from '../../tools/test-helpers/spawn.js';
import { makeTempDir, rmrfAsync } from '../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest } from '../helpers/capsule/prepared-authority.js';
import { scopedRepository, type ScopedRepository } from '../helpers/scoped-repository.js';

const CAPABILITIES = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'admission:issue-gate-evidence'];
const NODE_MODULES = path.resolve(import.meta.dirname, '../../node_modules');
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function buildPlanText(options: {
  readonly requirements: readonly unknown[];
  readonly headings: readonly string[];
  readonly tasks: readonly DesignTask[];
  readonly decisions?: readonly DesignDecision[];
}): string {
  const plan = {
    version: 1,
    requirements: options.requirements,
    tasks: options.tasks,
    ...(options.decisions === undefined ? {} : { decisions: options.decisions }),
  };
  return [
    '## Design & Rationale',
    '',
    ...options.headings,
    '',
    '## Tasks',
    '',
    '```remit-plan-v1',
    JSON.stringify(plan, null, 2),
    '```',
    '',
  ].join('\n');
}

function makeTask(overrides: Partial<DesignTask> & { readonly id: string; readonly implements: readonly string[] }): DesignTask {
  return {
    title: overrides.title ?? `Implement ${overrides.id}`,
    blockedBy: [],
    files: overrides.files ?? ['src/module.ts'],
    testFiles: overrides.testFiles ?? ['tests/module.test.ts'],
    riskTier: 'medium',
    boundaryTouching: false,
    testLayer: 'unit',
    acceptance: ['All approved checks pass at tip.'],
    instructions: 'Implement the module and commit its approved checks.',
    parallelizable: false,
    ...overrides,
  };
}

interface E2eWorkspace {
  readonly streamId: string;
  readonly repo: ScopedRepository;
  readonly stateDir: string;
  readonly events: EventStore;
  readonly ctx: DispatchContext;
  prepare(): Promise<PreparedCapsuleReceipt>;
  settle(batchId: string, claims: readonly Record<string, unknown>[]): Promise<ToolResult>;
  readDesign(unitRef: string): Promise<Record<string, unknown>>;
  createTaskWorktree(taskId: string, files: Readonly<Record<string, string>>): Promise<string>;
  measureBaseRun(options: {
    readonly decisionId: string;
    readonly testPath: string;
    readonly testSource: string;
    readonly probeArgv: readonly string[];
  }): Promise<BaseDecisionRun>;
}

async function createE2eWorkspace(streamId: string, planText: string): Promise<E2eWorkspace> {
  const stateDir = makeTempDir('sota-e2e-state-');
  cleanup.push(() => rmrfAsync(stateDir));

  const backend = new SqliteBackend(path.join(stateDir, 'remit.db'));
  backend.initialize();
  cleanup.push(() => backend.close());

  const events = new EventStore(stateDir, { backend });
  await events.initialize();
  cleanup.push(() => events.close());

  const repo = await scopedRepository({
    integrationBranch: 'integration',
    files: {
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({
        name: `fixture-${streamId}`,
        private: true,
        type: 'module',
        scripts: {
          'test:files': 'vitest run',
          'test:run': 'node verify.cjs integration',
          lint: 'node verify.cjs static',
          typecheck: 'node verify.cjs typecheck',
        },
      }, null, 2),
      'verify.cjs': 'process.exit(0);\n',
      'plan.md': planText,
    },
  });
  cleanup.push(() => rmrfAsync(repo.root));
  await symlink(NODE_MODULES, path.join(repo.checkout, 'node_modules'), 'dir');

  const ctx: DispatchContext = { stateDir, eventStore: events, enableTelemetry: false };
  const runDispatch = <T>(fn: () => Promise<T>): Promise<T> => {
    const identity = deriveLocalOperatorIdentity(stateDir);
    const dispatch = mintDispatchContext(undefined, snapshotCallerAuthorization(identity, createInMemoryResolver(CAPABILITIES)));
    return runWithDispatchContext(dispatch, fn);
  };

  return {
    streamId,
    repo,
    stateDir,
    events,
    ctx,
    async prepare(): Promise<PreparedCapsuleReceipt> {
      const result = await runDispatch(() => handlePrepare(
        {
          featureId: streamId,
          repoRoot: repo.checkout,
          intent: {
            mode: 'bootstrap',
            workflowType: 'feature',
            baseRef: repo.integrationBranch,
            designRef: 'plan.md',
            approval: {
              decision: 'approved',
              designDigest: sha256Hex(planText),
              verificationProfileDigest: approvedProfileDigest(repo.checkout),
            },
          },
        },
        stateDir,
        ctx,
        { now: () => '2026-12-06T00:00:00.000Z', catalogInvariants: () => [] },
      ));
      expect(result.success, JSON.stringify(result.error)).toBe(true);
      return result.data as PreparedCapsuleReceipt;
    },
    settle(batchId: string, claims: readonly Record<string, unknown>[]): Promise<ToolResult> {
      return runDispatch(() => handleSettle(
        { featureId: streamId, capsuleVersion: 1, batchId, claims },
        stateDir,
        ctx,
        { execute: productionExecuteDeps(ACTION_HANDLERS, 'verb') },
      ));
    },
    async readDesign(unitRef: string): Promise<Record<string, unknown>> {
      const result = await handleDesign({ history: unitRef }, ctx);
      expect(result.success, JSON.stringify(result.error)).toBe(true);
      return result.data as Record<string, unknown>;
    },
    async createTaskWorktree(taskId: string, files: Readonly<Record<string, string>>): Promise<string> {
      const worktreePath = await repo.worktreeFor(taskId, files);
      await symlink(NODE_MODULES, path.join(worktreePath, 'node_modules'), 'dir');
      return worktreePath;
    },
    async measureBaseRun({ decisionId, testPath, testSource, probeArgv }): Promise<BaseDecisionRun> {
      const scratchRoot = makeTempDir('sota-base-tree-');
      const baseTree = path.join(scratchRoot, 'base');
      cleanup.push(async () => {
        await execFileAsync('git', ['worktree', 'remove', '--force', baseTree], { cwd: repo.checkout }).catch(() => undefined);
        await rmrfAsync(scratchRoot);
      });
      await execFileAsync('git', ['worktree', 'add', '--detach', baseTree, repo.baseCommit], { cwd: repo.checkout });
      await symlink(NODE_MODULES, path.join(baseTree, 'node_modules'), 'dir');
      const targetFile = path.join(baseTree, testPath);
      await mkdir(path.dirname(targetFile), { recursive: true });
      await writeFile(targetFile, testSource, 'utf8');
      const testBlob = (await execFileAsync('git', ['hash-object', testPath], { cwd: baseTree })).trim();
      const [cmd, ...args] = probeArgv;
      if (cmd === undefined) throw new Error('Expected non-empty probeArgv');
      const ran = await spawnAsync(cmd, args, { cwd: baseTree });
      const exitCode = ran.status ?? 1;
      const output = `${ran.stdout}\n${ran.stderr}`.trim().slice(0, 4096);
      return { decisionId, baseCommit: repo.baseCommit, testBlob, argv: [...probeArgv], exitCode, output };
    },
  };
}

function receiptOf(result: ToolResult): SettlementReceipt {
  expect(result.success, JSON.stringify(result.error)).toBe(true);
  return result.data as SettlementReceipt;
}

function boundProbeArgv(prepared: PreparedCapsuleReceipt, testPath: string): string[] {
  const probe = prepared.capsule.settlementContract.verificationProfile?.tests.probe;
  if (probe === undefined || probe.command.state !== 'resolved') {
    throw new Error('Expected resolved probe command on prepared capsule');
  }
  return probe.files === 'after-separator'
    ? [...probe.command.argv, '--', testPath]
    : [...probe.command.argv, testPath];
}

async function readSettlementCheckedDecisions(events: EventStore, receipt: SettlementReceipt) {
  const ref = receipt.bundleRefs?.[0];
  expect(ref).toBeDefined();
  const bundle = decodeSettlementBundle(await events.bundleStore.resolve(ref!.digest));
  return bundle.checkedDecisions ?? [];
}

describe('SOTA Dual-Polarity Oracle Perturbation and Multi-Check Settlement (P1 & P4c)', () => {
  it('P1: rejects vacuous binding on a greenfield module (1 -> 0) via dual-polarity perturbation, then settles genuine binding as verified', async () => {
    const decisions: readonly DesignDecision[] = [{
      id: 'D-green',
      question: 'Should positive integers satisfy greenfield eligibility?',
      default: 'Return true iff input > 0.',
      status: 'approved',
      appliesTo: ['DR-1'],
      round: 1,
      check: {
        kind: 'testgen',
        domain: {
          input: { kind: 'integer', min: '0', max: '10' },
          expected: { kind: 'boolean' },
        },
        cases: [
          { input: '0', expected: false },
          { input: '10', expected: true },
        ],
        waiveBoundaryCoverage: true,
      },
    }];
    const planText = buildPlanText({
      requirements: ['DR-1'],
      headings: ['### DR-1: Greenfield eligibility helper', 'Create src/greenfield.ts returning input > 0.'],
      tasks: [makeTask({ id: 'T-01', implements: ['DR-1'], files: ['src/greenfield.ts'], testFiles: ['tests/greenfield.test.ts'] })],
      decisions,
    });

    const ws = await createE2eWorkspace('sota-greenfield', planText);
    const prepared = await ws.prepare();
    const bound = prepared.capsule.graph.tasks[0]?.taskContext?.boundKnowledge?.checks?.[0];
    expect(bound?.decisionId).toBe('D-green');

    const testPath = 'tests/greenfield.test.ts';
    const testSource = emitApprovedChecksVitest({
      bindingModule: '../src/greenfield.js',
      checks: [{ propertyRef: bound!.request.propertyRef, cases: bound!.request.cases, bindingName: 'checkGreenfield' }],
    });
    const probeArgv = boundProbeArgv(prepared, testPath);
    const baseRun = await ws.measureBaseRun({ decisionId: 'D-green', testPath, testSource, probeArgv });

    expect(baseRun.exitCode).toBe(1);
    expect(classifyBaseFailure(baseRun.output, baseRun.exitCode)).toBe('missing-target');

    const worktreePath = await ws.createTaskWorktree('T-01', {
      [testPath]: testSource,
      'src/greenfield.ts': [
        "import { expect } from 'vitest';",
        'export function checkGreenfield(c: { input: string; expected: boolean }): void {',
        '  expect(Number.isFinite(Number(c.input))).toBe(true);',
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const vacuousReceipt = receiptOf(await ws.settle('batch-vacuous', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns: [baseRun],
      evidence: [],
    }]));
    expect(vacuousReceipt.outcome).toBe('corrective-capsule');
    expect(vacuousReceipt.acceptedTasks).toEqual([]);
    expect(vacuousReceipt.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'verification-failed',
        message: expect.stringContaining('check-vacuous-binding'),
      }),
    ]));
    expect(await readSettlementCheckedDecisions(ws.events, vacuousReceipt)).toEqual([]);
    const vacuousDecisionResults = ws.events.readDesignUnits(ws.streamId).results
      .map((row) => JSON.parse(row.result) as Record<string, unknown>)
      .filter((row) => row.kind === 'decision');
    expect(vacuousDecisionResults).toEqual([]);

    await ws.repo.commitIn('T-01', {
      'src/greenfield.ts': [
        "import { expect } from 'vitest';",
        'export function checkGreenfield(c: { input: string; expected: boolean }): void {',
        '  expect(Number(c.input) > 0).toBe(c.expected);',
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const genuineReceipt = receiptOf(await ws.settle('batch-genuine', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns: [baseRun],
      evidence: [],
    }]));
    expect(genuineReceipt.outcome).toBe('settled');
    expect(genuineReceipt.findings).toEqual([]);
    expect(genuineReceipt.acceptedTasks).toEqual(['T-01']);

    const checked = await readSettlementCheckedDecisions(ws.events, genuineReceipt);
    expect(checked).toEqual([
      expect.objectContaining({
        decisionId: 'D-green',
        taskId: 'T-01',
        baseCommit: ws.repo.baseCommit,
        baseOutcome: 'failed',
        baseFailureKind: 'missing-target',
        perturbation: { totalCases: 2, killedCases: 2, passed: true },
      }),
    ]);

    const unitResults = ws.events.readDesignUnits(ws.streamId).results
      .map((row) => JSON.parse(row.result) as Record<string, unknown>);
    expect(unitResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'decision',
        reference: `${ws.streamId}#D-green@1`,
        level: 'verified',
        baseCommit: ws.repo.baseCommit,
        baseOutcome: 'failed',
        finalOutcome: 'passed',
      }),
    ]));

    const designHistory = await ws.readDesign(`${ws.streamId}#D-green`);
    expect(designHistory).toMatchObject({
      versions: [expect.objectContaining({
        results: expect.arrayContaining([
          expect.objectContaining({
            result: expect.objectContaining({ level: 'verified', baseOutcome: 'failed', finalOutcome: 'passed' }),
          }),
        ]),
      })],
    });
  });

  it('P1: explicit requirement boundary check (0 open decisions) holds x > 0 and settles x >= 0 as verified', async () => {
    const planText = buildPlanText({
      requirements: [{
        id: 'DR-1',
        check: {
          kind: 'testgen',
          domain: {
            input: { kind: 'integer', min: '-1', max: '10' },
            expected: { kind: 'boolean' },
          },
          cases: [
            { input: '-1', expected: false },
            { input: '0', expected: true },
            { input: '10', expected: true },
          ],
        },
      }],
      headings: ['### DR-1: Nonnegative eligibility boundary', 'Eligibility requires x >= 0.'],
      tasks: [makeTask({ id: 'T-01', implements: ['DR-1'], files: ['src/eligibility.ts'], testFiles: ['tests/eligibility.test.ts'] })],
      decisions: [],
    });

    const ws = await createE2eWorkspace('sota-nonneg-req', planText);
    const prepared = await ws.prepare();
    const taskKnowledge = prepared.capsule.graph.tasks[0]?.taskContext?.boundKnowledge;
    expect(taskKnowledge?.checks ?? []).toEqual([]);
    expect(taskKnowledge?.requirementChecks).toHaveLength(1);
    const reqCheck = taskKnowledge!.requirementChecks![0]!;
    expect(reqCheck.kind).toBe('testgen');
    if (reqCheck.kind !== 'testgen') throw new Error('Expected testgen requirement check');

    const testPath = 'tests/eligibility.test.ts';
    const testSource = emitApprovedChecksVitest({
      bindingModule: '../src/eligibility.js',
      checks: [{ propertyRef: reqCheck.request.propertyRef, cases: reqCheck.request.cases, bindingName: 'checkEligibility' }],
    });
    const probeArgv = boundProbeArgv(prepared, testPath);
    const baseRun = await ws.measureBaseRun({ decisionId: 'DR-1', testPath, testSource, probeArgv });
    expect(baseRun.exitCode).toBe(1);
    expect(classifyBaseFailure(baseRun.output, baseRun.exitCode)).toBe('missing-target');

    const worktreePath = await ws.createTaskWorktree('T-01', {
      [testPath]: testSource,
      'src/eligibility.ts': [
        "import { expect } from 'vitest';",
        'export function isEligible(x: number): boolean { return x > 0; }',
        'export function checkEligibility(c: { input: string; expected: boolean }): void {',
        '  expect(isEligible(Number(c.input))).toBe(c.expected);',
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const heldReceipt = receiptOf(await ws.settle('batch-off-by-one', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns: [baseRun],
      evidence: [],
    }]));
    expect(heldReceipt.outcome).toBe('corrective-capsule');
    expect(heldReceipt.acceptedTasks).toEqual([]);
    expect(heldReceipt.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'verification-failed' }),
    ]));

    await ws.repo.commitIn('T-01', {
      'src/eligibility.ts': [
        "import { expect } from 'vitest';",
        'export function isEligible(x: number): boolean { return x >= 0; }',
        'export function checkEligibility(c: { input: string; expected: boolean }): void {',
        '  expect(isEligible(Number(c.input))).toBe(c.expected);',
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const settledReceipt = receiptOf(await ws.settle('batch-nonneg-fixed', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns: [baseRun],
      evidence: [],
    }]));
    expect(settledReceipt.outcome).toBe('settled');
    expect(settledReceipt.findings).toEqual([]);
    expect(settledReceipt.acceptedTasks).toEqual(['T-01']);

    const checked = await readSettlementCheckedDecisions(ws.events, settledReceipt);
    expect(checked).toHaveLength(1);
    expect(checked[0]).toMatchObject({
      decisionId: 'DR-1',
      taskId: 'T-01',
      baseOutcome: 'failed',
      baseFailureKind: 'missing-target',
      perturbation: { totalCases: 3, killedCases: 3, passed: true },
    });
    expect(isVerifiedCheckRun(checked[0]!)).toBe(true);

    const units = ws.events.readDesignUnits(ws.streamId);
    const reqResults = units.results.map((r) => JSON.parse(r.result) as Record<string, unknown>);
    expect(reqResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'requirement',
        reference: `${ws.streamId}#DR-1@1`,
        evidence: [{ kind: 'test', ref: testPath }],
      }),
    ]));
  });

  it('P4c: settles 2+ approved defineApprovedCheck tables in a single test file with zero false holds', async () => {
    const decisions: readonly DesignDecision[] = [
      {
        id: 'D-invite-dialog',
        question: 'Invite dialog email validation?',
        default: 'Reject blank or domainless emails.',
        status: 'approved',
        appliesTo: ['DR-1'],
        round: 1,
        check: {
          kind: 'testgen',
          domain: {
            input: { kind: 'enum', values: ['a@b.co', 'invalid'] },
            expected: { kind: 'boolean' },
          },
          cases: [
            { input: 'a@b.co', expected: true },
            { input: 'invalid', expected: false },
          ],
        },
      },
      {
        id: 'D-profile-panel',
        question: 'Profile panel badge cap?',
        default: 'Cap counts above 99 to 99+.',
        status: 'approved',
        appliesTo: ['DR-1'],
        round: 1,
        check: {
          kind: 'testgen',
          domain: {
            input: { kind: 'integer', min: '0', max: '150' },
            expected: { kind: 'string', alphabet: '0123456789+', minLength: 1, maxLength: 4 },
          },
          cases: [
            { input: '0', expected: '0' },
            { input: '150', expected: '99+' },
          ],
        },
      },
    ];
    const planText = buildPlanText({
      requirements: ['DR-1'],
      headings: ['### DR-1: Invite dialog and profile panel behaviors', 'Both panels share one UI test file.'],
      tasks: [makeTask({ id: 'T-01', implements: ['DR-1'], files: ['src/ui-panels.ts'], testFiles: ['tests/ui-panels.test.ts'] })],
      decisions,
    });

    const ws = await createE2eWorkspace('sota-multi-table', planText);
    const prepared = await ws.prepare();
    const checks = prepared.capsule.graph.tasks[0]?.taskContext?.boundKnowledge?.checks ?? [];
    expect(checks).toHaveLength(2);
    const inviteReq = checks.find((c) => c.decisionId === 'D-invite-dialog')!.request;
    const profileReq = checks.find((c) => c.decisionId === 'D-profile-panel')!.request;

    const testPath = 'tests/ui-panels.test.ts';
    const testSource = emitApprovedChecksVitest({
      bindingModule: '../src/ui-panels.js',
      checks: [
        { propertyRef: inviteReq.propertyRef, cases: inviteReq.cases, bindingName: 'checkInviteDialog' },
        { propertyRef: profileReq.propertyRef, cases: profileReq.cases, bindingName: 'checkProfilePanel' },
      ],
    });
    const probeArgv = boundProbeArgv(prepared, testPath);
    const baseRuns = [
      await ws.measureBaseRun({ decisionId: 'D-invite-dialog', testPath, testSource, probeArgv }),
      await ws.measureBaseRun({ decisionId: 'D-profile-panel', testPath, testSource, probeArgv }),
    ];

    const worktreePath = await ws.createTaskWorktree('T-01', {
      [testPath]: testSource,
      'src/ui-panels.ts': [
        "import { expect } from 'vitest';",
        'export function checkInviteDialog(c: { input: string; expected: boolean }): void {',
        "  expect(c.input.includes('@') && c.input.includes('.')).toBe(c.expected);",
        '}',
        'export function checkProfilePanel(c: { input: string; expected: string }): void {',
        "  const badge = Number(c.input) > 99 ? '99+' : c.input;",
        '  expect(badge).toBe(c.expected);',
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const receipt = receiptOf(await ws.settle('batch-multi-single-file', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns,
      evidence: [],
    }]));
    expect(receipt.outcome).toBe('settled');
    expect(receipt.findings).toEqual([]);
    expect(receipt.acceptedTasks).toEqual(['T-01']);

    const checked = await readSettlementCheckedDecisions(ws.events, receipt);
    expect(checked).toEqual(expect.arrayContaining([
      expect.objectContaining({ decisionId: 'D-invite-dialog', testPath, perturbation: { totalCases: 2, killedCases: 2, passed: true } }),
      expect.objectContaining({ decisionId: 'D-profile-panel', testPath, perturbation: { totalCases: 2, killedCases: 2, passed: true } }),
    ]));

    const unitResults = ws.events.readDesignUnits(ws.streamId).results
      .map((row) => JSON.parse(row.result) as Record<string, unknown>);
    expect(unitResults).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'decision', reference: `${ws.streamId}#D-invite-dialog@1`, level: 'verified' }),
      expect.objectContaining({ kind: 'decision', reference: `${ws.streamId}#D-profile-panel@1`, level: 'verified' }),
    ]));
  });

  it('P1: metamorphic preserves-unmentioned-keys check fails when range=7d drops kind and passes when frame-preserving', async () => {
    const decisions: readonly DesignDecision[] = [{
      id: 'D-query-frame',
      question: 'Must updating range preserve unmentioned query parameters such as kind?',
      default: 'Preserve all unmentioned query parameters across range updates.',
      status: 'approved',
      appliesTo: ['DR-1'],
      round: 1,
      check: {
        kind: 'testgen',
        domain: {
          input: {
            kind: 'record',
            fields: {
              kind: { kind: 'enum', values: ['all', 'bugs', 'features'] },
              range: { kind: 'enum', values: ['24h', '7d', '30d'] },
            },
          },
          expected: {
            kind: 'string',
            alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789?=&',
            minLength: 1,
            maxLength: 64,
          },
        },
        cases: [
          { input: { kind: 'bugs', range: '7d' }, expected: '?kind=bugs&range=7d' },
          { input: { kind: 'features', range: '7d' }, expected: '?kind=features&range=7d' },
        ],
        metamorphic: ['preserves-unmentioned-keys'],
      },
    }];
    const planText = buildPlanText({
      requirements: ['DR-1'],
      headings: ['### DR-1: Query parameter frame preservation', 'Updating range keeps kind and other params intact.'],
      tasks: [makeTask({ id: 'T-01', implements: ['DR-1'], files: ['src/query-params.ts'], testFiles: ['tests/query-params.test.ts'] })],
      decisions,
    });

    const ws = await createE2eWorkspace('sota-metamorphic-x10', planText);
    const prepared = await ws.prepare();
    const check = prepared.capsule.graph.tasks[0]?.taskContext?.boundKnowledge?.checks?.[0];
    expect(check?.request.metamorphic).toEqual(['preserves-unmentioned-keys']);
    expect(check?.request.cases).toHaveLength(2);

    const testPath = 'tests/query-params.test.ts';
    const descriptor = JSON.stringify({
      propertyRef: check!.request.propertyRef,
      cases: check!.request.cases,
      metamorphic: ['preserves-unmentioned-keys'],
    });
    const testSource = [
      `// @remit-check ${descriptor}`,
      "import { describe, expect, it } from 'vitest';",
      "import { updateQueryParams } from '../src/query-params.js';",
      '',
      "describe('preserves-unmentioned-keys metamorphic relation', () => {",
      "  it('preserves kind and other unmentioned params when changing range to 7d', () => {",
      `    const cases = ${JSON.stringify(check!.request.cases)};`,
      '    const perturbIdx = process.env.REMIT_PERTURB_CASE_INDEX ? Number(process.env.REMIT_PERTURB_CASE_INDEX) : undefined;',
      '    const overrideJson = process.env.REMIT_OVERRIDE_EXPECTED_JSON;',
      '    for (let i = 0; i < cases.length; i += 1) {',
      '      const row = cases[i]!;',
      '      const expected = perturbIdx === i && overrideJson !== undefined ? JSON.parse(overrideJson) : row.expected;',
      '      const initial = `?kind=${row.input.kind}&range=24h`;',
      '      expect(updateQueryParams(initial, { range: row.input.range })).toBe(expected);',
      '    }',
      "    const pairs: [string, Record<string, string>][] = [",
      "      ['?kind=bugs&range=24h', { range: '7d' }],",
      "      ['?kind=features&range=30d&q=auth', { range: '7d' }],",
      '    ];',
      '    for (const [initial, patch] of pairs) {',
      '      const before = new URLSearchParams(initial);',
      '      const after = new URLSearchParams(updateQueryParams(initial, patch));',
      '      for (const [key, val] of Object.entries(patch)) {',
      '        expect(after.get(key)).toBe(val);',
      '      }',
      '      for (const [key, val] of before.entries()) {',
      '        if (!Object.prototype.hasOwnProperty.call(patch, key)) {',
      '          expect(after.get(key)).toBe(val);',
      '        }',
      '      }',
      '    }',
      '  });',
      '});',
      '',
    ].join('\n');

    const probeArgv = boundProbeArgv(prepared, testPath);
    const baseRun = await ws.measureBaseRun({ decisionId: 'D-query-frame', testPath, testSource, probeArgv });
    expect(baseRun.exitCode).toBe(1);
    expect(classifyBaseFailure(baseRun.output, baseRun.exitCode)).toBe('missing-target');

    const worktreePath = await ws.createTaskWorktree('T-01', {
      [testPath]: testSource,
      'src/query-params.ts': [
        'export function updateQueryParams(_current: string, patch: Record<string, string>): string {',
        "  return `?range=${patch.range ?? '7d'}`;",
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const droppedKindReceipt = receiptOf(await ws.settle('batch-partial-drop', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns: [baseRun],
      evidence: [],
    }]));
    expect(droppedKindReceipt.outcome).toBe('corrective-capsule');
    expect(droppedKindReceipt.acceptedTasks).toEqual([]);
    expect(droppedKindReceipt.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'verification-failed' }),
    ]));

    await ws.repo.commitIn('T-01', {
      'src/query-params.ts': [
        'export function updateQueryParams(current: string, patch: Record<string, string>): string {',
        '  const params = new URLSearchParams(current);',
        '  for (const [key, value] of Object.entries(patch)) params.set(key, value);',
        '  return `?${params.toString()}`;',
        '}',
      ].join('\n'),
    });
    await ws.repo.land('T-01');

    const framePreservingReceipt = receiptOf(await ws.settle('batch-frame-preserved', [{
      taskId: 'T-01',
      fields: { worktreePath, branch: 'task/T-01' },
      baseRuns: [baseRun],
      evidence: [],
    }]));
    expect(framePreservingReceipt.outcome).toBe('settled');
    expect(framePreservingReceipt.findings).toEqual([]);
    expect(framePreservingReceipt.acceptedTasks).toEqual(['T-01']);

    const unitResults = ws.events.readDesignUnits(ws.streamId).results
      .map((row) => JSON.parse(row.result) as Record<string, unknown>);
    expect(unitResults).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'decision',
        reference: `${ws.streamId}#D-query-frame@1`,
        level: 'verified',
        baseOutcome: 'failed',
        finalOutcome: 'passed',
      }),
    ]));
  });
});
