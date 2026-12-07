/**
 * Tests for SOTA P1b (dual-polarity oracle perturbation and base failure classification),
 * P4c (multi-property structured check registration), and P6b (incremental slice settlement & Merkle overlays).
 * @oracle-sources: ../../../../src/verbs/settle/handler.ts, ../../../../.remit/invariants.md
 */
import { symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileAsync } from '../../../../tools/test-helpers/spawn.js';
import {
  computeCapsuleMerkle,
} from '../../../../src/contract/capsule/capsule-digest.js';
import type { RemitCapsuleV1 } from '../../../../src/contract/capsule/remit-capsule.js';
import { runWithDispatchContext } from '../../../../src/dispatch/dispatch-context.js';
import { foldSettledUnits, isVerifiedCheckRun, settledBatchOf } from '../../../../src/projections/views/design-units/settled.js';
import { foldPreparedUnits } from '../../../../src/projections/views/design-units/store.js';
import { EMPTY_DESIGN_UNIT_ROWS, type DesignUnitRowSet } from '../../../../src/storage/sqlite/design-unit-rows.js';
import { defineApprovedCheck, dispatch as testgen, emitApprovedChecksVitest } from '../../../../src/testgen/index.js';
import { commitPreparedCapsule } from '../../../../src/verbs/prepare/prepared-record.js';
import { adjudicateSettlement } from '../../../../src/verbs/settle/adjudicate.js';
import { compareCheckTables } from '../../../../src/verbs/settle/check-tables.js';
import { classifyBaseFailure, perturbationSummary, perturbCheckCases } from '../../../../src/verbs/settle/oracle-perturbation.js';
import { resolveTaskStanding } from '../../../../src/verbs/settle/task-standing.js';
import { canonicalCheckJson, type CheckDomain } from '../../../../src/workflow/design-record/decision-check.js';
import type { DesignDecision } from '../../../../src/workflow/design-record/schema.js';
import type { DesignUnitV1 } from '@lvlup-sw/bifrost-contracts/workflow';
import {
  STREAM,
  baseValidCapsule,
  capsuleWithTask,
  closeStore,
  correlation,
  openSeededStore,
  passingClaim,
  preparedCapsules,
  receiptOf,
  repository,
  seedPassingStaticAnalysis,
  seedPrepared,
  settle,
  scope,
  store,
  wiring,
  withVersion,
  worktreeOf,
  INTEGRATION_REF,
} from '../../../helpers/capsule/settle-handler-fixture.js';
import { task as approvedTask } from '../../../helpers/capsule/prepared-authority.js';
import { settlementFixture, textOf } from '../../../helpers/capsule/settlement-fixture.js';
import { nodeTestProfile, staticAnalysisTerm } from '../../../helpers/verification-profile.js';

const DIGEST = `sha256:${'0'.repeat(64)}`;
const BASE_COMMIT = 'a'.repeat(40);
const TIP_COMMIT = 'c'.repeat(40);
const OBS_DIGEST = 'd'.repeat(64);
const BLOB_DIGEST = 'b'.repeat(40);

