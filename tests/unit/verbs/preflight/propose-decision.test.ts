/**
 * Mid-build contrastive escalation (`propose-decision`) and Merkle slice overlay (`prepare`, P6c).
 * @oracle-sources: ../../../../src/verbs/preflight/propose-decision.ts, ../../../../.remit/invariants.md
 */
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { changedTasksBetweenMerkle } from '../../../../src/contract/capsule/capsule-digest.js';
import { decodePreparedBundle } from '../../../../src/contract/capsule/prepared-bundle.js';
import { RemitCapsuleV1Schema } from '../../../../src/contract/capsule/remit-capsule.js';
import { deriveLocalOperatorIdentity, snapshotCallerAuthorization } from '../../../../src/dispatch/caller-identity.js';
import type { DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import { mintDispatchContext, runWithDispatchContext } from '../../../../src/dispatch/dispatch-context.js';
import { EventStore } from '../../../../src/events/store.js';
import { rowStatusByTask } from '../../../../src/projections/guard-input/fold.js';
import { canonicalPath } from '../../../../src/utils/git-tree.js';
import { handlePrepare } from '../../../../src/verbs/prepare/handler.js';
import { AUTHORITATIVE_DECISION_OVERRIDE_HEADER } from '../../../../src/verbs/prepare/packet-synthesis.js';
import type { ScopeGit } from '../../../../src/verbs/prepare/prepare-scope.js';
import type { PreparedCapsuleReceipt } from '../../../../src/verbs/prepare/types.js';
import {
  escalationToOverlayResolution,
  handleProposeDecision,
  ProposeDecisionOutputSchema,
  type ProposeDecisionOutput,
} from '../../../../src/verbs/preflight/propose-decision.js';
import { createInMemoryResolver } from '../../../../src/workflow/capabilities/resolver.js';
import { rmrfAsync } from '../../../../tools/test-helpers/temp-dir.js';
import { approvedProfileDigest, task } from '../../../helpers/capsule/prepared-authority.js';

const STREAM = 'feat-propose-decision';
const BASE_COMMIT = 'd'.repeat(40);
const BRANCH = 'feat/propose-decision';
const FIT_CAPS = ['fs:read', 'fs:write', 'shell:exec', 'remit', 'subagent:spawn'];

let stateDir: string;
let checkout: string;
let store: EventStore;

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(tmpdir(), 'propose-decision-state-'));
  checkout = canonicalPath(await mkdtemp(path.join(tmpdir(), 'propose-decision-checkout-')));
  store = new EventStore(stateDir);
  await store.initialize();
  await writeFile(path.join(checkout, 'package.json'), JSON.stringify({
    name: 'propose-decision-fixture',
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

async function makeApprovedIntent(mode: 'bootstrap' | 'compile', designText: string) {
  const designRef = 'design.md';
  await writeFile(path.join(checkout, designRef), designText);
  const approval = {
    decision: 'approved' as const,
    designDigest: createHash('sha256').update(designText, 'utf8').digest('hex'),
    verificationProfileDigest: approvedProfileDigest(checkout),
  };
  return mode === 'bootstrap'
    ? { mode: 'bootstrap' as const, workflowType: 'feature' as const, baseRef: BRANCH, designRef, approval }
    : { mode: 'compile' as const, baseRef: BRANCH, designRef, approval };
}

describe('mid-build contrastive escalation and Merkle slice overlay (P6c)', () => {
  it('records a contrastive escalation on a task slice without aborting sibling tasks, then compiles a localized Merkle overlay', async () => {
    const tasks = [
      task('T-1', { implements: ['DR-1'], files: ['src/a.ts'], testFiles: ['tests/a.test.ts'] }),
      task('T-2', { implements: ['DR-2'], files: ['src/b.ts'], testFiles: ['tests/b.test.ts'] }),
    ];
    const designText = [
      '## Design & Rationale',
      '### DR-1: Parser',
      'Parse incoming record fields.',
      '### DR-2: Sibling Formatter',
      'Format output summary.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify({
        version: 1,
        requirements: ['DR-1', 'DR-2'],
        tasks,
        decisions: [
          {
            id: 'D-base',
            question: 'Trim surrounding whitespace?',
            default: 'Trim whitespace.',
            status: 'approved',
            appliesTo: ['DR-1'],
            round: 1,
          },
        ],
      }, null, 2),
      '```',
      '',
    ].join('\n');

    const bootstrapIntent = await makeApprovedIntent('bootstrap', designText);
    const prep1 = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare({ featureId: STREAM, repoRoot: checkout, intent: bootstrapIntent }, stateDir, dispatchCtx(), {
        catalogInvariants: () => [],
        now: () => '2026-12-06T12:00:00.000Z',
        scopeGit: scopeGit(),
      }),
    );
    expect(prep1.success, JSON.stringify(prep1.error)).toBe(true);
    const v1Capsule = RemitCapsuleV1Schema.parse((prep1.data as PreparedCapsuleReceipt).capsule);

    const proposeRes = await handleProposeDecision(
      {
        featureId: STREAM,
        taskId: 'T-1',
        decisionId: 'D-null-field',
        question: 'Should explicit null overwrite an existing key or be ignored?',
        contrast: {
          input: { existing: 'x', patch: { existing: null } },
          optionA: 'Delete/clear the key when patch sets null',
          optionB: 'Ignore null patch entries and keep existing value',
          frame: 'JSON merge-patch null handling',
        },
        rationale: 'Mid-build ambiguity discovered while implementing merge semantics.',
      },
      stateDir,
      dispatchCtx(),
      { now: () => '2026-12-06T12:01:00.000Z' },
    );
    expect(proposeRes.success, JSON.stringify(proposeRes.error)).toBe(true);
    const proposal = ProposeDecisionOutputSchema.parse(proposeRes.data) as ProposeDecisionOutput;
    expect(proposal.affectedTasks).toEqual(['T-1']);
    expect(proposal.siblingTasksPreserved).toEqual(['T-2']);
    expect(proposal.status).toBe('pending-resolution');

    const events = await store.query(STREAM);
    expect(events.some((e) => e.type === 'task.failed' || e.type === 'workflow.fix-cycle')).toBe(false);
    expect(events.some((e) => e.type === 'task.assigned' && e.data?.taskId === 'T-2')).toBe(true);
    expect(events.some((e) => e.type === 'deviation.proposed' && e.data?.deviationId === proposal.deviationId)).toBe(true);
    expect(rowStatusByTask(events).get('T-2')).toBeUndefined();

    const replayRes = await handleProposeDecision(
      {
        featureId: STREAM,
        taskId: 'T-1',
        decisionId: 'D-null-field',
        question: 'Should explicit null overwrite an existing key or be ignored?',
        contrast: proposal.contrast,
        rationale: 'Mid-build ambiguity discovered while implementing merge semantics.',
      },
      stateDir,
      dispatchCtx(),
    );
    expect(replayRes.success).toBe(true);
    expect(replayRes.data).toEqual(proposal);
    expect((await store.query(STREAM)).length).toBe(events.length);

    const overlayOf = escalationToOverlayResolution(
      proposal,
      'Delete/clear the key when patch sets null.',
      {
        kind: 'testgen',
        domain: {
          input: { kind: 'nullable', value: { kind: 'string', alphabet: 'xy', minLength: 1, maxLength: 3 } },
          expected: { kind: 'boolean' },
        },
        cases: [
          { input: null, expected: true },
          { input: 'x', expected: false },
        ],
      },
    );
    const compileIntent = await makeApprovedIntent('compile', designText);
    const prep2 = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare(
        {
          featureId: STREAM,
          repoRoot: checkout,
          intent: { ...compileIntent, overlayOf },
        },
        stateDir,
        dispatchCtx(),
        {
          catalogInvariants: () => [],
          now: () => '2026-12-06T12:02:00.000Z',
          scopeGit: scopeGit(),
        },
      ),
    );
    expect(prep2.success, JSON.stringify(prep2.error)).toBe(true);
    const receipt2 = prep2.data as PreparedCapsuleReceipt;
    const v2Capsule = RemitCapsuleV1Schema.parse(receipt2.capsule);

    expect(v2Capsule.identity.capsuleVersion).toBe(2);
    expect(v2Capsule.identity.merkle?.overlayOf).toEqual({
      capsuleVersion: '1',
      baseRootDigest: v1Capsule.identity.merkle!.rootDigest,
      changedTasks: ['T-1'],
    });
    expect(v2Capsule.identity.merkle?.authorityDigest).toBe(v1Capsule.identity.merkle?.authorityDigest);
    expect(v2Capsule.identity.merkle?.taskSliceDigests['T-2']).toBe(v1Capsule.identity.merkle?.taskSliceDigests['T-2']);
    expect(v2Capsule.identity.merkle?.taskSliceDigests['T-1']).not.toBe(v1Capsule.identity.merkle?.taskSliceDigests['T-1']);
    expect(changedTasksBetweenMerkle(v1Capsule.identity.merkle!, v2Capsule.identity.merkle!)).toEqual(['T-1']);

    const t1Context = v2Capsule.graph.tasks.find((t) => t.taskId === 'T-1')?.taskContext;
    expect(t1Context?.boundKnowledge?.rationale[0]?.statement).toContain(AUTHORITATIVE_DECISION_OVERRIDE_HEADER);
    expect(t1Context?.boundKnowledge?.rationale[0]?.statement).toContain('Delete/clear the key when patch sets null.');
    expect(t1Context?.boundKnowledge?.checks?.some((c) => c.decisionId === 'D-null-field')).toBe(true);

    const ref = receipt2.bundleRefs?.[0];
    const decoded = decodePreparedBundle(await store.bundleStore.resolve(ref!.digest as { algorithm: 'sha256'; value: string }));
    expect(decoded.capsule.identity.merkle).toEqual(v2Capsule.identity.merkle);
  });

  it('refuses escalation on unknown or already-completed tasks', async () => {
    const tasks = [task('T-1', { implements: ['DR-1'], testFiles: ['tests/a.test.ts'] })];
    const designText = [
      '## Design & Rationale',
      '### DR-1: Parser',
      'Parse incoming record.',
      '## Tasks',
      '```remit-plan-v1',
      JSON.stringify({ version: 1, requirements: ['DR-1'], tasks }, null, 2),
      '```',
      '',
    ].join('\n');
    const intent = await makeApprovedIntent('bootstrap', designText);
    const prep = await runWithDispatchContext(operatorAuth(), () =>
      handlePrepare({ featureId: STREAM, repoRoot: checkout, intent }, stateDir, dispatchCtx(), {
        catalogInvariants: () => [],
        scopeGit: scopeGit(),
      }),
    );
    expect(prep.success).toBe(true);

    const unknownTask = await handleProposeDecision(
      {
        featureId: STREAM,
        taskId: 'T-missing',
        question: 'Missing?',
        contrast: { input: 1, optionA: 'A', optionB: 'B' },
      },
      stateDir,
      dispatchCtx(),
    );
    expect(unknownTask.success).toBe(false);
    expect(unknownTask.error?.code).toBe('UNKNOWN_TASK');

    await store.append(STREAM, { type: 'task.completed', data: { taskId: 'T-1' } });
    const completedTask = await handleProposeDecision(
      {
        featureId: STREAM,
        taskId: 'T-1',
        question: 'Late?',
        contrast: { input: 1, optionA: 'A', optionB: 'B' },
      },
      stateDir,
      dispatchCtx(),
    );
    expect(completedTask.success).toBe(false);
    expect(completedTask.error?.code).toBe('TASK_ALREADY_COMPLETE');
  });
});
