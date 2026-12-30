/**
 * Worker-callable local claim preflight (`verify-claim`, P4b).
 * @oracle-sources: ../../../../src/verbs/preflight/verify-claim.ts, ../../../../.remit/invariants.md
 */
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RemitCapsuleV1Schema, type RemitCapsuleV1 } from '../../../../src/contract/capsule/remit-capsule.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../../../src/dispatch/dispatch-context.js';
import { EventStore } from '../../../../src/events/store.js';
import { canonicalPath } from '../../../../src/utils/git-tree.js';
import { handlePrepare } from '../../../../src/verbs/prepare/handler.js';
import type { ScopeGit } from '../../../../src/verbs/prepare/prepare-scope.js';
import type { PreparedCapsuleReceipt } from '../../../../src/verbs/prepare/types.js';
import {
  computeGitBlobDigest,
  handleVerifyClaim,
  perturbCheckValue,
  verifyClaimAgainstCapsule,
  VerifyClaimOutputSchema,
  type VerifyClaimOutput,
} from '../../../../src/verbs/preflight/verify-claim.js';
import { createInMemoryResolver } from '../../../../src/workflow/capabilities/resolver.js';
import type { CheckDomain } from '../../../../src/workflow/design-record/decision-check.js';
import { rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../../../helpers/capsule/prepared-authority.js';

const STREAM = 'feat-verify-claim';
const BASE_COMMIT = 'b'.repeat(40);
const BRANCH = 'feat/verify-claim';
const FIT_CAPS = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'subagent:spawn'];

let stateDir: string;
let checkout: string;
let store: EventStore;

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(tmpdir(), 'verify-claim-state-'));
  checkout = canonicalPath(await mkdtemp(path.join(tmpdir(), 'verify-claim-checkout-')));
  store = new EventStore(stateDir);
  await store.initialize();
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({
    name: 'verify-claim-fixture',
    scripts: { test: 'vitest run', 'test:files': 'vitest run', typecheck: 'tsc --noEmit', lint: 'eslint .' },
    devDependencies: { vitest: '^3.2.7' },
  }));
});

afterEach(async () => {
  store.close();
  await rmrfAsync(stateDir);
  await rmrfAsync(checkout);
});

function scopeGit(): ScopeGit {
  return {
    observe: async () => ({ kind: 'repository', toplevel: checkout, repository: `${checkout}/.git` }),
    commitOf: async (_checkout, ref) =>
      ref.startsWith('refs/tags/') ? { kind: 'absent' } : { kind: 'commit', commit: BASE_COMMIT },
    isAncestor: async () => ({ kind: 'ancestor' }),
  };
}

function dispatchCtx(): DispatchContext {
  return { stateDir, eventStore: store, enableTelemetry: false };
}

function operatorAuth() {
  const identity = deriveLocalOperatorIdentity(stateDir);
  return mintDispatchContext(undefined, snapshotCallerAuthorization(identity, createInMemoryResolver(FIT_CAPS)));
}

function emittedTestSource(
  entries: readonly { readonly propertyRef: string; readonly cases: readonly unknown[] }[],
): string {
  return entries
    .map(({ propertyRef, cases }) => {
      const header = `const replay = { version: 2, propertyRef: ${JSON.stringify(propertyRef)}, method: "property" };`;
      const body = cases
        .map((c) => `  const source = JSON.parse(${JSON.stringify(JSON.stringify(c))}); expect(fn(source.input)).toEqual(source.expected);`)
        .join('\n');
      return `${header}\n${body}`;
    })
    .join('\n\n');
}

