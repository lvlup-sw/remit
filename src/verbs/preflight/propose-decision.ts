/**
 * Mid-build contrastive escalation (`propose-decision`).
 * Records a structured implementation-time ambiguity contrast on a task slice without aborting sibling tasks.
 * Also builds an overlay resolution so `prepare` compiles an append-only Merkle slice overlay for affected tasks.
 */
import { computeCapsuleMerkle, contentDigest } from '../../contract/capsule/capsule-digest.js';
import { requestDigest as canonicalRequestDigest } from '../../contract/request-context.js';
import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import { runExclusivePerOperation } from '../../dispatch/core/operation-serializer.js';
import { stampFromAmbient } from '../../dispatch/core/outer-correlation.js';
import { OperationDigestMismatchError } from '../../events/atomic-appender.js';
import type { RunBundleStore } from '../../events/bundle/run-bundle-store.js';
import { DeviationProposedData } from '../../events/schemas.js';
import type { ToolResult } from '../../format.js';
import { rowStatusByTask } from '../../projections/guard-input/fold.js';
import { canonicalCheckJson, type DecisionCheck } from '../../workflow/design-record/decision-check.js';
import { DesignDecisionCheckSchema } from '../../workflow/design-record/schema.js';
import type { PrepareOverlayInput } from '../prepare/intent.js';
import { capsuleOfRecord, latestPreparedRecordOf, preparedRecordOf } from '../prepare/prepared-record.js';
import {
  ProposeDecisionInputSchema,
  ProposeDecisionOutputSchema,
  type ProposeDecisionInput,
  type ProposeDecisionOutput,
} from './schemas.js';

class TaskAlreadyCompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskAlreadyCompleteError';
  }
}

export {
  ProposeDecisionInputSchema,
  ProposeDecisionOutputSchema,
  type ProposeDecisionInput,
  type ProposeDecisionOutput,
};

/** Optional dependencies for deterministic testing. */
export interface ProposeDecisionDeps {
  readonly bundleStore?: RunBundleStore;
  readonly now?: () => string;
}

/** Build the `deviation.proposed` summary statement carrying the structured contrastive escalation. */
function escalationStatement(
  decisionId: string,
  question: string,
  contrast: ProposeDecisionInput['contrast'],
  rationale?: string,
): string {
  const base =
    `[escalation:${decisionId}] ${question} | ` +
    `input=${canonicalCheckJson(contrast.input)} | ` +
    `optionA=${contrast.optionA} | optionB=${contrast.optionB}` +
    (contrast.frame === undefined ? '' : ` | frame=${contrast.frame}`);
  return rationale === undefined ? base : `${base} | rationale=${rationale}`;
}

/**
 * Convert an escalated proposal and its human answer into a `PrepareOverlayInput`.
 * Use the result with `prepare` to compile an append-only Merkle slice overlay for affected tasks.
 */
export function escalationToOverlayResolution(
  proposal: Pick<ProposeDecisionOutput, 'capsuleVersion' | 'baseRootDigest' | 'taskId' | 'decisionId' | 'affectedTasks' | 'question' | 'tier' | 'contrast' | 'defaultOption'>,
  answer: string,
  check?: DecisionCheck,
): PrepareOverlayInput {
  return {
    capsuleVersion: String(proposal.capsuleVersion),
    baseRootDigest: proposal.baseRootDigest,
    changedTasks: [...proposal.affectedTasks],
    resolutions: [
      {
        decisionId: proposal.decisionId,
        taskId: proposal.taskId,
        appliesTo: [...proposal.affectedTasks],
        question: proposal.question,
        answer,
        default: proposal.defaultOption,
        tier: proposal.tier,
        contrast: proposal.contrast,
        ...(check === undefined ? {} : { check: DesignDecisionCheckSchema.parse(check) }),
      },
    ],
  };
}

/**
 * Record a mid-build contrastive escalation on a single task slice without aborting sibling tasks.
 */
