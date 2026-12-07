/** The worker's base observation and the settlement executor's final observation of one approved decision check. */
import { z } from 'zod';

const gitObject = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);

/** Classification of a base-commit failure so settlement distinguishes genuine assertion kills from missing targets or runner errors. */
export const BaseFailureKindSchema = z.enum(['assertion-failed', 'missing-target', 'runner-error']);
export type BaseFailureKind = z.infer<typeof BaseFailureKindSchema>;

/** Dual-polarity counterfactual perturbation summary proving a check kills injected faults. */
export const PerturbationSummarySchema = z.strictObject({
  totalCases: z.number().int().min(0),
  killedCases: z.number().int().min(0),
  passed: z.boolean(),
});
export type PerturbationSummary = z.infer<typeof PerturbationSummarySchema>;

/** Worker evidence binds the test bytes and runner to the pinned base commit. Only a normal process exit qualifies. */
export const BaseDecisionRunSchema = z.strictObject({
  decisionId: z.string().min(1).max(256), baseCommit: gitObject, testBlob: gitObject,
  argv: z.array(z.string().min(1).max(1024)).min(1).max(66),
  exitCode: z.number().int().min(0).max(255), output: z.string().max(4096),
  baseFailureKind: BaseFailureKindSchema.optional(),
  perturbation: PerturbationSummarySchema.optional(),
});
export const BaseDecisionRunsSchema = z.array(BaseDecisionRunSchema).min(1).max(16);
export type BaseDecisionRun = z.infer<typeof BaseDecisionRunSchema>;
export type DecisionRun = BaseDecisionRun;

/** Custody of a successful final run with the worker's matching base observation. */
export const CheckedDecisionSchema = z.strictObject({
  decisionId: z.string().min(1), taskId: z.string().min(1), baseCommit: gitObject,
  testPath: z.string().min(1).max(512), testBlob: gitObject, repository: z.string().min(1),
  baseOutcome: z.enum(['passed', 'failed']).optional(), finalCommit: gitObject, finalObservation: z.string().regex(/^[0-9a-f]{64}$/),
  baseFailureKind: BaseFailureKindSchema.optional(),
  perturbation: PerturbationSummarySchema.optional(),
});
export type CheckedDecision = z.infer<typeof CheckedDecisionSchema>;