describe('P1b: deterministic dual-polarity oracle perturbation and base failure classification', () => {
  it('perturbs expected values deterministically across all CheckDomain kinds', () => {
    const cases: { name: string; domain: CheckDomain; values: readonly unknown[] }[] = [
      { name: 'boolean', domain: { kind: 'boolean' }, values: [true, false] },
      { name: 'integer', domain: { kind: 'integer', min: '-100000000000000000000', max: '10' }, values: ['-100000000000000000000', '10'] },
      { name: 'number', domain: { kind: 'number', min: 0, max: 5 }, values: [0, 5, 2.5] },
      { name: 'string', domain: { kind: 'string', alphabet: 'ab', minLength: 1, maxLength: 3 }, values: ['a', 'aba'] },
      { name: 'enum', domain: { kind: 'enum', values: ['red', 'green', 'blue'] }, values: ['red', 'blue'] },
      { name: 'nullable', domain: { kind: 'nullable', value: { kind: 'boolean' } }, values: [null, true] },
      { name: 'array', domain: { kind: 'array', element: { kind: 'integer', min: '0', max: '2' }, minLength: 1, maxLength: 2 }, values: [['0'], ['2', '2']] },
      { name: 'record', domain: { kind: 'record', fields: { ok: { kind: 'boolean' }, code: { kind: 'enum', values: ['a', 'b'] } } }, values: [{ ok: true, code: 'a' }] },
    ];

    for (const entry of cases) {
      const wrappedDomain: CheckDomain = {
        kind: 'record',
        fields: { input: { kind: 'boolean' }, expected: entry.domain },
      };
      const rows = entry.values.map((expected, index) => ({ input: index % 2 === 0, expected: expected as never }));
      const first = perturbCheckCases(wrappedDomain, rows);
      const second = perturbCheckCases(wrappedDomain, rows);
      expect(first, entry.name).toEqual(second);
      expect(first).toHaveLength(rows.length);
      for (const [idx, item] of first.entries()) {
        expect(item.caseIndex).toBe(idx);
        expect(canonicalCheckJson(item.perturbedExpected)).not.toBe(canonicalCheckJson(item.originalExpected));
        expect((item.caseValue as Record<string, unknown>).expected).toEqual(item.perturbedExpected);
      }
    }

    const singletonDomain: CheckDomain = { kind: 'enum', values: ['only'] };
    const singletonFallback = perturbCheckCases(singletonDomain, [{ input: 'x', expected: 'only' }]);
    expect(singletonFallback[0]?.strategy).toBe('fallback-mutation');
    expect(singletonFallback[0]?.perturbedExpected).not.toBe('only');
  });

  it('classifies baseRuns outputs into missing-target, assertion-failed, or runner-error', () => {
    expect(classifyBaseFailure('', 0)).toBeUndefined();
    expect(classifyBaseFailure('Error [ERR_MODULE_NOT_FOUND]: Cannot find module ./foo', 1)).toBe('missing-target');
    expect(classifyBaseFailure('Cannot find module \'../src/answer.cjs\'', 1)).toBe('missing-target');
    expect(classifyBaseFailure('System.NotImplementedException: todo', 1)).toBe('missing-target');
    expect(classifyBaseFailure('TypeError: formatBadge is not a function', 1)).toBe('missing-target');
    expect(classifyBaseFailure('AssertionError [ERR_ASSERTION]: expected 1 to be 2', 1)).toBe('assertion-failed');
    expect(classifyBaseFailure('expected 99+ got 100', 1)).toBe('assertion-failed');
    expect(classifyBaseFailure('TestGen property oracle returned false', 1)).toBe('assertion-failed');
    expect(classifyBaseFailure('SyntaxError: Unexpected token', 2)).toBe('runner-error');
  });

  it('evaluates both decision and requirement checks in settled.ts and rejects vacuous bindings', () => {
    const base = (id: string) => ({ reference: `f#${id}@1`, feature: 'f', id, designVersion: 1, title: id, text: id, digest: DIGEST });
    const units: DesignUnitV1[] = [
      { kind: 'requirement', ...base('DR-1') },
      { kind: 'task', ...base('T-1'), touches: ['src/t1.ts'] },
      { kind: 'decision', ...base('D-1'), status: 'approved', question: 'D-1?', default: 'Use D-1.', appliesTo: ['f#DR-1@1'], round: 1 },
      { kind: 'decision', ...base('D-vac'), status: 'approved', question: 'D-vac?', default: 'Use D-vac.', appliesTo: ['f#DR-1@1'], round: 1 },
    ];
    const links = [
      { kind: 'implements' as const, from: 'f#T-1@1', to: 'f#DR-1@1' },
      { kind: 'appliesTo' as const, from: 'f#D-1@1', to: 'f#DR-1@1' },
      { kind: 'appliesTo' as const, from: 'f#D-vac@1', to: 'f#DR-1@1' },
    ];
    const prepared = foldPreparedUnits(EMPTY_DESIGN_UNIT_ROWS, { sequence: 2, type: 'workflow.prepared', timestamp: 't2' }, { designVersion: 1, units, links });

    const data = { operationId: 'op-1' };
    const bundleDoc = {
      capsule: { designVersion: 'design-v1', batchId: 'b-1' },
      outcome: 'settled',
      acceptedTasks: ['T-1'],
      claims: [{ taskId: 'T-1', fields: {}, evidence: [] }],
      verification: [{ taskId: 'T-1', outcome: 'verified' }],
      integration: { tip: TIP_COMMIT },
      checkedDecisions: [
        {
          decisionId: 'D-1',
          taskId: 'T-1',
          baseCommit: BASE_COMMIT,
          testPath: 'tests/d1.test.ts',
          testBlob: BLOB_DIGEST,
          repository: '/repo/.git',
          baseOutcome: 'passed',
          baseFailureKind: 'missing-target',
          finalCommit: TIP_COMMIT,
          finalObservation: OBS_DIGEST,
          perturbation: perturbationSummary(3, 3),
        },
        {
          decisionId: 'D-vac',
          taskId: 'T-1',
          baseCommit: BASE_COMMIT,
          testPath: 'tests/dvac.test.ts',
          testBlob: BLOB_DIGEST,
          repository: '/repo/.git',
          baseOutcome: 'failed',
          baseFailureKind: 'assertion-failed',
          finalCommit: TIP_COMMIT,
          finalObservation: OBS_DIGEST,
          perturbation: perturbationSummary(3, 1),
        },
        {
          decisionId: 'DR-1',
          taskId: 'T-1',
          baseCommit: BASE_COMMIT,
          testPath: 'tests/dr1.test.ts',
          testBlob: BLOB_DIGEST,
          repository: '/repo/.git',
          baseOutcome: 'passed',
          finalCommit: TIP_COMMIT,
          finalObservation: OBS_DIGEST,
          perturbation: perturbationSummary(2, 2),
        },
      ],
    };

    const folded = foldSettledUnits(
      prepared,
      settledBatchOf(data, bundleDoc),
      { sequence: 5, type: 'execution.settled', timestamp: 't5', data },
      [],
      new Map(),
    );
    const results = new Map(folded.results.map((r) => {
      const parsed = JSON.parse(r.result) as Record<string, unknown>;
      return [parsed.reference as string, parsed];
    }));
    expect(results.get('f#D-1@1')).toMatchObject({ kind: 'decision', level: 'settled-under' });
    expect(results.get('f#D-1@1')?.checkNote).toBeUndefined();
    expect(results.get('f#D-vac@1')).toMatchObject({ kind: 'decision', level: 'settled-under', checkNote: 'cannot-fail' });
    expect(results.get('f#DR-1@1')).toMatchObject({ kind: 'requirement', evidence: [{ kind: 'test', ref: 'tests/dr1.test.ts' }] });

    expect(isVerifiedCheckRun({
      decisionId: 'D-err', taskId: 'T-1', baseCommit: BASE_COMMIT, testPath: 'tests/err.test.ts', testBlob: BLOB_DIGEST,
      repository: '/repo/.git', baseOutcome: 'failed', baseFailureKind: 'runner-error',
      finalCommit: TIP_COMMIT, finalObservation: OBS_DIGEST,
    })).toBe(false);
  });
});

