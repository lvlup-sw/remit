/**
 * Decision-compiled packet synthesis (P5) and Merkle slice overlay compilation in `prepare` (P6c).
 * @oracle-sources: ../../../../src/verbs/prepare/handler.ts, ../../../../.remit/invariants.md
 */
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  changedTasksBetweenMerkle,
  computeCapsuleMerkle,
  contentDigest,
} from '../../../../src/contract/capsule/capsule-digest.js';
import { decodePreparedBundle } from '../../../../src/contract/capsule/prepared-bundle.js';
import { RemitCapsuleV1Schema } from '../../../../src/contract/capsule/remit-capsule.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../../../src/dispatch/dispatch-context.js';
import { EventStore } from '../../../../src/events/store.js';
import { canonicalPath } from '../../../../src/utils/git-tree.js';
import { bindTaskKnowledge } from '../../../../src/verbs/prepare/bind-knowledge.js';
import { handlePrepare } from '../../../../src/verbs/prepare/handler.js';
import {
  AUTHORITATIVE_DECISION_OVERRIDE_HEADER,
  synthesizeTaskCompiledSpec,
} from '../../../../src/verbs/prepare/packet-synthesis.js';
import { partitionTypedGraph } from '../../../../src/verbs/prepare/partition-tasks.js';
import type { ScopeGit } from '../../../../src/verbs/prepare/prepare-scope.js';
import type { PreparedCapsuleReceipt } from '../../../../src/verbs/prepare/types.js';
import { createInMemoryResolver } from '../../../../src/workflow/capabilities/resolver.js';
import { readDesignRecord } from '../../../../src/workflow/design-record/read.js';
import { designUnitReference } from '../../../../src/workflow/design-record/schema.js';
import { rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../../../helpers/capsule/prepared-authority.js';

const STREAM = 'feat-sota-p5';
const BASE_COMMIT = 'a'.repeat(40);
const BRANCH = 'feat/sota-p5';
const FIT_CAPS = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'subagent:spawn'];

