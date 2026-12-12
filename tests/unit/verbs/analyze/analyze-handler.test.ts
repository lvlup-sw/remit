/**
 * Unit tests for `handleAnalyzeDesign`, the four orthogonal specification lenses,
 * deterministic entailment pruning, optional bounded model sampling, and output schema substance.
 */

import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { EventStore } from '../../../../src/events/store.js';
import { withCappedShape } from '../../../../src/output-schema-declaration.js';
import type { DesignUnitView } from '../../../../src/projections/views/design-units/read-schema.js';
import { handleAnalyzeDesign } from '../../../../src/verbs/analyze/handler.js';
import type { ModelSamplingProvider } from '../../../../src/verbs/analyze/lenses.js';
import {
  AnalyzeDesignDataSchema,
  AnalyzeDesignOutputSchema,
} from '../../../../src/verbs/analyze/schemas.js';
import { rmrf } from '../../../../tools/test-helpers/temp-dir.js';

function makeDesignUnit(overrides: Partial<DesignUnitView> & { reference: string; stateName: string }): DesignUnitView {
  return {
    reference: overrides.reference,
    kind: overrides.kind ?? 'decision',
    title: overrides.title ?? overrides.reference,
    digest: overrides.digest ?? 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    size: overrides.size ?? 120,
    ...(overrides.intent !== undefined ? { intent: overrides.intent } : {}),
    state: {
      state: overrides.stateName,
      timestamp: '2026-12-06T00:00:00.000Z',
      trigger: { streamId: 'prior-feat', sequence: 1, eventType: 'execution.settled' },
    },
    ...(overrides.result !== undefined ? { result: overrides.result } : {}),
  };
}