describe('P4c: multi-property structured check registration and boundary fixes', () => {
  it('extracts multiple checks cleanly from defineApprovedCheck, @remit-check descriptors, and reordered legacy blocks', () => {
    const req1 = {
      contractVersion: 2 as const,
      propertyRef: 'feat#D-first@1',
      assumptions: [] as [],
      domain: { kind: 'record' as const, fields: { input: { kind: 'boolean' as const }, expected: { kind: 'boolean' as const } } },
      cases: [{ input: true, expected: true }, { input: false, expected: false }],
    };
    const req2 = {
      contractVersion: 2 as const,
      propertyRef: 'feat#DR-second@1',
      assumptions: [] as [],
      domain: { kind: 'record' as const, fields: { input: { kind: 'integer' as const, min: '0', max: '10' }, expected: { kind: 'boolean' as const } } },
      cases: [{ input: '0', expected: false }, { input: '10', expected: true }],
    };

    const structuredSource = emitApprovedChecksVitest({
      bindingModule: './binding.js',
      checks: [
        { propertyRef: req1.propertyRef, cases: req1.cases, bindingName: 'checkFirst' },
        { propertyRef: req2.propertyRef, cases: req2.cases, bindingName: 'checkSecond', metamorphic: ['idempotent'] },
      ],
    });
    const structuredResult = compareCheckTables(
      [
        { decisionId: 'D-first', unitKind: 'decision', request: req1 },
        { decisionId: 'DR-second', unitKind: 'requirement', request: req2 },
      ],
      new Map([['tests/multi.test.ts', structuredSource]]),
    );
    expect(structuredResult.mismatches).toEqual([]);
    expect(structuredResult.paths.get('D-first')).toEqual(['tests/multi.test.ts']);
    expect(structuredResult.paths.get('DR-second')).toEqual(['tests/multi.test.ts']);

    const reorderedLegacy = `
describe('first', () => {
  it('Case_1', async () => {
    const source = JSON.parse(${JSON.stringify(JSON.stringify(req1.cases[0]))});
    await runCaseA(source);
  });
  it('Case_2', async () => {
    const source = JSON.parse(${JSON.stringify(JSON.stringify(req1.cases[1]))});
    await runCaseA(source);
  });
  function runCaseA(s: unknown) {
    return { version: 2, propertyRef: ${JSON.stringify(req1.propertyRef)}, method: "property", s };
  }
});
describe('second', () => {
  it('Case_1', async () => {
    const source = JSON.parse(${JSON.stringify(JSON.stringify(req2.cases[0]))});
    await runCaseB(source);
  });
  it('Case_2', async () => {
    const source = JSON.parse(${JSON.stringify(JSON.stringify(req2.cases[1]))});
    await runCaseB(source);
  });
  function runCaseB(s: unknown) {
    return { version: 2, propertyRef: ${JSON.stringify(req2.propertyRef)}, method: "property", s };
  }
});
`;
    const legacyResult = compareCheckTables(
      [
        { decisionId: 'D-first', request: req1 },
        { decisionId: 'DR-second', request: req2 },
      ],
      new Map([['tests/reordered.test.ts', reorderedLegacy]]),
    );
    expect(legacyResult.mismatches).toEqual([]);

    const hoistedLegacy = `
function runCaseFirst() { return { version: 2, propertyRef: ${JSON.stringify(req1.propertyRef)}, method: "property" }; }
function runCaseSecond() { return { version: 2, propertyRef: ${JSON.stringify(req2.propertyRef)}, method: "property" }; }
it('A1', () => { const source = JSON.parse(${JSON.stringify(JSON.stringify(req1.cases[0]))}); runCaseFirst(); });
it('A2', () => { const source = JSON.parse(${JSON.stringify(JSON.stringify(req1.cases[1]))}); runCaseFirst(); });
it('B1', () => { const source = JSON.parse(${JSON.stringify(JSON.stringify(req2.cases[0]))}); runCaseSecond(); });
it('B2', () => { const source = JSON.parse(${JSON.stringify(JSON.stringify(req2.cases[1]))}); runCaseSecond(); });
`;
    const hoistedResult = compareCheckTables(
      [
        { decisionId: 'D-first', request: req1 },
        { decisionId: 'DR-second', request: req2 },
      ],
      new Map([['tests/hoisted.test.ts', hoistedLegacy]]),
    );
    expect(hoistedResult.mismatches).toEqual([]);

    const conflictingSource = `
// @remit-check ${JSON.stringify({ propertyRef: req1.propertyRef, cases: req1.cases })}
// @remit-check ${JSON.stringify({ propertyRef: req1.propertyRef, cases: [req1.cases[0]] })}
`;
    const conflictResult = compareCheckTables(
      [{ decisionId: 'D-first', request: req1 }],
      new Map([['tests/conflict.test.ts', conflictingSource]]),
    );
    expect(conflictResult.mismatches).toHaveLength(1);
    expect(conflictResult.mismatches[0]?.message).toContain('conflicting check tables');
  });

  it('supports runtime perturbation overrides in defineApprovedCheck', async () => {
    const seen: { index: number; perturbed: boolean; expected: unknown }[] = [];
    await defineApprovedCheck(
      {
        propertyRef: 'feat#D-1@1',
        cases: [{ input: 1, expected: 'one' }, { input: 2, expected: 'two' }],
      },
      (c, meta) => {
        seen.push({ index: meta.index, perturbed: meta.perturbed, expected: c.expected });
      },
      {
        env: {
          REMIT_PERTURB_PROPERTY_REF: 'feat#D-1@1',
          REMIT_PERTURB_CASE_INDEX: '1',
          REMIT_OVERRIDE_EXPECTED_JSON: '"perturbed-two"',
        },
      },
    );
    expect(seen).toEqual([{ index: 1, perturbed: true, expected: 'perturbed-two' }]);
  });
});

