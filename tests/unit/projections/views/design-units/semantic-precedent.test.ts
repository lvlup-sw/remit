/**
 * Tests for Priority 7: Hybrid Semantic + 1-Hop Import-Neighborhood Precedent Graph in `remit design`.
 * @oracle-sources: ../../../../../src/projections/views/design-units/read.ts, ../../../../../.remit/knowledge/semantic-plane.context.yaml
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DesignUnitV1 } from '@lvlup-sw/bifrost-contracts/workflow';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { contentDigest } from '../../../../../src/contract/capsule/capsule-digest.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../../../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../../../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../../../../src/dispatch/dispatch-context.js';
import { envelopeWrap } from '../../../../../src/envelope-wrap.js';
import { EventStore } from '../../../../../src/events/store.js';
import { expandImportNeighborhood, extractStaticImports, resolveImportTarget } from '../../../../../src/projections/views/design-units/import-graph.js';
import { handleDesign } from '../../../../../src/projections/views/design-units/read.js';
import { DesignOutputSchema } from '../../../../../src/projections/views/design-units/read-schema.js';
import {
  cosineSimilarity,
  DEFAULT_SEMANTIC_THRESHOLD,
  deserializeVector,
  encodeQuerySketch,
  encodeSemanticSketch,
  hybridSearchUnits,
  LOCAL_EMBEDDING_DIMS,
  LOCAL_EMBEDDING_MODEL,
  reciprocalRankFusion,
  serializeVector,
  type SemanticUnitCandidate,
} from '../../../../../src/projections/views/design-units/semantic-index.js';
import { foldSettledUnits, settledBatchOf } from '../../../../../src/projections/views/design-units/settled.js';
import {
  foldPreparedUnits,
  readDesignUnitEmbeddings,
  rebuildDesignUnits,
  upsertDesignUnitEmbeddings,
} from '../../../../../src/projections/views/design-units/store.js';
import { EMPTY_DESIGN_UNIT_ROWS } from '../../../../../src/storage/sqlite/design-unit-rows.js';
import { STORE_DB_FILENAME } from '../../../../../src/utils/paths.js';
import { handlePrepare, type PrepareDeps } from '../../../../../src/verbs/prepare/handler.js';
import { createInMemoryResolver } from '../../../../../src/workflow/capabilities/resolver.js';
import type { DesignTask } from '../../../../../src/workflow/design-record/schema.js';
import { makeTempDir, rmrfAsync } from '../../../../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../../../../helpers/capsule/prepared-authority.js';

const BASE = 'codex/integration';
const HEAD = 'b'.repeat(40);
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function createFixture() {
  const root = makeTempDir('semantic-precedent-');
  cleanup.push(() => rmrfAsync(root));
  const stateDir = path.join(root, 'state');
  const repoDir = path.join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  const events = new EventStore(stateDir);
  await events.initialize();
  cleanup.push(() => events.close());
  const ctx: DispatchContext = { stateDir, eventStore: events, cwd: repoDir, enableTelemetry: false };

  const prepare = async (stream: string, text: string, now = '2026-12-05T00:00:00.000Z') => {
    await writeFile(path.join(repoDir, 'plan.md'), text);
    if ((await events.query(stream)).length === 0) {
      await events.append(stream, {
        type: 'workflow.started',
        schemaVersion: '1.1',
        data: { featureId: stream, workflowType: 'feature', initialPhase: 'delegate' },
      });
      await events.append(stream, { type: 'state.patched', data: { patch: { 'synthesis.integrationBranch': BASE } } });
    }
    const deps: PrepareDeps = {
      now: () => now,
      catalogInvariants: () => [],
      scopeGit: {
        observe: async () => ({ kind: 'repository', toplevel: repoDir, repository: path.join(repoDir, '.git') }),
        commitOf: async (_checkout, ref) => (ref.startsWith('refs/tags/') ? { kind: 'absent' } : { kind: 'commit', commit: HEAD }),
        isAncestor: async () => ({ kind: 'ancestor' }),
      },
    };
    const identity = deriveLocalOperatorIdentity(stateDir);
    const dispatchCtx = mintDispatchContext(
      undefined,
      snapshotCallerAuthorization(identity, createInMemoryResolver(['fs:read', 'fs:write', 'shell:exec', 'remit'])),
    );
    const result = await runWithDispatchContext(dispatchCtx, () =>
      handlePrepare({
        featureId: stream,
        repoRoot: repoDir,
        intent: {
          mode: 'compile',
          designRef: 'plan.md',
          approval: {
            decision: 'approved',
            verificationProfileDigest: approvedProfileDigest(repoDir),
            designDigest: createHash('sha256').update(text).digest('hex'),
          },
        },
      }, stateDir, ctx, deps),
    );
    expect(result.success, JSON.stringify(result.error)).toBe(true);
  };

  const read = async (args: Record<string, unknown>, cwdOverride?: string): Promise<Record<string, unknown>> => {
    const result = await handleDesign(args, { ...ctx, cwd: cwdOverride ?? repoDir });
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    expect(DesignOutputSchema.safeParse(envelopeWrap(result, Date.now())).success, JSON.stringify(result)).toBe(true);
    return result.data as Record<string, unknown>;
  };

  return { root, repoDir, stateDir, events, ctx, prepare, read };
}

function designDoc(
  title: string,
  requirements: readonly { id: string; title: string; body: string; supersedes?: readonly string[] }[],
  tasks: readonly DesignTask[],
  decisions: readonly Record<string, unknown>[],
): string {
  const reqDefs = requirements.map(r => `### ${r.id}: ${r.title}\n${r.body}\n`).join('');
  const plan = {
    version: 1,
    requirements: requirements.map(r => (r.supersedes ? { id: r.id, supersedes: r.supersedes } : r.id)),
    decisions,
    tasks,
  };
  return `# ${title}\n## Design & Rationale\n${reqDefs}## Tasks\n\`\`\`remit-plan-v1\n${JSON.stringify(plan)}\n\`\`\`\n`;
}

describe('deterministic semantic sketch and RRF', () => {
  it('encodes deterministic L2-normalized Int8 sketches and matches conceptual vocabulary', () => {
    const first = encodeSemanticSketch('D-1: Payment replay', 'Payment replay returns original receipt', { kind: 'decision' });
    const second = encodeSemanticSketch('D-1: Payment replay', 'Payment replay returns original receipt', { kind: 'decision' });
    expect(first).toBeInstanceOf(Int8Array);
    expect(first).toHaveLength(LOCAL_EMBEDDING_DIMS);
    expect(Array.from(first)).toEqual(Array.from(second));

    const query = encodeQuerySketch('duplicate webhook retry idempotency');
    const unrelated = encodeSemanticSketch('DR-9: Kubernetes cluster', 'Kubernetes horizontal pod autoscaler CPU threshold');
    const simIdempotent = cosineSimilarity(query, first);
    const simUnrelated = cosineSimilarity(query, unrelated);

    expect(simIdempotent).toBeGreaterThanOrEqual(DEFAULT_SEMANTIC_THRESHOLD);
    expect(simIdempotent).toBeGreaterThan(simUnrelated + 0.15);
    expect(simUnrelated).toBeLessThan(DEFAULT_SEMANTIC_THRESHOLD);
  });

  it('round-trips int8 and f32 vectors cleanly', () => {
    const intVec = encodeQuerySketch('jwt token expiry refresh');
    const intRestored = deserializeVector(serializeVector(intVec), intVec.length, 'int8');
    expect(intRestored).toBeInstanceOf(Int8Array);
    expect(Array.from(intRestored)).toEqual(Array.from(intVec));

    const f32 = new Float32Array([0.5, -0.25, 0.75, 0]);
    const f32Restored = deserializeVector(serializeVector(f32), f32.length, 'f32');
    expect(f32Restored).toBeInstanceOf(Float32Array);
    expect(cosineSimilarity(f32, f32Restored)).toBeCloseTo(1, 5);
  });

  it('combines BM25 and cosine similarity via RRF and prioritizes live verified decisions', () => {
    const rrf = reciprocalRankFusion([
      [{ reference: 'a' }, { reference: 'b' }],
      [{ reference: 'b' }, { reference: 'c' }],
    ]);
    expect(rrf.get('b')!).toBeGreaterThan(rrf.get('a')!);
    expect(rrf.get('a')!).toBeGreaterThan(rrf.get('c')!);

    const vPayment = encodeSemanticSketch('Payment replay', 'Payment replay returns original receipt', { kind: 'decision' });
    const vWebhook = encodeSemanticSketch('Webhook retry', 'Duplicate webhook delivery skips processing', { kind: 'task' });
    const vSuperseded = encodeSemanticSketch('Old replay', 'Payment replay returns original receipt', { kind: 'decision' });
    const candidates: SemanticUnitCandidate[] = [
      { streamId: 's1', reference: 's1#D-verified@1', kind: 'decision', vector: vPayment, live: true, verifiedDecision: true },
      { streamId: 's2', reference: 's2#T-task@1', kind: 'task', vector: vWebhook, live: true, verifiedDecision: false },
      { streamId: 's0', reference: 's0#D-old@1', kind: 'decision', vector: vSuperseded, live: false, verifiedDecision: true },
    ];
    const hits = hybridSearchUnits({
      query: 'duplicate webhook retry idempotency',
      candidates,
      bm25Hits: [{ reference: 's1#D-verified@1' }],
      limit: 10,
      liveOnly: true,
    });
    expect(hits.map(h => h.reference)).toEqual(['s1#D-verified@1', 's2#T-task@1']);
    expect(hits[0]).toMatchObject({ match: 'hybrid', verifiedDecision: true });
    expect(hits[1]).toMatchObject({ match: 'semantic', verifiedDecision: false });

    const none = hybridSearchUnits({
      query: 'kubernetes',
      candidates,
      bm25Hits: [],
      limit: 10,
      liveOnly: true,
    });
    expect(none).toEqual([]);
  });
});

describe('SQLite embedding persistence and INV-1 ledger fold', () => {
  it('persists local embeddings on prepare and rebuilds them deterministically from the ledger fold', async () => {
    const s = await createFixture();
    await s.prepare(
      'payments',
      designDoc(
        'Payments',
        [{ id: 'DR-1', title: 'Idempotent settlement', body: 'Payment replay returns original receipt.' }],
        [task('T-1', { title: 'Handle payment replay', files: ['src/pay.ts'], implements: ['DR-1'] })],
        [{ id: 'D-1', question: 'How are payment replays handled?', default: 'Payment replay returns original receipt.', status: 'approved', appliesTo: ['DR-1'], round: 1 }],
      ),
    );
    const initial = readDesignUnitEmbeddings(s.events);
    expect(initial.length).toBeGreaterThan(0);
    expect(initial.every(row => row.model === LOCAL_EMBEDDING_MODEL && row.dims === LOCAL_EMBEDDING_DIMS && row.quantization === 'int8')).toBe(true);

    const db = new Database(path.join(s.stateDir, STORE_DB_FILENAME));
    try {
      db.prepare('DELETE FROM design_unit_embeddings').run();
      expect(db.prepare('SELECT count(*) AS count FROM design_unit_embeddings').get()).toEqual({ count: 0 });
    } finally {
      db.close();
    }

    const synced = readDesignUnitEmbeddings(s.events);
    expect(synced).toEqual(initial);

    const db2 = new Database(path.join(s.stateDir, STORE_DB_FILENAME));
    try {
      db2.prepare('DELETE FROM design_unit_embeddings').run();
    } finally {
      db2.close();
    }
    await rebuildDesignUnits(s.events, 'payments');
    const rebuilt = readDesignUnitEmbeddings(s.events);
    expect(rebuilt).toEqual(initial);
  });

  it('stores pluggable external f32 embeddings and prunes stale rows on replacement', async () => {
    const s = await createFixture();
    const digest = `sha256:${contentDigest('text')}`;
    const unit: DesignUnitV1 = {
      kind: 'decision', reference: 'ext#D-1@1', feature: 'ext', id: 'D-1', designVersion: 1,
      title: 'D-1', text: 'text', digest, status: 'approved', question: 'Q?', default: 'text', appliesTo: [], round: 1,
    };
    s.events.replaceDesignUnits('ext', foldPreparedUnits(EMPTY_DESIGN_UNIT_ROWS,
      { sequence: 1, type: 'workflow.prepared', timestamp: '2026-12-05T00:00:00.000Z' },
      { designVersion: 1, units: [unit], links: [] }));

    const externalVec = new Float32Array([0.1, 0.2, 0.3, 0.4]);
    upsertDesignUnitEmbeddings(s.events, [{
      streamId: 'ext',
      reference: 'ext#D-1@1',
      kind: 'decision',
      digest,
      model: 'external-embed-v1',
      dims: 4,
      quantization: 'f32',
      vector: serializeVector(externalVec),
    }]);

    const readBack = readDesignUnitEmbeddings(s.events, { model: 'external-embed-v1', streamId: 'ext' });
    expect(readBack).toHaveLength(1);
    expect(Array.from(deserializeVector(readBack[0]!.vector, 4, 'f32'))).toEqual(Array.from(externalVec));

    s.events.replaceDesignUnits('ext', EMPTY_DESIGN_UNIT_ROWS);
    expect(readDesignUnitEmbeddings(s.events, { model: 'external-embed-v1', streamId: 'ext' })).toEqual([]);
  });
});

describe('1-hop import-graph neighborhood expansion', () => {
  it('parses static ESM/TS imports while ignoring comments and resolves .js to .ts', () => {
    const source = `
      // import { ignored } from './commented-out.js';
      /* export * from './block-commented.js'; */
      import { alpha } from './alpha.js';
      import type { Beta } from '../shared/beta.js';
      export { gamma } from './gamma/index.js';
      import './side-effect.js';
      const lazy = () => import('./lazy.js');
      const legacy = require('./legacy.cjs');
      import { z } from 'zod';
    `;
    expect(extractStaticImports(source)).toEqual([
      './alpha.js',
      '../shared/beta.js',
      './gamma/index.js',
      './side-effect.js',
      './lazy.js',
      './legacy.cjs',
      'zod',
    ]);
    const existing = new Set(['src/payments/alpha.ts', 'src/shared/beta.ts', 'src/payments/gamma/index.ts']);
    expect(resolveImportTarget('src/payments/handler.ts', './alpha.js', existing)).toBe('src/payments/alpha.ts');
    expect(resolveImportTarget('src/payments/handler.ts', '../shared/beta.js', existing)).toBe('src/shared/beta.ts');
    expect(resolveImportTarget('src/payments/handler.ts', './gamma', existing)).toBe('src/payments/gamma/index.ts');
    expect(resolveImportTarget('src/payments/handler.ts', 'zod', existing)).toBeUndefined();
    expect(resolveImportTarget('src/payments/handler.ts', '../../../escape.js', existing)).toBeUndefined();
  });

  it('expands forward/reverse imports for existing files and directory-sibling imports for missing files', async () => {
    const root = makeTempDir('import-graph-');
    cleanup.push(() => rmrfAsync(root));
    await mkdir(path.join(root, 'src/payments'), { recursive: true });
    await mkdir(path.join(root, 'src/ledger'), { recursive: true });
    await mkdir(path.join(root, 'src/api'), { recursive: true });

    await writeFile(path.join(root, 'src/payments/stripe.ts'), "import { recordReceipt } from '../ledger/receipt.js';\nexport const s = recordReceipt;\n");
    await writeFile(path.join(root, 'src/ledger/receipt.ts'), 'export function recordReceipt() { return 1; }\n');
    await writeFile(path.join(root, 'src/api/router.ts'), "import { s } from '../payments/stripe.js';\nexport const r = s;\n");

    const existingExp = await expandImportNeighborhood({ cwd: root, files: ['src/payments/stripe.ts'] });
    expect(existingExp.neighbors.map(n => [n.file, n.relation])).toEqual([
      ['src/api/router.ts', 'reverse-import'],
      ['src/ledger/receipt.ts', 'forward-import'],
    ]);

    const missingExp = await expandImportNeighborhood({ cwd: root, files: ['src/payments/new-webhook.ts'] });
    expect(missingExp.neighbors.map(n => [n.file, n.relation])).toEqual([
      ['src/ledger/receipt.ts', 'sibling-import'],
      ['src/payments/stripe.ts', 'directory-sibling'],
    ]);
  });
});

describe('remit design precedent graph integration', () => {
  it('ranks direct touch -> 1-hop import neighbor -> high-confidence verified semantic precedent', async () => {
    const s = await createFixture();
    await mkdir(path.join(s.repoDir, 'src/webhooks'), { recursive: true });
    await mkdir(path.join(s.repoDir, 'src/ledger'), { recursive: true });
    await writeFile(path.join(s.repoDir, 'src/webhooks/existing.ts'), "import { storeReceipt } from '../ledger/receipt-store.js';\nexport const x = storeReceipt;\n");
    await writeFile(path.join(s.repoDir, 'src/ledger/receipt-store.ts'), 'export function storeReceipt() {}\n');

    await s.prepare(
      'pay-v1',
      designDoc(
        'Payments v1',
        [{ id: 'DR-1', title: 'Receipt persistence', body: 'Persist original charge state.' }],
        [task('T-pay', { title: 'Record charge receipt', files: ['src/billing/charge.ts'], implements: ['DR-1'] })],
        [{
          id: 'D-replay',
          question: 'What happens on payment replay?',
          default: 'Payment replay returns original receipt without double charging.',
          status: 'approved',
          appliesTo: ['DR-1'],
          round: 1,
        }],
      ),
      '2026-12-01T00:00:00.000Z',
    );
    const paySettled = settledBatchOf(
      { operationId: 'op-pay' },
      {
        capsule: { designVersion: 'design-v1', batchId: 'b-pay' },
        outcome: 'settled',
        integration: { tip: HEAD },
        acceptedTasks: ['T-pay'],
        findings: [],
        claims: [{ taskId: 'T-pay', fields: {}, evidence: [{ kind: 'test', ref: 'run-1' }] }],
        verification: [{ taskId: 'T-pay', outcome: 'verified' }],
        checkedDecisions: [{
          decisionId: 'D-replay',
          taskId: 'T-pay',
          baseCommit: 'a'.repeat(40),
          testPath: 'tests/pay-replay.test.ts',
          testBlob: 'c'.repeat(40),
          repository: s.repoDir,
          baseOutcome: 'failed',
          finalCommit: HEAD,
          finalObservation: 'd'.repeat(64),
        }],
      },
    );
    s.events.replaceDesignUnits(
      'pay-v1',
      foldSettledUnits(
        s.events.readDesignUnits('pay-v1'),
        paySettled,
        { sequence: 9, type: 'execution.settled', timestamp: '2026-12-01T01:00:00.000Z', data: { operationId: 'op-pay' } },
        [],
        new Map(),
      ),
      { sequence: 9, complete: true },
    );

    await s.prepare(
      'ledger-v1',
      designDoc(
        'Ledger v1',
        [{ id: 'DR-1', title: 'Store receipts', body: 'Write receipts atomically.' }],
        [task('T-ledger', { title: 'Write receipt store', files: ['src/ledger/receipt-store.ts'], implements: ['DR-1'] })],
        [],
      ),
      '2026-12-02T00:00:00.000Z',
    );

    await s.prepare(
      'old-superseded',
      designDoc(
        'Old superseded',
        [{ id: 'DR-1', title: 'Legacy retry', body: 'Superseded duplicate webhook retry rule.' }],
        [task('T-old', { title: 'Old task', files: ['src/other/old.ts'], implements: ['DR-1'] })],
        [{ id: 'D-old', question: 'Old retry?', default: 'Duplicate retry rule.', status: 'approved', appliesTo: ['DR-1'], round: 1 }],
      ),
      '2026-12-02T01:00:00.000Z',
    );
    await s.prepare(
      'direct-v1',
      designDoc(
        'Direct v1',
        [{ id: 'DR-1', title: 'Direct target', body: 'Handle incoming webhook event.', supersedes: ['old-superseded#DR-1', 'old-superseded#D-old', 'old-superseded#T-old'] }],
        [task('T-direct', { title: 'Direct file task', files: ['src/webhooks/existing.ts'], implements: ['DR-1'] })],
        [],
      ),
      '2026-12-03T00:00:00.000Z',
    );

    const data = await s.read({
      files: ['src/webhooks/existing.ts', 'src/webhooks/new-handler.ts'],
      includeNeighbors: true,
      intentQuery: 'duplicate webhook retry idempotency',
    });

    const refs = (data.units as { reference: string }[]).map(u => u.reference);
    const precedents = data.precedents as { reference: string; match: string; viaFile?: string; verified?: boolean }[];

    expect(refs.indexOf('direct-v1#T-direct@1')).toBeGreaterThanOrEqual(0);
    expect(refs.indexOf('ledger-v1#T-ledger@1')).toBeGreaterThan(refs.indexOf('direct-v1#T-direct@1'));
    expect(refs.indexOf('pay-v1#D-replay@1')).toBeGreaterThan(refs.indexOf('ledger-v1#T-ledger@1'));
    expect(refs).not.toContain('old-superseded#D-old@1');
    expect(refs).not.toContain('old-superseded#DR-1@1');

    expect(precedents.find(p => p.reference === 'direct-v1#T-direct@1')?.match).toBe('direct');
    expect(precedents.find(p => p.reference === 'ledger-v1#T-ledger@1')).toMatchObject({
      match: 'neighbor',
      viaFile: 'src/ledger/receipt-store.ts',
    });
    expect(precedents.find(p => p.reference === 'pay-v1#D-replay@1')).toMatchObject({
      match: 'semantic',
      verified: true,
    });

    const findRes = await s.read({ intentQuery: 'duplicate webhook retry idempotency' });
    expect(findRes.read).toBe('find');
    expect((findRes.heads as { reference: string }[]).map(h => h.reference)).toContain('pay-v1#D-replay@1');

    const currentRes = await s.read({ current: true, path: 'src/webhooks/', includeNeighbors: true, intentQuery: 'duplicate webhook retry idempotency' });
    expect(currentRes.read).toBe('current');
    expect((currentRes.units as { reference: string }[]).map(u => u.reference)).toContain('pay-v1#D-replay@1');

    const taskRes = await s.read({ featureId: 'direct-v1', taskId: 'T-direct', includeNeighbors: true, intentQuery: 'duplicate webhook retry idempotency' });
    expect(taskRes.read).toBe('context');
    const taskRefs = (taskRes.units as { reference: string }[]).map(u => u.reference);
    expect(taskRefs).toContain('ledger-v1#T-ledger@1');
    expect(taskRefs).toContain('pay-v1#D-replay@1');

    const again = await s.read({
      files: ['src/webhooks/existing.ts', 'src/webhooks/new-handler.ts'],
      includeNeighbors: true,
      intentQuery: 'duplicate webhook retry idempotency',
      ifDigest: data.digest,
    });
    expect(again).toEqual({ read: 'context', digest: data.digest, unchanged: true });

    const budgeted = await s.read({
      files: ['src/webhooks/existing.ts', 'src/webhooks/new-handler.ts'],
      includeNeighbors: true,
      intentQuery: 'duplicate webhook retry idempotency',
      budget: 250,
    });
    const keptSet = new Set((budgeted.units as { reference: string }[]).map(u => u.reference));
    for (const p of (budgeted.precedents as { reference: string }[] | undefined) ?? []) {
      expect(keptSet.has(p.reference)).toBe(true);
    }

    for (const bad of [
      { id: ['direct-v1#T-direct'], intentQuery: 'x' },
      { history: 'direct-v1#T-direct', includeNeighbors: true },
      { featureId: 'direct-v1', export: 'decisions', intentQuery: 'x' },
      { featureId: 'direct-v1', includeNeighbors: true },
    ]) {
      const refused = await handleDesign(bad, s.ctx);
      expect(refused.success).toBe(false);
      expect(refused.error?.code).toBe('INVALID_INPUT');
    }
  });
});
