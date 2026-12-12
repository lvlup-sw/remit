/** The closed request for an approved design record. */
import { z } from 'zod';
import { CapsuleBaseRefSchema } from '../../contract/capsule/remit-capsule.js';
import { SharedStableIdSchema } from '../../contract/capsule/stable-id.js';
import {
  DecisionContrastSchema,
  DecisionTierSchema,
  DesignDecisionCheckSchema,
} from '../../workflow/design-record/schema.js';
import { DurableWorkflowTypeSchema } from '../../workflow/schemas.js';

const NonemptyText = z.string().refine((value) => value.trim().length > 0);

/** Resolved mid-build escalation applied to a targeted task slice in an overlay compile. */
export const OverlayDecisionResolutionSchema = z
  .object({
    decisionId: SharedStableIdSchema,
    taskId: SharedStableIdSchema.optional(),
    appliesTo: z.array(SharedStableIdSchema).min(1).optional(),
    question: NonemptyText,
    answer: NonemptyText,
    default: NonemptyText.optional(),
    tier: DecisionTierSchema.optional(),
    contrast: DecisionContrastSchema.optional(),
    check: DesignDecisionCheckSchema.optional(),
  })
  .strict()
  .refine(
    (entry) => entry.taskId !== undefined || (entry.appliesTo !== undefined && entry.appliesTo.length > 0),
    'An overlay decision resolution requires taskId or appliesTo',
  );

/** Overlay compile specification linking an append-only slice overlay back to a base capsule root. */
export const PrepareOverlaySchema = z
  .object({
    capsuleVersion: z.union([z.number().int().min(1), z.string().min(1).max(64)]).optional(),
    baseRootDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    changedTasks: z.array(SharedStableIdSchema).optional(),
    resolutions: z.array(OverlayDecisionResolutionSchema).max(16).optional(),
  })
  .strict();

export type PrepareOverlayInput = z.infer<typeof PrepareOverlaySchema>;

const intentFields = {
  designRef: NonemptyText.describe('Relative path to the unified design record'),
  approval: z.object({
    decision: z.literal('approved'),
    invariantPolicyDigest: z.string().regex(/^[0-9a-f]{64}$/).optional()
      .describe('Operator-approved digest of applicable repository or task policy and its verification terms.'),
    scopeDigest: z.string().regex(/^[0-9a-f]{64}$/).optional().describe('Approve a scope-only revision against the previous designDigest.'),
    designDigest: z.string().regex(/^[0-9a-f]{64}$/).describe('SHA-256 of the entire design file'),
    verificationProfileDigest: z.string().regex(/^[0-9a-f]{64}$/).optional()
      .describe('Operator-approved SHA-256 of the resolved verification profile. Required for a new typed capsule.'),
  }).strict(),
  designDepth: z.enum(['thin', 'standard', 'deep']).optional().describe('Defaults to standard'),
  refactor: z.object({
    track: z.literal('overhaul'),
    scopeAssessment: NonemptyText,
  }).strict().optional(),
};

/**
 * A base name of 7 to 64 hexadecimal characters. It names a commit, not a branch.
 * The integration ref of a workflow is the branch of its base, so bootstrap refuses such a name.
 */
const COMMIT_LIKE_BASE = /^[0-9a-f]{7,64}$/i;

export const PrepareIntentSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('bootstrap'),
    workflowType: DurableWorkflowTypeSchema,
    baseRef: CapsuleBaseRefSchema,
    ...intentFields,
  }).strict(),
  z.object({
    mode: z.literal('compile'),
    workflowType: DurableWorkflowTypeSchema.optional(),
    baseRef: CapsuleBaseRefSchema.optional(),
    rebindBase: z.boolean().optional().describe(
      'Record a moved base on this workflow. The approved plan digest stays when the plan bytes did not change.',
    ),
    overlayOf: PrepareOverlaySchema.optional(),
    ...intentFields,
  }).strict(),
  z.object({
    mode: z.literal('rebase').describe(
      'Record the moved base of this workflow with the approvals of its last capsule. The design file must hold the approved bytes.',
    ),
  }).strict(),
]).superRefine((intent, ctx) => {
  if (intent.mode === 'rebase') return;
  if (intent.mode === 'bootstrap' && COMMIT_LIKE_BASE.test(intent.baseRef)) {
    ctx.addIssue({
      code: 'custom', path: ['baseRef'],
      message: `baseRef '${intent.baseRef}' looks like a commit ID, not a branch. Settle checks the integration branch ` +
        `refs/heads/${intent.baseRef}, so pass the name of the branch that the tasks fork from.`,
    });
  }
  if (intent.refactor !== undefined && intent.workflowType !== undefined && intent.workflowType !== 'refactor') {
    ctx.addIssue({ code: 'custom', path: ['refactor'], message: 'Refactor terms require the refactor workflow type.' });
  }
});

export type CompileIntent = Extract<z.infer<typeof PrepareIntentSchema>, { mode: 'compile' }>;

export type BootstrapIntent = Extract<z.infer<typeof PrepareIntentSchema>, { mode: 'bootstrap' }>;
