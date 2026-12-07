/**
 * Schemas and public types for `analyze-design`, the stateless pre-approval specification analyzer.
 * Defines the four orthogonal lenses, Contrastive Frame Cards, precedent tracking, and IO contracts.
 */

import { z } from 'zod';
import { EnvelopeSchema } from '../../contract/schemas/envelope.js';
import {
  CheckJsonValueSchema,
  MetamorphicPropertySchema,
  type CheckJsonValue,
  type MetamorphicProperty,
} from '../../workflow/design-record/decision-check.js';

/** The four orthogonal specification lenses used to extract candidate design ambiguities. */
const LENS_CATEGORY_VALUES: readonly ['boundary', 'frame', 'cross-artifact', 'constructive'] = [
  'boundary',
  'frame',
  'cross-artifact',
  'constructive',
];
export const LENS_CATEGORIES = LENS_CATEGORY_VALUES;

/** Schema for one orthogonal specification lens name. */
export const LensCategorySchema = z.enum(['boundary', 'frame', 'cross-artifact', 'constructive']);

/** One orthogonal specification lens category. */
export type LensCategory = z.infer<typeof LensCategorySchema>;

/** Classification tier for a candidate question: symmetric fork or convention-backed recommendation. */
export const CandidateTierSchema = z.enum(['fork', 'recommended']);

/** Classification tier for a candidate question. */
export type CandidateTier = z.infer<typeof CandidateTierSchema>;

/** Contrastive frame showing a concrete input where two options diverge and what remains invariant. */
export const ContrastiveFrameSchema = z.object({
  input: CheckJsonValueSchema,
  optionA: z.string().min(1),
  optionB: z.string().min(1),
  frame: z.string().min(1),
}).strict();

/** Contrastive frame payload embedded inside a Contrastive Frame Card. */
export type ContrastiveFrame = z.infer<typeof ContrastiveFrameSchema>;

/** Verification check hint attached to a candidate question. */
export const SuggestedCheckSchema = z.object({
  kind: z.enum(['testgen', 'test']),
  summary: z.string().min(1),
  metamorphic: z.array(MetamorphicPropertySchema).min(1).optional(),
  testPath: z.string().min(1).optional(),
  boundaryInputs: z.array(CheckJsonValueSchema).optional(),
}).strict();

/** Verification check hint for a candidate question. */
export type SuggestedCheck = z.infer<typeof SuggestedCheckSchema>;

/** A raw extracted candidate question before entailment pruning and submodular EVOI selection. */
export interface CandidateQuestion {
  readonly id: string;
  readonly lens: LensCategory;
  readonly question: string;
  readonly default: string;
  readonly contrast: {
    readonly input: CheckJsonValue;
    readonly optionA: string;
    readonly optionB: string;
    readonly frame: string;
  };
  readonly appliesTo: readonly string[];
  readonly suggestedCheck: SuggestedCheck;
  readonly ambiguityProb: number;
  readonly strictPrior: number;
  readonly permissivePrior: number;
  readonly blastRadius: number;
  readonly evidenceRefs?: readonly string[];
}

/** Schema for one ranked Contrastive Frame Card returned by `analyze-design`. */
export const ContrastiveFrameCardSchema = z.object({
  id: z.string().min(1),
  lens: LensCategorySchema,
  question: z.string().min(1),
  tier: CandidateTierSchema,
  default: z.string().min(1),
  contrast: ContrastiveFrameSchema,
  appliesTo: z.array(z.string().min(1)).min(1),
  suggestedCheck: SuggestedCheckSchema,
  evoi: z.number().nonnegative(),
  marginalGain: z.number().nonnegative(),
  ambiguityProb: z.number().min(0).max(1),
  priorDivergence: z.number().min(0).max(1),
  blastRadius: z.number().nonnegative(),
  strictPrior: z.number().min(0).max(1),
  permissivePrior: z.number().min(0).max(1),
  evidenceRefs: z.array(z.string().min(1)).optional(),
}).strict();

/** One ranked Contrastive Frame Card returned by `analyze-design`. */
export type ContrastiveFrameCard = z.infer<typeof ContrastiveFrameCardSchema>;

/** Reason a candidate question was pruned by deterministic entailment checking. */
export const PruneReasonSchema = z.enum([
  'explicit-in-artifact',
  'settled-precedent',
  'existing-test-assertion',
  'duplicate',
]);

/** Reason a candidate question was pruned. */
export type PruneReason = z.infer<typeof PruneReasonSchema>;

/** Record of a candidate question filtered out during entailment pruning. */
export const PrunedCandidateSchema = z.object({
  id: z.string().min(1),
  lens: LensCategorySchema,
  question: z.string().min(1),
  reason: PruneReasonSchema,
  evidence: z.string().min(1),
}).strict();

/** Record of a pruned candidate question. */
export type PrunedCandidate = z.infer<typeof PrunedCandidateSchema>;

/** Live settled or verified design unit precedent covering part of the analyzed scope. */
export const SettledPrecedentSchema = z.object({
  reference: z.string().min(1),
  title: z.string().min(1),
  state: z.string().min(1),
  answeredQuestions: z.array(z.string().min(1)),
  summary: z.string().min(1),
}).strict();