describe('handleAnalyzeDesign (Multi-Lens Extraction + Entailment Pruning + Submodular EVOI)', () => {
  const tempDirs: string[] = [];

  async function makeContext(repoRoot: string): Promise<{ store: EventStore; ctx: DispatchContext }> {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), 'analyze-state-'));
    tempDirs.push(stateDir);
    const store = new EventStore(stateDir);
    await store.initialize();
    const ctx: DispatchContext = {
      stateDir,
      eventStore: store,
      enableTelemetry: false,
      cwd: repoRoot,
    };
    return { store, ctx };
  }

  function makeRepo(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'analyze-repo-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    mkdirSync(path.join(dir, 'tests'), { recursive: true });
    mkdirSync(path.join(dir, 'docs'), { recursive: true });
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmrf(dir);
      } catch {
      }
    }
  });

  it('AnalyzeDesignOutputSchema_IsSubstantiveAndNonVacuousPerINV17', () => {
    const declared = withCappedShape(AnalyzeDesignOutputSchema);
    expect(declared).toBeDefined();
    expect(AnalyzeDesignDataSchema.safeParse({ unexpected: true }).success).toBe(false);
    expect(
      AnalyzeDesignOutputSchema.safeParse({
        success: true,
        data: { arbitrary: 'wrong' },
        _meta: {},
        _perf: { ms: 1, bytes: 10, tokens: 3 },
      }).success,
    ).toBe(false);
  });

  it('extractsAllFourLensesDeterministicallyFromMarkdownMockupAndTypeScript', async () => {
    const repo = makeRepo();
    const { store, ctx } = await makeContext(repo);

    writeFileSync(
      path.join(repo, 'docs', 'design.md'),
      [
        '# User Filter and Patch Design',
        '',
        'The service supports filtering, sorting, pagination with limit up to 50, and patching user profiles.',
        'The UI shows loading and error states when fetching records.',
        '',
        '```remit-plan',
        JSON.stringify({
          version: 1,
          requirements: ['DR-1'],
          tasks: [
            {
              id: 'T-patch',
              title: 'Patch user profile and preserve sibling fields',
              implements: ['DR-1'],
              blockedBy: [],
              files: ['src/profile.ts'],
              testFiles: [],
              riskTier: 'high',
              boundaryTouching: true,
              testLayer: 'unit',
              acceptance: ['Patch updates target field'],
              instructions: 'Update profile fields.',
              parallelizable: true,
            },
          ],
        }),
        '```',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      path.join(repo, 'docs', 'mockup.html'),
      [
        '<form id="profile-form">',
        '  <input name="displayName" required />',
        '  <button type="button" id="archiveBtn">Archive Account</button>',
        '</form>',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      path.join(repo, 'src', 'profile.ts'),
      [
        "import { readFile } from 'node:fs/promises';",
        "export type ProfileStatus = 'active' | 'suspended' | 'archived';",
        'export interface ProfilePatch {',
        '  displayName?: string;',
        '  role?: string;',
        '}',
        'export async function updateProfile(patch: ProfilePatch, limit: number): Promise<unknown> {',
        '  void readFile;',
        '  return { patch, limit };',
        '}',
      ].join('\n'),
      'utf8',
    );

    const res = await handleAnalyzeDesign(
      {
        artifactPath: 'docs/design.md',
        mockupPaths: ['docs/mockup.html'],
        targetPaths: ['src/profile.ts'],
        budgetK: 20,
      },
      ctx,
    );

    expect(res.success).toBe(true);
    const parsed = AnalyzeDesignDataSchema.parse(res.data);
    expect(parsed.modelUsed).toBe(false);
    expect(parsed.candidates.length).toBeGreaterThanOrEqual(4);
    expect(parsed.counts.byLens.boundary).toBeGreaterThan(0);
    expect(parsed.counts.byLens.frame).toBeGreaterThan(0);
    expect(parsed.counts.byLens['cross-artifact']).toBeGreaterThan(0);
    expect(parsed.counts.byLens.constructive).toBeGreaterThan(0);
    expect(store.listStreams()).toEqual([]);
  });

  it('prunesQuestionsAnsweredByArtifactRulesSettledPrecedentsAndTestAssertions', async () => {
    const repo = makeRepo();
    const { ctx } = await makeContext(repo);

    writeFileSync(
      path.join(repo, 'docs', 'spec.md'),
      [
        '# Order Query Spec',
        '',
        '## Boundaries',
        '- For limit <= 0 (such as 0 or -1), the endpoint must reject with INVALID_INPUT instead of clamping.',
        '- For limit up to 100, exact upper bound 100 is inclusive and 101 must reject with INVALID_INPUT.',
        '- Pagination offset beyond totalCount must return an empty page with nextCursor null.',
        '- Updates must patch only named fields.',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      path.join(repo, 'src', 'orders.ts'),
      [
        'export interface OrderPatch { note?: string; status?: string; }',
        'export function updateOrders(patch: OrderPatch, limit: number, offset: number) {',
        '  return { patch, limit, offset };',
        '}',
      ].join('\n'),
      'utf8',
    );

    writeFileSync(
      path.join(repo, 'tests', 'orders.test.ts'),
      [
        "import { describe, it, expect } from 'vitest';",
        "describe('orders', () => {",
        "  it('rejects duplicate idempotency retry by replaying recorded outcome', () => {",
        "    const first = submitOrderRetry({ idempotencyKey: 'op-123', retry: true });",
        "    const replay = submitOrderRetry({ idempotencyKey: 'op-123', retry: true });",
        '    expect(replay.replayed).toBe(true);',
        '    expect(replay.outcome).toEqual(first.outcome);',
        '  });',
        '});',
      ].join('\n'),
      'utf8',
    );

    const settledFramePrecedent = makeDesignUnit({
      reference: 'prior-feat#DEC-FRAME@1',
      title: 'Preserve unmentioned sibling fields during patch',
      stateName: 'settled',
      intent: {
        touches: ['src/orders.ts'],
        question: 'During an update or patch operation, must unmentioned sibling fields remain preserved unchanged?',
        answer: 'Always preserve all unmentioned sibling fields verbatim during update or patch.',
      },
    });

    const supersededPrecedent = makeDesignUnit({
      reference: 'old-feat#DEC-OLD@1',
      title: 'Superseded pagination rule',
      stateName: 'superseded',
      intent: {
        touches: ['src/orders.ts'],
        question: 'Return 404 when pagination offset exceeds total',
        default: 'Reject with 404',
      },
    });

    const conflictingLivePrecedent = makeDesignUnit({
      reference: 'live-feat#DEC-CONFLICT@1',
      title: 'Legacy pagination out-of-range rejection',
      stateName: 'verified',
      intent: {
        touches: ['src/orders.ts'],
        text: 'When pagination offset exceeds total available records, always reject with INVALID_INPUT error.',
      },
    });

    const res = await handleAnalyzeDesign(
      {
        artifactPath: 'docs/spec.md',
        targetPaths: ['src/orders.ts'],
        testFiles: ['tests/orders.test.ts'],
      },
      ctx,
      {
        precedentUnits: [settledFramePrecedent, supersededPrecedent, conflictingLivePrecedent],
      },
    );

    expect(res.success).toBe(true);
    const data = AnalyzeDesignDataSchema.parse(res.data);

    const reasons = new Set(data.pruned.map((p) => p.reason));
    expect(reasons.has('explicit-in-artifact')).toBe(true);
    expect(reasons.has('settled-precedent')).toBe(true);
    expect(data.settledPrecedents.map((p) => p.reference)).toContain('prior-feat#DEC-FRAME@1');
    expect(data.settledPrecedents.map((p) => p.reference)).not.toContain('old-feat#DEC-OLD@1');
    expect(data.proposedSupersedes.map((s) => s.reference)).toContain('live-feat#DEC-CONFLICT@1');

    const resWithRetry = await handleAnalyzeDesign(
      {
        artifactContent: '# Retry Spec\n\nSupports retry and idempotency keys on `src/orders.ts`.',
        targetPaths: ['src/orders.ts'],
        testFiles: ['tests/orders.test.ts'],
      },
      ctx,
    );
    const retryData = AnalyzeDesignDataSchema.parse(resWithRetry.data);
    expect(retryData.pruned.some((p) => p.reason === 'existing-test-assertion')).toBe(true);
  });

  it('supportsOptionalBoundedModelSamplingAndFallsBackCleanlyOnError', async () => {
    const repo = makeRepo();
    const { ctx } = await makeContext(repo);

    const capturedRequests: { temperature?: number; maxTokens?: number }[] = [];
    const provider: ModelSamplingProvider = {
      name: 'mock-sampler',
      async sampleCandidates(req) {
        capturedRequests.push({
          ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
          ...(req.maxTokens === undefined ? {} : { maxTokens: req.maxTokens }),
        });
        if (req.lens === 'boundary') {
          return [
            {
              question: 'What happens when batch concurrency exceeds max 8 workers?',
              default: 'Queue excess items beyond concurrency 8.',
              contrast: {
                input: { concurrency: 9 },
                optionA: 'Queue 9th worker until slot frees.',
                optionB: 'Reject 9th request with 429 busy.',
                frame: 'Batches of <= 8 workers execute immediately.',
              },
              appliesTo: ['T-batch'],
              ambiguityProb: 0.9,
              strictPrior: 0.5,
              permissivePrior: 0.5,
              blastRadius: 2.2,
            },
          ];
        }
        if (req.lens === 'constructive') {
          throw new Error('upstream timeout');
        }
        return [];
      },
    };

    const res = await handleAnalyzeDesign(
      {
        artifactContent: '# Batch Runner\n\nRuns concurrent tasks up to limit 8.',
        targetPaths: ['src/batch.ts'],
        useModelSampling: true,
      },
      ctx,
      { modelProvider: provider },
    );
    expect(capturedRequests.length).toBeGreaterThan(0);
    for (const req of capturedRequests) {
      expect(req.temperature).toBe(0);
      expect(req.maxTokens).toBeLessThanOrEqual(1500);
    }

    expect(res.success).toBe(true);
    const data = AnalyzeDesignDataSchema.parse(res.data);
    expect(data.modelUsed).toBe(true);
    expect(data.warnings.some((w) => w.includes('constructive'))).toBe(true);
    expect(data.candidates.some((c) => c.question.includes('concurrency exceeds max 8'))).toBe(true);
  });

  it('returnsInvalidInputWhenArtifactIsMissingOrEscapesRepoRoot', async () => {
    const repo = makeRepo();
    const { ctx } = await makeContext(repo);

    const missing = await handleAnalyzeDesign({ targetPaths: ['src/a.ts'] }, ctx);
    expect(missing.success).toBe(false);
    expect(missing.error?.code).toBe('INVALID_INPUT');

    const escaped = await handleAnalyzeDesign({ artifactPath: '../outside.md' }, ctx);
    expect(escaped.success).toBe(false);
    expect(escaped.error?.code).toBe('INVALID_INPUT');
  });
});

it('draws questions from open design decisions and omits answered ones', async () => {
  const { extractLensCandidates } = await import('../../../../src/verbs/analyze/lenses.js');
  const decisions = [
    { id: 'D1', question: 'Which tenant owns a transferred subscription?', default: 'The recipient', appliesTo: ['T1'] },
    { id: 'D2', question: 'Are receipts portable?', default: 'No', status: 'answered' },
  ];
  const markdown = ['# Transfers', 'Must a transfer retain the invoice number?', '```remit-plan-v1',
    JSON.stringify({ decisions }), '```'].join('\n');
  const { candidates } = await extractLensCandidates({ markdown, mockups: [], sourceFiles: [], testFiles: [],
    precedentUnits: [], tasks: [], scope: [] });
  expect(candidates.map(candidate => candidate.question)).toEqual(['Which tenant owns a transferred subscription?',
    'Must a transfer retain the invoice number?']);
});
