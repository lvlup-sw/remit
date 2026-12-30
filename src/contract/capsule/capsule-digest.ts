/**
 * Content addresses for compiled artifacts. A capsule and its source definition are named by the
 * sha256 of their canonical JSON, as bare lowercase hex. This is the kernel digest spelling, so
 * `definitionVersion` and the other kernel digest fields accept the value as it is.
 *
 * The JSON is canonical so that two encodings that differ only in key order get one digest. A plain
 * `JSON.stringify` digest can name one capsule twice, and then settlement refuses its own compiled
 * capsule.
 */

import { createHash } from 'node:crypto';

import { canonicalJson } from '../request-context.js';
import type { CapsuleMerkle, CapsuleMerkleOverlay, RemitCapsuleV1 } from './remit-capsule.js';

/** The bare 64-hex sha256 of a document's canonical JSON. */
export function contentDigest(document: unknown): string {
  return createHash('sha256').update(canonicalJson(document), 'utf8').digest('hex');
}

/** The content address of one compiled capsule. */
export function capsuleDigest(capsule: RemitCapsuleV1): string {
  return contentDigest(capsule);
}

/** Code-unit string comparator for deterministic digest ordering. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compute the deterministic authority digest over capsule-wide intent, authority, knowledge, and graph predicate terms. */
export function computeAuthorityDigest(capsule: RemitCapsuleV1): string {
  return contentDigest({
    definitionVersion: capsule.identity.definitionVersion,
    designVersion: capsule.identity.designVersion,
    intent: capsule.intent,
    authority: capsule.authority,
    knowledge: capsule.knowledge,
    evidenceKinds: capsule.contracts.evidenceKinds,
    deviationEnvelope: capsule.contracts.deviationEnvelope,
    completionPredicate: capsule.graph.completionPredicate,
  });
}

/** Compute the deterministic digest of one task's isolated slice (task context, contracts, verification terms, and incident edges). */
export function computeTaskSliceDigest(capsule: RemitCapsuleV1, taskId: string): string {
  const task = capsule.graph.tasks.find((entry) => entry.taskId === taskId);
  const dependencies = capsule.graph.dependencies
    .filter((edge) => edge.from === taskId || edge.to === taskId)
    .sort((a, b) => compareCodeUnits(a.from, b.from) || compareCodeUnits(a.to, b.to));
  const joins = capsule.graph.joins
    .filter((join) => join.forTaskId === taskId || join.waitsFor.includes(taskId))
    .sort((a, b) => compareCodeUnits(a.joinId, b.joinId));
  const taskForDigest =
    task === undefined
      ? null
      : task.taskContext === undefined
        ? task
        : {
            ...task,
            taskContext: (({ source: _source, ...rest }) => rest)(task.taskContext),
          };
  return contentDigest({
    taskId,
    task: taskForDigest,
    taskInput: capsule.contracts.taskInputs[taskId] ?? null,
    taskResult: capsule.contracts.taskResults[taskId] ?? null,
    taskVerification: capsule.settlementContract.taskVerification?.[taskId] ?? null,
    dependencies,
    joins,
  });
}

/** Fold an authority digest and sorted per-task slice digests into a binary Merkle root digest. */
export function computeCapsuleMerkleRoot(
  authorityDigest: string,
  taskSliceDigests: Readonly<Record<string, string>>,
): string {
  const sortedTaskIds = Object.keys(taskSliceDigests).sort(compareCodeUnits);
  let level: string[] = [
    contentDigest({ kind: 'authority', digest: authorityDigest }),
    ...sortedTaskIds.map((taskId) =>
      contentDigest({ kind: 'task-slice', taskId, digest: taskSliceDigests[taskId] }),
    ),
  ];
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(contentDigest({ kind: 'merkle-node', left, right }));
    }
    level = next;
  }
  return level[0] ?? contentDigest({ kind: 'empty-merkle-root' });
}

/** Compute deterministic Merkle unit-digest addressing for every task slice in a capsule. */
export function computeCapsuleMerkle(
  capsule: RemitCapsuleV1,
  overlayOf?: CapsuleMerkleOverlay,
): CapsuleMerkle {
  const authorityDigest = computeAuthorityDigest(capsule);
  const sortedTaskIds = capsule.graph.tasks.map((task) => task.taskId).sort(compareCodeUnits);
  const taskSliceDigests: Record<string, string> = {};
  for (const taskId of sortedTaskIds) {
    taskSliceDigests[taskId] = computeTaskSliceDigest(capsule, taskId);
  }
  const rootDigest = computeCapsuleMerkleRoot(authorityDigest, taskSliceDigests);
  return {
    rootDigest,
    authorityDigest,
    taskSliceDigests,
    ...(overlayOf === undefined ? {} : { overlayOf }),
  };
}

/** Return sorted task ids whose slice digest was added, removed, or modified relative to a base Merkle summary. */
export function changedTasksBetweenMerkle(base: CapsuleMerkle, next: CapsuleMerkle): string[] {
  const allIds = new Set([...Object.keys(base.taskSliceDigests), ...Object.keys(next.taskSliceDigests)]);
  return [...allIds]
    .filter((taskId) => base.taskSliceDigests[taskId] !== next.taskSliceDigests[taskId])
    .sort(compareCodeUnits);
}

/** Source bytes remain in custody. Only evaluation terms enter a policy approval. */
export function policyApproval(policy: import('./invariant-policy.js').CapsuleInvariantPolicy): string {
  const terms = (rules: typeof policy.rules) => rules.map(({ source, paths, ...rule }) => ({
    ...rule, source: source.kind, paths: [...paths].sort(),
  }));
  return contentDigest({ ...policy, rules: terms(policy.rules),
    ...(policy.unplannedRules === undefined ? {} : { unplannedRules: terms(policy.unplannedRules) }) });
}