describe('end-to-end settle with multi-check files, perturbation kills, and vacuous-binding refusal', () => {
  const VERSION = 91;
  const DECISIONS: readonly DesignDecision[] = [
    {
      id: 'D-alpha',
      question: 'Alpha mapping?',
      default: 'True above zero.',
      status: 'approved',
      appliesTo: ['DR-1'],
      round: 1,
      check: {
        kind: 'testgen',
        domain: { input: { kind: 'integer', min: '0', max: '10' }, expected: { kind: 'boolean' } },
        cases: [{ input: '0', expected: false }, { input: '1', expected: true }],
      },
    },
    {
      id: 'D-beta',
      question: 'Beta badge?',
      default: 'Cap at 99+.',
      status: 'approved',
      appliesTo: ['DR-1'],
      round: 1,
      check: {
        kind: 'testgen',
        domain: { input: { kind: 'integer', min: '0', max: '100' }, expected: { kind: 'string', alphabet: '0123456789+', minLength: 1, maxLength: 4 } },
        cases: [{ input: '0', expected: '0' }, { input: '100', expected: '99+' }],
      },
    },
  ];

  function multiCheckCapsule(): RemitCapsuleV1 {
    const base = withVersion(baseValidCapsule(), VERSION);
    return { ...base, identity: { ...base.identity, designVersion: 'design-v1' } };
  }

  beforeEach(async () => {
    await openSeededStore();
    await symlink(resolve(import.meta.dirname, '../../../../node_modules'), join(repository.checkout, 'node_modules'), 'dir');
    await seedPrepared(multiCheckCapsule(), [], DECISIONS, { bindKnowledge: true });
  });

  afterEach(closeStore);

  it('settles a single file hosting two checks when honest bindings kill 100% of perturbations, and refuses vacuous bindings', async () => {
    const bound = preparedCapsules.get(VERSION)?.graph.tasks.find((t) => t.taskId === 'task-verify')?.taskContext?.boundKnowledge?.checks ?? [];
    expect(bound).toHaveLength(2);
    const alphaReq = bound.find((c) => c.decisionId === 'D-alpha')!.request;
    const betaReq = bound.find((c) => c.decisionId === 'D-beta')!.request;

    const multiFile = emitApprovedChecksVitest({
      bindingModule: '../src/multi-binding.js',
      checks: [
        { propertyRef: alphaReq.propertyRef, cases: alphaReq.cases, bindingName: 'checkAlpha' },
        { propertyRef: betaReq.propertyRef, cases: betaReq.cases, bindingName: 'checkBeta' },
      ],
    });

    await repository.commitIn('task-verify', {
      'tests/multi.test.ts': multiFile,
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({ private: true, scripts: { 'test:files': 'vitest run' } }),
      'src/multi-binding.ts': [
        "import { expect } from 'vitest';",
        'export function checkAlpha(c: { input: string; expected: boolean }) {',
        '  expect(Number(c.input) > 0).toBe(c.expected);',
        '}',
        'export function checkBeta(c: { input: string; expected: string }) {',
        "  const actual = Number(c.input) > 99 ? '99+' : c.input;",
        '  expect(actual).toBe(c.expected);',
        '}',
      ].join('\n'),
    });
    await repository.land('task-verify');

    const honest = receiptOf(await settle({
      featureId: STREAM,
      capsuleVersion: VERSION,
      batchId: 'batch-multi-honest',
      claims: [passingClaim()],
    }));
    expect(honest.findings).toEqual([]);
    expect(honest.acceptedTasks).toEqual(['task-verify']);

    const alphaHistory = store.readDesignUnits(STREAM).results
      .map((r) => JSON.parse(r.result) as Record<string, unknown>)
      .filter((r) => r.kind === 'decision');
    expect(alphaHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({ reference: `${STREAM}#D-alpha@1`, level: 'settled-under' }),
      expect.objectContaining({ reference: `${STREAM}#D-beta@1`, level: 'settled-under' }),
    ]));

    const vacuousFileBinding = [
      "import { expect } from 'vitest';",
      'export function checkAlpha(_c: { input: string; expected: boolean }) {',
      '  expect(true).toBe(true);',
      '}',
      'export function checkBeta(c: { input: string; expected: string }) {',
      "  const actual = Number(c.input) > 99 ? '99+' : c.input;",
      '  expect(actual).toBe(c.expected);',
      '}',
    ].join('\n');
    await repository.commitIn('task-verify', {
      'src/multi-binding.ts': vacuousFileBinding,
    });
    await repository.land('task-verify');

    const vacuous = receiptOf(await settle({
      featureId: STREAM,
      capsuleVersion: VERSION,
      batchId: 'batch-multi-vacuous',
      claims: [passingClaim()],
    }));
    expect(vacuous.outcome).toBe('corrective-capsule');
    expect(vacuous.acceptedTasks).toEqual([]);
    expect(vacuous.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'verification-failed',
        message: expect.stringContaining('check-vacuous-binding'),
      }),
    ]));
  });

  it('allows identical duplicate propertyRef tables across two files without false matching.length !== 1 failure', async () => {
    const bound = preparedCapsules.get(VERSION)?.graph.tasks.find((t) => t.taskId === 'task-verify')?.taskContext?.boundKnowledge?.checks ?? [];
    const alphaReq = bound.find((c) => c.decisionId === 'D-alpha')!.request;
    const betaReq = bound.find((c) => c.decisionId === 'D-beta')!.request;

    const emittedAlpha = testgen('generate_property_tests', {
      ...alphaReq,
      framework: 'vitest',
      frameworkVersion: '3.2.7',
      target: { path: 'tests/alpha-a.test.ts', bindingModule: 'src/alpha-binding.ts' },
    });
    if (!emittedAlpha.ok) throw new Error('emit failed');
    const alphaSource = `${emittedAlpha.patch.split('\n').slice(5).filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n')}\n`;

    const betaFile = emitApprovedChecksVitest({
      bindingModule: '../src/beta-binding.js',
      checks: [{ propertyRef: betaReq.propertyRef, cases: betaReq.cases, bindingName: 'checkBeta' }],
    });

    await repository.commitIn('task-verify', {
      'tests/alpha-a.test.ts': alphaSource,
      'tests/alpha-b.test.ts': alphaSource,
      'tests/beta.test.ts': betaFile,
      '.gitignore': 'node_modules\n',
      'package.json': JSON.stringify({ private: true, scripts: { 'test:files': 'vitest run' } }),
      'src/alpha-binding.ts': [
        'export const isValid = (row: { input: string }) => /^\\d+$/.test(row.input);',
        'export const observe = (row: { input: string }) => Number(row.input) > 0;',
        'export const predicate = (row: { expected: boolean }, actual: boolean) => row.expected === actual;',
      ].join('\n'),
      'src/beta-binding.ts': [
        "import { expect } from 'vitest';",
        'export function checkBeta(c: { input: string; expected: string }) {',
        "  const actual = Number(c.input) > 99 ? '99+' : c.input;",
        '  expect(actual).toBe(c.expected);',
        '}',
      ].join('\n'),
    });
    await repository.land('task-verify');

    const receipt = receiptOf(await settle({
      featureId: STREAM,
      capsuleVersion: VERSION,
      batchId: 'batch-two-files-same-ref',
      claims: [passingClaim()],
    }));
    expect(receipt.findings).toEqual([]);
    expect(receipt.acceptedTasks).toEqual(['task-verify']);
  });
});