export async function handleProposeDecision(
  raw: Record<string, unknown>,
  _stateDir: string,
  ctx: DispatchContext,
  deps: ProposeDecisionDeps = {},
): Promise<ToolResult> {
  const normalized =
    raw.featureId === undefined && typeof raw.streamId === 'string'
      ? { ...raw, featureId: raw.streamId }
      : raw;
  const parsed = ProposeDecisionInputSchema.safeParse(normalized);
  if (!parsed.success) {
    return { success: false, error: { code: 'INVALID_INPUT', message: parsed.error.message } };
  }
  const input = parsed.data;
  const streamId = input.featureId;
  const events = await ctx.eventStore.query(streamId);
  if (events.length === 0) {
    return {
      success: false,
      error: { code: 'WORKFLOW_NOT_FOUND', message: `No workflow is recorded for '${streamId}'.` },
    };
  }

  const prepared =
    input.capsuleVersion === undefined
      ? latestPreparedRecordOf(events)
      : preparedRecordOf(events, input.capsuleVersion);
  if (prepared === undefined) {
    return {
      success: false,
      error: {
        code: 'PREPARED_DETAIL_UNAVAILABLE',
        message:
          input.capsuleVersion === undefined
            ? `No prepared capsule exists for '${streamId}'.`
            : `Prepared capsule v${input.capsuleVersion} does not exist for '${streamId}'.`,
      },
    };
  }

  const bundles = deps.bundleStore ?? ctx.eventStore.bundleStore;
  const decoded = await capsuleOfRecord(prepared.record, bundles);
  if (decoded === undefined) {
    return {
      success: false,
      error: { code: 'CUSTODY_CORRUPT', message: `Prepared capsule v${prepared.record.capsuleVersion} is missing from custody.` },
    };
  }
  const { capsule } = decoded;
  const capsuleTaskIds = new Set(capsule.graph.tasks.map((task) => task.taskId));
  if (!capsuleTaskIds.has(input.taskId)) {
    return {
      success: false,
      error: { code: 'UNKNOWN_TASK', message: `Task '${input.taskId}' is not in capsule v${capsule.identity.capsuleVersion}.` },
    };
  }

  const affectedTasks = [...new Set([input.taskId, ...(input.affectedTasks ?? [])])].sort();
  const unknownAffected = affectedTasks.filter((id) => !capsuleTaskIds.has(id));
  if (unknownAffected.length > 0) {
    return {
      success: false,
      error: {
        code: 'UNKNOWN_TASK',
        message: `affectedTasks contains unknown task(s): ${unknownAffected.join(', ')}.`,
      },
    };
  }

  const statuses = rowStatusByTask(events);
  const completedAffected = affectedTasks.filter((id) => statuses.get(id) === 'complete');
  if (completedAffected.length > 0) {
    return {
      success: false,
      error: {
        code: 'TASK_ALREADY_COMPLETE',
        message: `Affected task(s) already complete (${completedAffected.join(', ')}); create a new task or revision instead of escalating.`,
      },
    };
  }

  const siblingTasksPreserved = capsule.graph.tasks
    .map((task) => task.taskId)
    .filter((id) => !affectedTasks.includes(id));
  const tier = input.tier ?? 'fork';
  const defaultOption = input.defaultOption ?? input.contrast.optionA;
  const baseMerkle = capsule.identity.merkle ?? computeCapsuleMerkle(capsule);

  const identitySeed = {
    streamId,
    capsuleVersion: capsule.identity.capsuleVersion,
    taskId: input.taskId,
    question: input.question,
    contrast: input.contrast,
    affectedTasks,
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
  };
  const seedDigest = contentDigest(identitySeed);
  const decisionId = input.decisionId ?? `D-esc-${seedDigest.slice(0, 8)}`;
  const deviationId = `esc:${seedDigest.slice(0, 24)}`;
  const operationId = `propose-decision:${seedDigest}`;
  const requestDigest = canonicalRequestDigest({ ...identitySeed, decisionId, tier, defaultOption });
  const batchId = `escalate:${input.taskId}:${deviationId}`;
  const timestamp = (deps.now ?? (() => new Date().toISOString()))();

  const statement = escalationStatement(decisionId, input.question, input.contrast, input.rationale);
  const eventData = DeviationProposedData.parse({
    operationId,
    workflowId: streamId,
    capsuleVersion: capsule.identity.capsuleVersion,
    batchId,
    deviationId,
    deviationKind: 'invalidated-assumption',
    statement,
    affectedTasks,
  });

  try {
    const receipt = await runExclusivePerOperation(operationId, async () =>
      ctx.eventStore
        .getAppender()
        .decideOnce<ProposeDecisionOutput>(operationId, requestDigest, (tx) => {
          const snapshot = tx.readStream(streamId);
          const tailStatuses = rowStatusByTask(
            snapshot.events.map((event) => ({ ...event, schemaVersion: '1.0' })),
          );
          const completedAtTail = affectedTasks.filter((id) => tailStatuses.get(id) === 'complete');
          if (completedAtTail.length > 0) {
            throw new TaskAlreadyCompleteError(
              `Affected task(s) already complete (${completedAtTail.join(', ')}); create a new task or revision instead of escalating.`,
            );
          }
          return {
            streamId,
            events: [
              stampFromAmbient({
                type: 'deviation.proposed',
                data: eventData,
                timestamp,
              }),
            ],
            expectedSequence: snapshot.version,
            result: {
              operationId,
              streamId,
              capsuleVersion: capsule.identity.capsuleVersion,
              baseRootDigest: baseMerkle.rootDigest,
              taskId: input.taskId,
              decisionId,
              deviationId,
              affectedTasks,
              siblingTasksPreserved,
              question: input.question,
              tier,
              contrast: input.contrast,
              defaultOption,
              tailSequence: snapshot.version + 1,
              status: 'pending-resolution',
            },
          };
        }),
    );
    return { success: true, data: receipt };
  } catch (error) {
    if (error instanceof TaskAlreadyCompleteError) {
      return {
        success: false,
        error: {
          code: 'TASK_ALREADY_COMPLETE',
          message: error.message,
        },
      };
    }
    if (error instanceof OperationDigestMismatchError) {
      return {
        success: false,
        error: {
          code: 'OPERATION_DIGEST_MISMATCH',
          message: `Escalation '${operationId}' was already recorded with different inputs.`,
        },
      };
    }
    throw error;
  }
}
