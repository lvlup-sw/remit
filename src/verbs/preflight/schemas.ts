/**
 * Pure Zod input and output schemas for the preflight and escalation verbs
 * (`validate-plan`, `verify-claim`, `propose-decision`).
 * Kept separate from handlers so `src/registry/` stays free of store and runtime imports.
 */
import { z } from 'zod';

import { SharedStableIdSchema } from '../../contract/capsule/stable-id.js';
import { BaseDecisionRunsSchema } from '../../contract/verification/decision-run.js';
import { DecisionContrastSchema, DecisionTierSchema } from '../../workflow/design-record/schema.js';

/** Input schema for `validate-plan`. Supports either `repoRoot` + `designRef` or inline `text`. */
export const ValidatePlanInputSchema = z
  .object({
    repoRoot: z.string().min(1).optional(),
    designRef: z.string().min(1).max(512).optional(),
    designPath: z.string().min(1).max(512).optional(),
    text: z.string().min(1).optional(),
    featureId: z.string().min(1).max(128).optional(),
    designVersion: z.number().int().min(1).optional(),
    requireBoundaryCoverage: z.boolean().optional(),
  })
  .strict()
  .refine(
    (input) => input.text !== undefined || (input.repoRoot !== undefined && (input.designRef !== undefined || input.designPath !== undefined)),
    'Provide either inline text or both repoRoot and designRef/designPath.',
  );

export type ValidatePlanInput = z.infer<typeof ValidatePlanInputSchema>;

/** Byte span entry returned by `validate-plan` for heading and plan boundary inspection. */
export const ValidatePlanByteSpanSchema = z
  .object({
    kind: z.enum(['plan', 'requirement', 'task', 'decision']),
    id: z.string().min(1),
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    bytes: z.number().int().nonnegative(),
    overlapsPlan: z.boolean().optional(),
  })
  .strict();

export type ValidatePlanByteSpan = z.infer<typeof ValidatePlanByteSpanSchema>;

/** One structured validation issue with an actionable fix recommendation. */
export const ValidatePlanIssueSchema = z
  .object({
    code: z.string().min(1),
    severity: z.enum(['error', 'warning']),
    message: z.string().min(1),
    fix: z.string().min(1),
    unitId: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    span: z
      .object({
        start: z.number().int().nonnegative(),
        end: z.number().int().nonnegative(),
        startLine: z.number().int().positive(),
        endLine: z.number().int().positive(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ValidatePlanIssue = z.infer<typeof ValidatePlanIssueSchema>;

/** Complete output payload of `validate-plan`. */
export const ValidatePlanOutputSchema = z
  .object({
    valid: z.boolean(),
    issues: z.array(ValidatePlanIssueSchema),
    byteSpans: z.array(ValidatePlanByteSpanSchema),
    computedApprovalDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    verificationProfileDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    summary: z.string().min(1),
  })
  .strict();

export type ValidatePlanOutput = z.infer<typeof ValidatePlanOutputSchema>;

/** Input schema for `verify-claim`. */
export const VerifyClaimInputSchema = z
  .object({
    featureId: z.string().min(1).max(128),
    capsuleVersion: z.number().int().min(1).optional(),
    taskId: SharedStableIdSchema,
    claim: z
      .object({
        fields: z.record(z.string(), z.unknown()).default({}),
        evidence: z
          .array(z.object({ kind: z.string().min(1), ref: z.string().min(1) }).strict())
          .default([]),
        baseRuns: BaseDecisionRunsSchema.optional(),
        rationale: z
          .array(
            z
              .object({
                delegatedDecision: z.string().min(1),
                statement: z.string().min(1),
                decision: z.string().min(1).optional(),
              })
              .strict(),
          )
          .optional(),
      })
      .strict(),
    worktreePath: z.string().min(1).optional(),
    changedFiles: z.array(z.string().min(1)).optional(),
    fileContents: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type VerifyClaimInput = z.infer<typeof VerifyClaimInputSchema>;

/** Actionable finding reported by `verify-claim`. */
export const VerifyClaimIssueSchema = z
  .object({
    code: z.string().min(1),
    severity: z.enum(['error', 'warning']),
    unitId: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    message: z.string().min(1),
    fix: z.string().min(1),
  })
  .strict();

export type VerifyClaimIssue = z.infer<typeof VerifyClaimIssueSchema>;

/** Counterfactual perturbation summary for one bound unit check. */
export const VerifyClaimPerturbationSchema = z
  .object({
    unitKind: z.enum(['decision', 'requirement']),
    unitId: z.string().min(1),
    totalCases: z.number().int().nonnegative(),
    killedCases: z.number().int().nonnegative(),
    passed: z.boolean(),
  })
  .strict();

export type VerifyClaimPerturbation = z.infer<typeof VerifyClaimPerturbationSchema>;

/** Output payload of `verify-claim`. */
export const VerifyClaimOutputSchema = z
  .object({
    passed: z.boolean(),
    taskId: SharedStableIdSchema,
    capsuleVersion: z.number().int().min(1),
    checks: z
      .object({
        scopeOk: z.boolean(),
        contractsOk: z.boolean(),
        checkTablesOk: z.boolean(),
        baseRunsOk: z.boolean(),
        perturbationOk: z.boolean(),
      })
      .strict(),
    perturbationSummaries: z.array(VerifyClaimPerturbationSchema),
    issues: z.array(VerifyClaimIssueSchema),
    durationMs: z.number().nonnegative(),
  })
  .strict();

export type VerifyClaimOutput = z.infer<typeof VerifyClaimOutputSchema>;

const NonemptyBoundedText = z
  .string()
  .refine((value) => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 4096, 'Expected nonempty text within 4096 bytes');

/** Input schema for `propose-decision`. */
export const ProposeDecisionInputSchema = z
  .object({
    featureId: z.string().min(1).max(128),
    capsuleVersion: z.number().int().min(1).optional(),
    taskId: SharedStableIdSchema,
    decisionId: SharedStableIdSchema.optional(),
    question: NonemptyBoundedText,
    contrast: DecisionContrastSchema,
    defaultOption: NonemptyBoundedText.optional(),
    tier: DecisionTierSchema.optional(),
    affectedTasks: z.array(SharedStableIdSchema).max(64).optional(),
    rationale: z.string().min(1).max(2048).optional(),
  })
  .strict();

export type ProposeDecisionInput = z.infer<typeof ProposeDecisionInputSchema>;

/** Structured receipt returned by `propose-decision`. */
export const ProposeDecisionOutputSchema = z
  .object({
    operationId: z.string().min(1),
    streamId: z.string().min(1),
    capsuleVersion: z.number().int().min(1),
    baseRootDigest: z.string().regex(/^[0-9a-f]{64}$/),
    taskId: SharedStableIdSchema,
    decisionId: SharedStableIdSchema,
    deviationId: z.string().min(1),
    affectedTasks: z.array(SharedStableIdSchema).min(1),
    siblingTasksPreserved: z.array(SharedStableIdSchema),
    question: z.string().min(1),
    tier: DecisionTierSchema,
    contrast: DecisionContrastSchema,
    defaultOption: z.string().min(1),
    tailSequence: z.number().int().positive(),
    status: z.literal('pending-resolution'),
  })
  .strict();

export type ProposeDecisionOutput = z.infer<typeof ProposeDecisionOutputSchema>;