/** Live settled or verified design unit precedent. */
export type SettledPrecedent = z.infer<typeof SettledPrecedentSchema>;

/** Conflict detected between the analyzed artifact and a live settled or verified design unit. */
export const ProposedSupersedeSchema = z.object({
  reference: z.string().min(1),
  title: z.string().min(1),
  conflictSummary: z.string().min(1),
  artifactEvidence: z.string().min(1),
}).strict();

/** Conflict entry flagging a candidate `supersedes` target. */
export type ProposedSupersede = z.infer<typeof ProposedSupersedeSchema>;

/** Optional task descriptor supplied on input or parsed from a `remit-plan` block. */
export const AnalyzeTaskInputSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(512).optional(),
  files: z.array(z.string().min(1).max(1024)).optional(),
  testFiles: z.array(z.string().min(1).max(1024)).optional(),
  riskTier: z.enum(['low', 'medium', 'high']).optional(),
}).strict();

/** Optional task descriptor supplied to `analyze-design`. */
export type AnalyzeTaskInput = z.infer<typeof AnalyzeTaskInputSchema>;

/** Minimal design unit view input accepted for stateless precedent injection. */
export const PrecedentUnitInputSchema = z.object({
  reference: z.string().min(1).max(512),
  kind: z.string().min(1).max(64),
  title: z.string().min(1).max(512),
  digest: z.string().min(1).max(128),
  size: z.number().nonnegative(),
  intent: z.record(z.string(), z.unknown()).optional(),
  decisions: z.array(z.object({ reference: z.string(), status: z.string() }).strict()).optional(),
  state: z.object({
    state: z.string(),
    timestamp: z.string(),
    trigger: z.object({ streamId: z.string(), sequence: z.number(), eventType: z.string() }).strict(),
  }).strict().nullable().optional(),
  result: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

/** Input arguments for `analyze-design`. */
export const AnalyzeDesignInputSchema = z.object({
  artifactPath: z.string().min(1).max(1024).optional()
    .describe('Path to the Markdown design artifact relative to repoRoot'),
  artifactContent: z.string().min(1).optional()
    .describe('Inline Markdown content of the design artifact'),
  mockupPaths: z.array(z.string().min(1).max(1024)).max(32).optional()
    .describe('Optional HTML or CSS mockup paths relative to repoRoot'),
  mockupContent: z.string().optional()
    .describe('Optional inline HTML or CSS mockup content'),
  targetPaths: z.array(z.string().min(1).max(1024)).max(100).optional()
    .describe('Target repository file paths touched by the design'),
  testFiles: z.array(z.string().min(1).max(1024)).max(100).optional()
    .describe('Declared test file paths inspected for existing assertions'),
  tasks: z.array(AnalyzeTaskInputSchema).max(100).optional()
    .describe('Optional task descriptors for facility-location diversity'),
  precedentUnits: z.array(PrecedentUnitInputSchema).max(200).optional()
    .describe('Optional live DesignUnitView precedents for stateless evaluation'),
  repoRoot: z.string().min(1).max(1024).optional()
    .describe('Repository root directory used to resolve relative paths'),
  budgetK: z.number().int().min(1).max(50).optional()
    .describe('Maximum number of ranked Contrastive Frame Cards to return (default 12)'),
  useModelSampling: z.boolean().optional()
    .describe('Invoke an injected ModelSamplingProvider when true'),
}).strict();

/** Parsed input arguments for `analyze-design`. */
export type AnalyzeDesignInput = z.infer<typeof AnalyzeDesignInputSchema>;

/** Per-lens summary counts emitted in the `analyze-design` response. */
export const AnalyzeCountsSchema = z.object({
  extracted: z.number().int().nonnegative(),
  pruned: z.number().int().nonnegative(),
  surviving: z.number().int().nonnegative(),
  selected: z.number().int().nonnegative(),
  forks: z.number().int().nonnegative(),
  recommended: z.number().int().nonnegative(),
  byLens: z.object({
    boundary: z.number().int().nonnegative(),
    frame: z.number().int().nonnegative(),
    'cross-artifact': z.number().int().nonnegative(),
    constructive: z.number().int().nonnegative(),
  }).strict(),
}).strict();

/** Summary counts emitted in the `analyze-design` response. */
export type AnalyzeCounts = z.infer<typeof AnalyzeCountsSchema>;

/** Substantive success payload schema that rejects unconstrained objects. */
export const AnalyzeDesignDataSchema = z.object({
  candidates: z.array(ContrastiveFrameCardSchema),
  settledPrecedents: z.array(SettledPrecedentSchema),
  proposedSupersedes: z.array(ProposedSupersedeSchema),
  pruned: z.array(PrunedCandidateSchema),
  omittedCount: z.number().int().nonnegative(),
  budgetK: z.number().int().positive(),
  counts: AnalyzeCountsSchema,
  modelUsed: z.boolean(),
  warnings: z.array(z.string()),
}).strict();

/** Success data shape for `analyze-design`. */
export type AnalyzeDesignData = z.infer<typeof AnalyzeDesignDataSchema>;

/** Full response envelope schema for `analyze-design`. */
export const AnalyzeDesignOutputSchema = EnvelopeSchema(AnalyzeDesignDataSchema);

export type { CheckJsonValue, MetamorphicProperty };