async function prepareSampleCapsule(): Promise<RemitCapsuleV1> {
  const tasks = [
    task('T-01', {
      implements: ['DR-1'],
      files: ['src/badge.ts'],
      testFiles: ['tests/badge.test.ts', 'tests/req-badge.test.ts'],
    }),
  ];
  const designText = [
    '## Design & Rationale',
    '### DR-1: Badge cap',
    'Format badge text cleanly.',
    '## Tasks',
    '```remit-plan-v1',
    JSON.stringify({
      version: 1,
      requirements: [
        {
          id: 'DR-1',
          check: {
            kind: 'testgen',
            domain: { input: { kind: 'boolean' }, expected: { kind: 'boolean' } },
            cases: [
              { input: true, expected: true },
              { input: false, expected: false },
            ],
          },
        },
      ],
      tasks,
      decisions: [
        {
          id: 'D-badge',
          question: 'Cap at 99+?',
          default: 'Cap at 99+.',
          status: 'answered',
          answer: 'Cap at 99+ for >= 100.',
          appliesTo: ['DR-1'],
          round: 1,
          check: {
            kind: 'testgen',
            domain: {
              input: { kind: 'integer', min: '0', max: '200' },
              expected: { kind: 'string', alphabet: '0123456789+', minLength: 1, maxLength: 3 },
            },
            cases: [
              { input: '99', expected: '99' },
              { input: '100', expected: '99+' },
            ],
            waiveBoundaryCoverage: true,
          },
        },
      ],
    }, null, 2),
    '```',
    '',
  ].join('\n');

  const designRef = 'design.md';
  await writeFile(path.join(checkout, designRef), designText);
  const intent = {
    mode: 'bootstrap' as const,
    workflowType: 'feature' as const,
    baseRef: BRANCH,
    designRef,
    approval: {
      decision: 'approved' as const,
      designDigest: createHash('sha256').update(designText, 'utf8').digest('hex'),
      verificationProfileDigest: approvedProfileDigest(checkout),
    },
  };
  const prepared = await runWithDispatchContext(operatorAuth(), () =>
    handlePrepare({ featureId: STREAM, repoRoot: checkout, intent }, stateDir, dispatchCtx(), {
      catalogInvariants: () => [],
      now: () => '2026-12-06T12:00:00.000Z',
      scopeGit: scopeGit(),
    }),
  );
  if (!prepared.success) throw new Error(JSON.stringify(prepared.error));
  return RemitCapsuleV1Schema.parse((prepared.data as PreparedCapsuleReceipt).capsule);
}