describe('P6b: incremental slice settlement and Merkle overlayOf standing', () => {
  const SECOND = 'task-second';

  function twoTaskDagCapsule(version = 95, withMerkle = false): RemitCapsuleV1 {
    const base = capsuleWithTask(SECOND, version);
    const withDeps: RemitCapsuleV1 = {
      ...base,
      identity: { ...base.identity, designVersion: 'design-v1' },
      graph: {
        ...base.graph,
        dependencies: [{ from: 'task-verify', to: SECOND }],
      },
      contracts: {
        ...base.contracts,
        taskResults: {
          ...base.contracts.taskResults,
          [SECOND]: [
            { name: 'passed', type: 'boolean', required: true },
            { name: 'worktreePath', type: 'string', required: false },
            { name: 'forkCommit', type: 'string', required: true },
          ],
        },
      },
      settlementContract: {
        ...base.settlementContract,
        requiredResults: ['task-verify', SECOND],
      },
    };
    return withMerkle
      ? { ...withDeps, identity: { ...withDeps.identity, merkle: computeCapsuleMerkle(withDeps) } }
      : withDeps;
  }

  function prepareWithMerkle(
    capsule: RemitCapsuleV1,
    tasks: ReturnType<typeof approvedTask>[],
    overlayOf?: { readonly capsuleVersion: string; readonly baseRootDigest: string; readonly changedTasks: readonly string[] },
  ) {
    const profile = nodeTestProfile();
    profile.staticAnalysis = staticAnalysisTerm({ lint: [process.execPath, 'verify.cjs', 'static'] });
    profile.integration.command = { state: 'resolved', argv: [process.execPath, 'verify.cjs', 'integration'], source: 'config' };
    const built = settlementFixture({
      capsule,
      scope,
      baseRef: INTEGRATION_REF,
      baseCommit: repository.baseCommit,
      profile,
      tasks,
      designRecord: { reference: 'fixture.md', text: textOf(tasks, []) },
    });
    const capsuleWithMerkle: RemitCapsuleV1 = {
      ...built.capsule,
      identity: {
        ...built.capsule.identity,
        merkle: computeCapsuleMerkle(built.capsule, overlayOf),
      },
    };
    return { ...built, capsule: capsuleWithMerkle };
  }

  beforeEach(async () => {
    await openSeededStore();
    await seedPrepared(twoTaskDagCapsule(95, false), [SECOND]);
    await seedPassingStaticAnalysis(SECOND);
  });

  afterEach(closeStore);

  it('adjudicateSettlement accepts a foundational taskSlice without marking downstream tasks missing', () => {
    const capsule = twoTaskDagCapsule(95, true);
    const verdict = adjudicateSettlement(
      capsule,
      [{ taskId: 'task-verify', fields: { passed: true }, evidence: [] }],
      [],
      { evidenceResolves: () => true, taskSlice: new Set(['task-verify']) },
    );
    expect(verdict.outcome).toBe('settled');
    expect(verdict.acceptedTasks).toEqual(['task-verify']);
    expect(verdict.adjudicated.requiredResults).toBe(1);

    const outOfSlice = adjudicateSettlement(
      capsule,
      [{ taskId: SECOND, fields: { passed: true, forkCommit: BASE_COMMIT }, evidence: [] }],
      [],
      { evidenceResolves: () => true, taskSlice: new Set(['task-verify']) },
    );
    expect(outOfSlice.outcome).toBe('rejected');
    expect(outOfSlice.findings[0]?.kind).toBe('unknown-task');
  });

  it('settles foundational slice first, refuses unsatisfied downstream slice, and honors Merkle overlayOf standing', async () => {
    const badSlice = await settle({
      featureId: STREAM,
      capsuleVersion: 95,
      batchId: 'slice-bad',
      taskSlice: [SECOND],
      claims: [{ taskId: SECOND, fields: { passed: true, worktreePath: worktreeOf(SECOND), forkCommit: repository.baseCommit }, evidence: [] }],
    });
    expect(badSlice).toMatchObject({
      success: false,
      error: { code: 'SLICE_DEPENDENCIES_UNSATISFIED' },
    });

    const firstSlice = receiptOf(await settle({
      featureId: STREAM,
      capsuleVersion: 95,
      batchId: 'slice-1',
      taskSlice: ['task-verify'],
      claims: [passingClaim()],
    }));
    expect(firstSlice.outcome).toBe('settled');
    expect(firstSlice.acceptedTasks).toEqual(['task-verify']);
    expect(firstSlice.phaseMove?.kind).toBe('not-decided');

    const v95 = preparedCapsules.get(95)!;
    const baseMerkle = computeCapsuleMerkle(v95);
    const v96Base: RemitCapsuleV1 = {
      ...v95,
      identity: { ...v95.identity, capsuleVersion: 96, merkle: undefined },
      settlementContract: {
        ...v95.settlementContract,
        taskVerification: {
          ...v95.settlementContract.taskVerification,
          [SECOND]: { ...v95.settlementContract.taskVerification![SECOND]!, riskTier: 'medium' },
        },
      },
    };
    const tasks96 = [
      approvedTask('task-verify', { title: 'verify the result' }),
      approvedTask(SECOND, { title: 'the second task', blockedBy: ['task-verify'], riskTier: 'medium' }),
    ];
    const preparedOverlay = prepareWithMerkle(v96Base, tasks96, {
      capsuleVersion: '95',
      baseRootDigest: baseMerkle.rootDigest,
      changedTasks: [SECOND],
    });
    await runWithDispatchContext(correlation(), () => commitPreparedCapsule(wiring(), {
      streamId: STREAM,
      operationId: 'prepare:overlay-96',
      requestDigest: 'sha256:overlay-96',
      workflowType: 'feature',
      capsule: preparedOverlay.capsule,
      definition: preparedOverlay.definition,
      plan: { digest: preparedOverlay.planDigest, designRecord: preparedOverlay.designRecord },
    }));

    const rows = await store.query(STREAM);
    const backend = store.getAppender().ensureSqliteBackendSync();
    const standing = await resolveTaskStanding({
      streamId: STREAM,
      taskId: 'task-verify',
      rows,
      bundles: store.bundleStore,
      lookupClaim: (id) => backend.lookupOperationClaim(id),
    });
    expect(standing.kind).toBe('accepted');

    const standingHead = standing.kind === 'accepted' ? standing.proof.headCommit : repository.baseCommit;
    await execFileAsync('git', ['merge', '--no-edit', standingHead], { cwd: worktreeOf(SECOND) });
    await repository.commitIn(SECOND, { 'src/second.ts': 'export const second = 2;\n' });
    await repository.land(SECOND);
    const secondSlice = receiptOf(await settle({
      featureId: STREAM,
      capsuleVersion: 96,
      batchId: 'slice-2',
      taskSlice: [SECOND],
      claims: [{
        taskId: SECOND,
        fields: { passed: true, worktreePath: worktreeOf(SECOND), forkCommit: standingHead },
        evidence: [],
      }],
    }));
    expect(secondSlice.outcome).toBe('settled');
    expect(secondSlice.acceptedTasks).toEqual([SECOND]);

    const v97Base: RemitCapsuleV1 = {
      ...preparedOverlay.capsule,
      identity: { ...preparedOverlay.capsule.identity, capsuleVersion: 97, merkle: undefined },
    };
    const preparedInvalid = prepareWithMerkle(v97Base, tasks96, {
      capsuleVersion: '96',
      baseRootDigest: preparedOverlay.capsule.identity.merkle!.rootDigest,
      changedTasks: ['task-verify'],
    });
    await runWithDispatchContext(correlation(), () => commitPreparedCapsule(wiring(), {
      streamId: STREAM,
      operationId: 'prepare:overlay-97',
      requestDigest: 'sha256:overlay-97',
      workflowType: 'feature',
      capsule: preparedInvalid.capsule,
      definition: preparedInvalid.definition,
      plan: { digest: preparedInvalid.planDigest, designRecord: preparedInvalid.designRecord },
    }));
    const invalidatedStanding = await resolveTaskStanding({
      streamId: STREAM,
      taskId: 'task-verify',
      rows: await store.query(STREAM),
      bundles: store.bundleStore,
      lookupClaim: (id) => backend.lookupOperationClaim(id),
    });
    expect(invalidatedStanding.kind).toBe('invalidated');
  });
});