let stateDir: string;
let checkout: string;
let store: EventStore;

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(tmpdir(), 'sota-p5-state-'));
  checkout = canonicalPath(await mkdtemp(path.join(tmpdir(), 'sota-p5-checkout-')));
  store = new EventStore(stateDir);
  await store.initialize();
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({
    name: 'sota-p5-fixture',
    scripts: { test: 'vitest run', typecheck: 'tsc --noEmit', lint: 'eslint .' },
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

async function makeApprovedIntent(
  mode: 'bootstrap' | 'compile',
  designText: string,
  baseRef = BRANCH,
) {
  const designRef = 'design.md';
  await writeFile(path.join(checkout, designRef), designText);
  const approval = {
    decision: 'approved' as const,
    designDigest: createHash('sha256').update(designText, 'utf8').digest('hex'),
    verificationProfileDigest: approvedProfileDigest(checkout),
  };
  return mode === 'bootstrap'
    ? { mode: 'bootstrap' as const, workflowType: 'feature' as const, baseRef, designRef, approval }
    : { mode: 'compile' as const, baseRef, designRef, approval };
}

describe('decision-compiled packet synthesis (P5)', () => {
  it('inlines authoritative decision overrides and (input -> expected | frame) contrast tables beneath conflicting prose', async () => {
    const reqProse = 'Render badge count. Old prose suggested showing 999+ at overflow.';
    const plan = {
      version: 1,
      requirements: [
        {
          id: 'DR-1',
          check: {
            kind: 'testgen',
            domain: {
              input: { kind: 'integer', min: '0', max: '1000' },
              expected: { kind: 'string', alphabet: '0123456789+', minLength: 1, maxLength: 4 },
            },
            cases: [
              { input: '0', expected: '0' },
              { input: '1', expected: '1' },
              { input: '999', expected: '99+' },
              { input: '1000', expected: '99+' },
            ],
          },
        },
        {
          id: 'DR-2',
          check: { kind: 'test', path: 'tests/unit/sibling.test.ts' },
        },
      ],
      tasks: [
        task('T-1', { implements: ['DR-1'], testFiles: ['tests/unit/badge.test.ts'] }),
        task('T-2', { implements: ['DR-2'], files: ['src/sibling.ts'], testFiles: ['tests/unit/sibling.test.ts'] }),
      ],
      decisions: [
        {
          id: 'D-badge-cap',
          question: 'What is the badge overflow threshold?',
          default: 'Cap at 999+ above 999.',
          status: 'answered',
          answer: 'Cap at 99+ for any count >= 100.',
          tier: 'fork',
          contrast: {
            input: 100,
            optionA: 'Show "99+" when count >= 100',
            optionB: 'Show "100" up to 999',
            frame: 'Badge overflow display threshold',
          },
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
          },
        },
        {
          id: 'D-format-helper',
          question: 'Which helper name to export internally?',
          default: 'formatBadgeCount',
          status: 'delegated',
          tier: 'delegated',
          appliesTo: ['T-1'],
          round: 2,
        },
      ],
    };
    const markdown = [
      '## Design & Rationale',
      '### DR-1: Badge Overflow',
      reqProse,
      '### DR-2: Sibling Formatter',
      'Keep sibling logic independent.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify(plan, null, 2),
      '```',
      '',
    ].join('\n');

    const read = readDesignRecord(Buffer.from(markdown, 'utf8'), 'design.md');
    expect(read.kind).toBe('typed');
    if (read.kind !== 'typed') return;

    const partition = partitionTypedGraph(read.snapshot, 'delegate');
    expect(partition.ok).toBe(true);
    if (!partition.ok) return;

    const bound = await bindTaskKnowledge(
      checkout,
      read.snapshot,
      partition.batch,
      [],
      undefined,
      (id) => designUnitReference(STREAM, id, 1),
    );
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    const t1 = bound.batch.tasks.find((entry) => entry.taskId === 'T-1')?.taskContext?.boundKnowledge;
    const t2 = bound.batch.tasks.find((entry) => entry.taskId === 'T-2')?.taskContext?.boundKnowledge;
    expect(t1).toBeDefined();
    expect(t2).toBeDefined();

    const r1 = t1!.rationale[0]!;
    expect(r1.id).toBe('DR-1');
    expect(r1.statement).toContain(reqProse);
    expect(r1.statement).toContain(AUTHORITATIVE_DECISION_OVERRIDE_HEADER);
    expect(r1.statement).toContain('Cap at 99+ for any count >= 100.');
    expect(r1.statement).toContain('Supersedes prior default: Cap at 999+ above 999.');
    expect(r1.statement).toContain('(100 -> Cap at 99+ for any count >= 100.');
    expect(r1.statement).toContain('| Badge overflow display threshold)');
    expect(r1.statement).toContain('("99" -> "99" | Badge overflow display threshold)');
    expect(r1.statement).toContain('("100" -> "99+" | Badge overflow display threshold)');
    expect(r1.statement).not.toContain('D-format-helper');
    expect(t1!.delegatedChoices).toContainEqual(expect.objectContaining({ id: 'D-format-helper' }));

    expect(t2!.rationale[0]!.statement).toBe('DR-2: Sibling Formatter\nKeep sibling logic independent.');

    expect(t1!.checks).toHaveLength(1);
    expect(t1!.checks![0]!.decisionId).toBe('D-badge-cap');
    expect(t1!.requirementChecks).toEqual([
      {
        kind: 'testgen',
        requirementId: 'DR-1',
        request: expect.objectContaining({ propertyRef: `${STREAM}#DR-1@1` }),
      },
    ]);
    expect(t2!.requirementChecks).toEqual([
      { kind: 'test', requirementId: 'DR-2', path: 'tests/unit/sibling.test.ts' },
    ]);
    expect(t1!.unitChecks).toEqual([
      {
        kind: 'testgen',
        unitKind: 'decision',
        unitId: 'D-badge-cap',
        request: expect.objectContaining({ propertyRef: `${STREAM}#D-badge-cap@1` }),
      },
      {
        kind: 'testgen',
        unitKind: 'requirement',
        unitId: 'DR-1',
        request: expect.objectContaining({ propertyRef: `${STREAM}#DR-1@1` }),
      },
    ]);

    const synth = synthesizeTaskCompiledSpec({
      taskId: 'T-1',
      implements: ['DR-1'],
      definitions: new Map(read.snapshot.definitions.map((d) => [d.id, d])),
      designText: markdown,
      decisions: read.snapshot.decisions ?? [],
    });
    expect(synth.compiledSpec).toBe(r1.statement);
  });

  it('attaches Merkle digests when SOTA fields are present and supports localized overlayOf compilation in prepare', async () => {
    const designText = [
      '## Design & Rationale',
      '### DR-1: Primary task',
      'Implement primary calculation.',
      '### DR-2: Sibling task',
      'Implement independent helper.',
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
          'DR-2',
        ],
        tasks: [
          task('T-1', { implements: ['DR-1'], testFiles: ['tests/t1.test.ts'] }),
          task('T-2', { implements: ['DR-2'], files: ['src/sibling.ts'], testFiles: ['tests/t2.test.ts'] }),
        ],
        decisions: [
          {
            id: 'D-init',
            question: 'Strict boolean input?',
            default: 'Reject non-booleans.',
            status: 'approved',
            appliesTo: ['DR-1'],
            round: 1,
          },
        ],
      }, null, 2),
      '```',
      '',
    ].join('\n');

    const intent = await makeApprovedIntent('bootstrap', designText);

    const firstResult = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare({ featureId: STREAM, repoRoot: checkout, intent }, stateDir, dispatchCtx(), {
        catalogInvariants: () => [],
        now: () => '2026-12-06T12:00:00.000Z',
        scopeGit: scopeGit(),
      }),
    );
    expect(firstResult.success, JSON.stringify(firstResult.error)).toBe(true);
    const firstReceipt = firstResult.data as PreparedCapsuleReceipt;
    const baseCapsule = RemitCapsuleV1Schema.parse(firstReceipt.capsule);

    expect(baseCapsule.identity.merkle).toBeDefined();
    expect(baseCapsule.identity.merkle).toEqual(computeCapsuleMerkle(baseCapsule));

    const compileIntent = await makeApprovedIntent('compile', designText);
    const overlayResult = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare(
        {
          featureId: STREAM,
          repoRoot: checkout,
          intent: {
            ...compileIntent,
            overlayOf: {
              capsuleVersion: String(baseCapsule.identity.capsuleVersion),
              baseRootDigest: baseCapsule.identity.merkle!.rootDigest,
              changedTasks: ['T-1'],
              resolutions: [
                {
                  decisionId: 'D-esc-1',
                  taskId: 'T-1',
                  question: 'Treat empty string as null or reject?',
                  answer: 'Reject empty string with validation error.',
                  tier: 'fork',
                  contrast: {
                    input: '',
                    optionA: 'Reject empty string',
                    optionB: 'Coerce to null',
                    frame: 'Empty input handling',
                  },
                },
              ],
            },
          },
        },
        stateDir,
        dispatchCtx(),
        {
          catalogInvariants: () => [],
          now: () => '2026-12-06T12:05:00.000Z',
          scopeGit: scopeGit(),
        },
      ),
    );
    expect(overlayResult.success, JSON.stringify(overlayResult.error)).toBe(true);
    const overlayReceipt = overlayResult.data as PreparedCapsuleReceipt;
    const overlayCapsule = RemitCapsuleV1Schema.parse(overlayReceipt.capsule);

    expect(overlayCapsule.identity.capsuleVersion).toBe(2);
    expect(overlayCapsule.identity.merkle?.overlayOf).toEqual({
      capsuleVersion: '1',
      baseRootDigest: baseCapsule.identity.merkle!.rootDigest,
      changedTasks: ['T-1'],
    });
    expect(overlayCapsule.identity.merkle?.authorityDigest).toBe(baseCapsule.identity.merkle?.authorityDigest);
    expect(overlayCapsule.identity.merkle?.taskSliceDigests['T-2']).toBe(baseCapsule.identity.merkle?.taskSliceDigests['T-2']);
    expect(overlayCapsule.identity.merkle?.taskSliceDigests['T-1']).not.toBe(baseCapsule.identity.merkle?.taskSliceDigests['T-1']);
    expect(changedTasksBetweenMerkle(baseCapsule.identity.merkle!, overlayCapsule.identity.merkle!)).toEqual(['T-1']);

    const ref = overlayReceipt.bundleRefs?.[0];
    expect(ref).toBeDefined();
    const storedBytes = await store.bundleStore.resolve(ref!.digest as { algorithm: 'sha256'; value: string });
    const decoded = decodePreparedBundle(storedBytes);
    expect(decoded.capsule.identity.merkle).toEqual(overlayCapsule.identity.merkle);

    const badChangedTasks = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare(
        {
          featureId: STREAM,
          repoRoot: checkout,
          intent: {
            ...compileIntent,
            overlayOf: {
              capsuleVersion: '1',
              baseRootDigest: baseCapsule.identity.merkle!.rootDigest,
              changedTasks: ['T-2'],
              resolutions: [
                {
                  decisionId: 'D-esc-2',
                  taskId: 'T-1',
                  question: 'Another question?',
                  answer: 'Another answer.',
                },
              ],
            },
          },
        },
        stateDir,
        dispatchCtx(),
        { catalogInvariants: () => [], scopeGit: scopeGit() },
      ),
    );
    expect(badChangedTasks.success).toBe(false);
    expect(badChangedTasks.error?.code).toBe('CAPSULE_DIFF_REFUSED');

    const badRoot = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare(
        {
          featureId: STREAM,
          repoRoot: checkout,
          intent: {
            ...compileIntent,
            overlayOf: {
              capsuleVersion: '1',
              baseRootDigest: '0'.repeat(64),
              changedTasks: ['T-1'],
            },
          },
        },
        stateDir,
        dispatchCtx(),
        { catalogInvariants: () => [], scopeGit: scopeGit() },
      ),
    );
    expect(badRoot.success).toBe(false);
    expect(badRoot.error?.code).toBe('PREPARED_AUTHORITY_INVALID');
  });

  it('omits Merkle digests when no SOTA fields (decisions, requirementChecks, overlayOf) exist, preserving legacy digest', async () => {
    const legacyText = [
      '## Design & Rationale',
      '### DR-1: Legacy requirement',
      'Keep legacy digest exact.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify({
        version: 1,
        requirements: ['DR-1'],
        tasks: [task('T-legacy', { testFiles: ['tests/legacy.test.ts'] })],
      }, null, 2),
      '```',
      '',
    ].join('\n');

    const intent = await makeApprovedIntent('bootstrap', legacyText);
    const result = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare({ featureId: 'feat-legacy-check', repoRoot: checkout, intent }, stateDir, dispatchCtx(), {
        catalogInvariants: () => [],
        now: () => '2026-12-06T12:00:00.000Z',
        scopeGit: scopeGit(),
      }),
    );
    expect(result.success, JSON.stringify(result.error)).toBe(true);
    const receipt = result.data as PreparedCapsuleReceipt;
    expect(receipt.capsule.identity.merkle).toBeUndefined();
    expect(contentDigest(receipt.capsule)).toBe(receipt.capsuleDigest);
  });
});
