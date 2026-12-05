/** The worker's base observation and the settlement executor's final observation of one approved decision check. */
import { z } from 'zod';

const gitObject = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);

/** Worker evidence binds the test bytes and runner to the pinned base commit. Only a normal process exit qualifies. */
export const BaseDecisionRunSchema = z.strictObject({
  decisionId: z.string().min(1).max(256), baseCommit: gitObject, testBlob: gitObject,
  argv: z.array(z.string().min(1).max(1024)).min(1).max(66),
  exitCode: z.number().int().min(0).max(255), output: z.string().max(4096),
});
export const BaseDecisionRunsSchema = z.array(BaseDecisionRunSchema).min(1).max(16);
export type BaseDecisionRun = z.infer<typeof BaseDecisionRunSchema>;

/** Custody of a successful final run with the worker's matching base observation. */
export const CheckedDecisionSchema = z.strictObject({
  decisionId: z.string().min(1), taskId: z.string().min(1), baseCommit: gitObject,
  testPath: z.string().min(1).max(512), testBlob: gitObject, repository: z.string().min(1),
  baseOutcome: z.enum(['passed', 'failed']), finalCommit: gitObject, finalObservation: z.string().regex(/^[0-9a-f]{64}$/),
});
export type CheckedDecision = z.infer<typeof CheckedDecisionSchema>;