describe('worker-callable local claim preflight (verify-claim, P4b)', () => {
  it('verifies scope, decision + requirement check tables, baseRuns, and dual-polarity perturbation with zero ledger writes', async () => {
    const capsule = await prepareSampleCapsule();
    const eventsBefore = await store.query(STREAM);
    const probe = capsule.settlementContract.verificationProfile!.tests.probe;
    const probePrefix = probe.command.state === 'resolved' ? probe.command.argv : ['npx', 'vitest', 'run'];
    const expectedArgv = probe.files === 'after-separator'
      ? [...probePrefix, '--', 'tests/badge.test.ts']
      : [...probePrefix, 'tests/badge.test.ts'];

    const decisionTestText = emittedTestSource([
      {
        propertyRef: `${STREAM}#D-badge@1`,
        cases: [
          { input: '99', expected: '99' },
          { input: '100', expected: '99+' },
        ],
      },
    ]);
    const reqTestText = emittedTestSource([
      {
        propertyRef: `${STREAM}#DR-1@1`,
        cases: [
          { input: true, expected: true },
          { input: false, expected: false },
        ],
      },
    ]);

    const workerTree = `${checkout}-wt-T-01`;
    const result = await handleVerifyClaim(
      {
        featureId: STREAM,
        taskId: 'T-01',
        worktreePath: workerTree,
        changedFiles: ['src/badge.ts', 'tests/badge.test.ts', 'tests/req-badge.test.ts'],
        fileContents: {
          'tests/badge.test.ts': decisionTestText,
          'tests/req-badge.test.ts': reqTestText,
        },
        claim: {
          fields: { worktreePath: workerTree, branch: 'task/T-01' },
          evidence: [],
          baseRuns: [
            {
              decisionId: 'D-badge',
              baseCommit: BASE_COMMIT,
              testBlob: computeGitBlobDigest(decisionTestText),
              argv: expectedArgv,
              exitCode: 1,
              output: 'AssertionError: expected 100 to equal 99+',
              baseFailureKind: 'assertion-failed',
              perturbation: { totalCases: 2, killedCases: 2, passed: true },
            },
          ],
        },
      },
      stateDir,
      dispatchCtx(),
      {
        observeWorktree: async () => ({
          kind: 'tree',
          toplevel: workerTree,
          repository: `${checkout}/.git`,
          branch: 'task/T-01',
          head: 'c'.repeat(40),
          holdsBase: true,
          dirtyPaths: [],
        }),
        evaluateCheck: async (unitId, input) => {
          if (unitId === 'D-badge') return Number(input) >= 100 ? '99+' : String(input);
          return input;
        },
      },
    );

    expect(result.success, JSON.stringify(result.error)).toBe(true);
    const out = VerifyClaimOutputSchema.parse(result.data) as VerifyClaimOutput;
    expect(out.issues).toEqual([]);
    expect(out.passed).toBe(true);
    expect(out.checks).toEqual({
      scopeOk: true,
      contractsOk: true,
      checkTablesOk: true,
      baseRunsOk: true,
      perturbationOk: true,
    });
    expect(out.perturbationSummaries).toEqual([
      { unitKind: 'decision', unitId: 'D-badge', totalCases: 2, killedCases: 2, passed: true },
      { unitKind: 'requirement', unitId: 'DR-1', totalCases: 2, killedCases: 2, passed: true },
    ]);
    expect(out.issues).toEqual([]);
    expect(await store.query(STREAM)).toEqual(eventsBefore);
  });

  it('catches out-of-scope file changes, requirement check-table mismatches, and invalid baseRuns', async () => {
    const capsule = await prepareSampleCapsule();
    const out = await verifyClaimAgainstCapsule(
      capsule,
      {
        taskId: 'T-01',
        worktreePath: checkout,
        changedFiles: ['src/badge.ts', 'src/unrelated-secret.ts'],
        fileContents: {
          'tests/badge.test.ts': emittedTestSource([
            {
              propertyRef: `${STREAM}#D-badge@1`,
              cases: [
                { input: '99', expected: '99' },
                { input: '100', expected: '99+' },
              ],
            },
          ]),
        },
        claim: {
          fields: { worktreePath: checkout },
          evidence: [],
          baseRuns: [
            {
              decisionId: 'D-badge',
              baseCommit: '0'.repeat(40),
              testBlob: '1'.repeat(40),
              argv: ['echo', 'fake'],
              exitCode: 1,
              output: 'TypeError: runner crashed',
              baseFailureKind: 'runner-error',
            },
          ],
        },
      },
    );

    expect(out.passed).toBe(false);
    expect(out.checks.scopeOk).toBe(false);
    expect(out.checks.checkTablesOk).toBe(false);
    expect(out.checks.baseRunsOk).toBe(false);
    const codes = new Set(out.issues.map((i) => i.code));
    expect(codes.has('WORKTREE_IS_COORDINATOR_CHECKOUT')).toBe(true);
    expect(out.issues.find((issue) => issue.code === 'FILE_OUT_OF_SCOPE')?.severity).toBe('warning');
    expect(codes.has('CHECK_TABLE_MISMATCH')).toBe(true);
    expect(codes.has('BASE_RUN_COMMIT_MISMATCH')).toBe(true);
    expect(codes.has('BASE_RUN_BLOB_MISMATCH')).toBe(true);
    expect(codes.has('BASE_RUN_ARGV_MISMATCH')).toBe(true);
    expect(codes.has('BASE_RUN_NOT_ASSERTION_KILL')).toBe(true);
  });

  it('detects vacuous counterfactual checks and tautological test files via local probe', async () => {
    const capsule = await prepareSampleCapsule();
    const dText = emittedTestSource([
      {
        propertyRef: `${STREAM}#D-badge@1`,
        cases: [
          { input: '99', expected: '99' },
          { input: '100', expected: '99+' },
        ],
      },
    ]);
    const drText = `${emittedTestSource([
      {
        propertyRef: `${STREAM}#DR-1@1`,
        cases: [
          { input: true, expected: true },
          { input: false, expected: false },
        ],
      },
    ])}\nit.skip('disabled', () => {});`;
    const probe = capsule.settlementContract.verificationProfile!.tests.probe;
    const probePrefix = probe.command.state === 'resolved' ? probe.command.argv : ['npx', 'vitest', 'run'];
    const expectedArgv = probe.files === 'after-separator'
      ? [...probePrefix, '--', 'tests/badge.test.ts']
      : [...probePrefix, 'tests/badge.test.ts'];

    const out = await verifyClaimAgainstCapsule(
      capsule,
      {
        taskId: 'T-01',
        worktreePath: `${checkout}-wt`,
        changedFiles: ['src/badge.ts', 'tests/badge.test.ts', 'tests/req-badge.test.ts'],
        fileContents: {
          'tests/badge.test.ts': dText,
          'tests/req-badge.test.ts': drText,
        },
        claim: {
          fields: { worktreePath: `${checkout}-wt` },
          evidence: [],
          baseRuns: [
            {
              decisionId: 'D-badge',
              baseCommit: BASE_COMMIT,
              testBlob: computeGitBlobDigest(dText),
              argv: expectedArgv,
              exitCode: 1,
              output: 'failed',
              baseFailureKind: 'assertion-failed',
            },
          ],
        },
      },
      {
        runProbe: async ({ mode }) => ({
          exitCode: mode === 'positive' ? 0 : 0,
          output: 'ok',
        }),
      },
    );

    expect(out.passed).toBe(false);
    expect(out.checks.perturbationOk).toBe(false);
    expect(out.issues.some((i) => i.code === 'TAUTOLOGICAL_TEST')).toBe(true);
    expect(out.issues.some((i) => i.code === 'COUNTERFACTUAL_NOT_KILLED')).toBe(true);
  });

  it('reports killedCases: 0 and passed: false when no perturbation evaluator, probe, or baseRuns.perturbation is supplied', async () => {
    const capsule = await prepareSampleCapsule();
    const dText = emittedTestSource([
      {
        propertyRef: `${STREAM}#D-badge@1`,
        cases: [
          { input: '99', expected: '99' },
          { input: '100', expected: '99+' },
        ],
      },
    ]);
    const drText = emittedTestSource([
      {
        propertyRef: `${STREAM}#DR-1@1`,
        cases: [
          { input: true, expected: true },
          { input: false, expected: false },
        ],
      },
    ]);
    const probe = capsule.settlementContract.verificationProfile!.tests.probe;
    const probePrefix = probe.command.state === 'resolved' ? probe.command.argv : ['npx', 'vitest', 'run'];
    const expectedArgv = probe.files === 'after-separator'
      ? [...probePrefix, '--', 'tests/badge.test.ts']
      : [...probePrefix, 'tests/badge.test.ts'];

    const out = await verifyClaimAgainstCapsule(capsule, {
      taskId: 'T-01',
      worktreePath: `${checkout}-wt`,
      changedFiles: ['src/badge.ts', 'tests/badge.test.ts', 'tests/req-badge.test.ts'],
      fileContents: {
        'tests/badge.test.ts': dText,
        'tests/req-badge.test.ts': drText,
      },
      claim: {
        fields: { worktreePath: `${checkout}-wt` },
        evidence: [],
        baseRuns: [
          {
            decisionId: 'D-badge',
            baseCommit: BASE_COMMIT,
            testBlob: computeGitBlobDigest(dText),
            argv: expectedArgv,
            exitCode: 1,
            output: 'AssertionError: expected 100 to equal 99+',
            baseFailureKind: 'assertion-failed',
          },
        ],
      },
    });

    expect(out.checks.checkTablesOk).toBe(true);
    expect(out.checks.perturbationOk).toBe(false);
    expect(out.passed).toBe(false);
    expect(out.perturbationSummaries).toEqual([
      { unitKind: 'decision', unitId: 'D-badge', totalCases: 2, killedCases: 0, passed: false },
      { unitKind: 'requirement', unitId: 'DR-1', totalCases: 2, killedCases: 0, passed: false },
    ]);
    expect(out.issues.filter((i) => i.code === 'PERTURBATION_NOT_EXECUTED')).toHaveLength(2);
  });

  it('generates distinct in-domain counterfactual values across all CheckDomain kinds', () => {
    const domains: { domain: CheckDomain; value: Parameters<typeof perturbCheckValue>[1]; distinct: boolean }[] = [
      { domain: { kind: 'boolean' }, value: true, distinct: true },
      { domain: { kind: 'integer', min: '0', max: '10' }, value: '10', distinct: true },
      { domain: { kind: 'integer', min: '5', max: '5' }, value: '5', distinct: false },
      { domain: { kind: 'number', min: 0, max: 1 }, value: 0.5, distinct: true },
      { domain: { kind: 'enum', values: ['a', 'b'] }, value: 'a', distinct: true },
      { domain: { kind: 'enum', values: ['only'] }, value: 'only', distinct: false },
      { domain: { kind: 'string', alphabet: 'ab', minLength: 1, maxLength: 3 }, value: 'a', distinct: true },
      { domain: { kind: 'nullable', value: { kind: 'boolean' } }, value: null, distinct: true },
      { domain: { kind: 'array', element: { kind: 'boolean' }, minLength: 0, maxLength: 2 }, value: [true], distinct: true },
      { domain: { kind: 'record', fields: { ok: { kind: 'boolean' } } }, value: { ok: false }, distinct: true },
    ];
    for (const entry of domains) {
      const perturbed = perturbCheckValue(entry.domain, entry.value);
      if (entry.distinct) {
        expect(perturbed).toBeDefined();
        expect(perturbed).not.toEqual(entry.value);
      } else {
        expect(perturbed).toBeUndefined();
      }
    }
  });
});
