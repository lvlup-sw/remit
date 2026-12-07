/**
 * Opposing-prior EVOI scorer and greedy submodular facility-location selector.
 * Ranks surviving specification ambiguities into Contrastive Frame Cards while guaranteeing
 * coverage across tasks and all four orthogonal lens categories.
 */

import { tokenizeConcepts } from './entailment.js';
import type {
  CandidateQuestion,
  CandidateTier,
  ContrastiveFrameCard,
  LensCategory,
} from './schemas.js';

/** Default maximum number of Contrastive Frame Cards returned per analysis call. */
export const DEFAULT_BUDGET_K = 12;

/** Minimum prior divergence required to classify a candidate as a symmetric product fork. */
export const FORK_DIVERGENCE_THRESHOLD = 0.65;

const TARGET_COVERAGE_WEIGHT = 0.5;
const LENS_COVERAGE_WEIGHT = 0.5;

/** Scored candidate with intermediate tokens cached for facility-location selection. */
export interface ScoredCandidate {
  readonly candidate: CandidateQuestion;
  readonly ambiguityProb: number;
  readonly strictPrior: number;
  readonly permissivePrior: number;
  readonly priorDivergence: number;
  readonly blastRadius: number;
  readonly evoi: number;
  readonly tier: CandidateTier;
  readonly questionTokens: ReadonlySet<string>;
  readonly targetSet: ReadonlySet<string>;
}

/** Output of submodular EVOI ranking and selection. */
export interface SubmodularRankResult {
  readonly selected: readonly ContrastiveFrameCard[];
  readonly omittedCount: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Number(value.toFixed(4));
}

/**
 * Computes opposing-prior divergence in [0, 1].
 * Symmetric priors (near 0.5 against 0.5) yield 1.0, whereas strong 2:1+ priors fall below 0.65.
 */
export function computePriorDivergence(strictPrior: number, permissivePrior: number): number {
  const s = clamp01(strictPrior);
  const p = clamp01(permissivePrior);
  const total = s + p;
  if (total <= 0) return 0;
  const ps = s / total;
  const pp = p / total;
  return round4(1 - Math.abs(ps - pp));
}

/** Classifies a candidate as `'fork'` when `priorDivergence >= 0.65`, otherwise `'recommended'`. */
export function classifyTier(priorDivergence: number): CandidateTier {
  return priorDivergence >= FORK_DIVERGENCE_THRESHOLD ? 'fork' : 'recommended';
}

/**
 * Scores one candidate using opposing-prior expected value of information:
 * `evoi(q) = ambiguityProb(q) * priorDivergence(strictPrior(q), permissivePrior(q)) * blastRadius(q)`.
 */
export function scoreCandidate(candidate: CandidateQuestion): ScoredCandidate {
  const ambiguityProb = clamp01(candidate.ambiguityProb);
  const strictPrior = clamp01(candidate.strictPrior);
  const permissivePrior = clamp01(candidate.permissivePrior);
  const priorDivergence = computePriorDivergence(strictPrior, permissivePrior);
  const blastRadius = Math.max(0, Number.isFinite(candidate.blastRadius) ? candidate.blastRadius : 0);
  const evoi = round4(ambiguityProb * priorDivergence * blastRadius);
  const tier = classifyTier(priorDivergence);
  return {
    candidate,
    ambiguityProb,
    strictPrior,
    permissivePrior,
    priorDivergence,
    blastRadius,
    evoi,
    tier,
    questionTokens: tokenizeConcepts(candidate.question),
    targetSet: new Set(candidate.appliesTo),
  };
}

function setJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** Computes symmetric similarity in [0, 1] across targets, lens category, and question terms. */
export function candidateSimilarity(a: ScoredCandidate, b: ScoredCandidate): number {
  if (a.candidate.id === b.candidate.id) return 1;
  const targetSim = setJaccard(a.targetSet, b.targetSet);
  const lensSim = a.candidate.lens === b.candidate.lens ? 1 : 0;
  const tokenSim = setJaccard(a.questionTokens, b.questionTokens);
  return 0.5 * targetSim + 0.3 * lensSim + 0.2 * tokenSim;
}

/** State maintained across greedy facility-location iterations. */
export interface FacilityLocationState {
  readonly bestSim: number[];
  readonly coveredTargets: Set<string>;
  readonly coveredLenses: Set<LensCategory>;
  readonly targetWeights: ReadonlyMap<string, number>;
  readonly lensWeights: ReadonlyMap<LensCategory, number>;
}

/** Computes the exact monotone submodular marginal gain `F(S U {q}) - F(S)`. */
export function marginalGain(
  candidate: ScoredCandidate,
  allScored: readonly ScoredCandidate[],
  state: FacilityLocationState,
): number {
  let gain = 0;
  for (let i = 0; i < allScored.length; i += 1) {
    const u = allScored[i];
    if (!u) continue;
    const sim = candidateSimilarity(u, candidate);
    const prev = state.bestSim[i] ?? 0;
    if (sim > prev) {
      gain += u.evoi * (sim - prev);
    }
  }
  for (const target of candidate.targetSet) {
    if (!state.coveredTargets.has(target)) {
      gain += TARGET_COVERAGE_WEIGHT * (state.targetWeights.get(target) ?? 0);
    }
  }
  if (!state.coveredLenses.has(candidate.candidate.lens)) {
    gain += LENS_COVERAGE_WEIGHT * (state.lensWeights.get(candidate.candidate.lens) ?? 0);
  }
  return round4(gain);
}

function toContrastiveFrameCard(scored: ScoredCandidate, gain: number): ContrastiveFrameCard {
  const { candidate } = scored;
  return {
    id: candidate.id,
    lens: candidate.lens,
    question: candidate.question,
    tier: scored.tier,
    default: candidate.default,
    contrast: {
      input: candidate.contrast.input,
      optionA: candidate.contrast.optionA,
      optionB: candidate.contrast.optionB,
      frame: candidate.contrast.frame,
    },
    appliesTo: [...candidate.appliesTo],
    suggestedCheck: candidate.suggestedCheck,
    evoi: scored.evoi,
    marginalGain: gain,
    ambiguityProb: scored.ambiguityProb,
    priorDivergence: scored.priorDivergence,
    blastRadius: scored.blastRadius,
    strictPrior: scored.strictPrior,
    permissivePrior: scored.permissivePrior,
    ...(candidate.evidenceRefs !== undefined && candidate.evidenceRefs.length > 0
      ? { evidenceRefs: [...candidate.evidenceRefs] }
      : {}),
  };
}

/**
 * Ranks candidates by opposing-prior EVOI and selects up to `budgetK` Contrastive Frame Cards
 * using greedy submodular facility-location across tasks and the four lens categories.
 */
export function rankCandidatesWithSubmodularEvoi(
  candidates: readonly CandidateQuestion[],
  options: { readonly budgetK?: number } = {},
): SubmodularRankResult {
  const budgetK = Math.max(1, options.budgetK ?? DEFAULT_BUDGET_K);
  if (candidates.length === 0) {
    return { selected: [], omittedCount: 0 };
  }

  const scored = candidates.map(scoreCandidate);
  const targetWeights = new Map<string, number>();
  const lensWeights = new Map<LensCategory, number>();

  for (const item of scored) {
    for (const target of item.targetSet) {
      const prev = targetWeights.get(target) ?? 0;
      if (item.evoi > prev) targetWeights.set(target, item.evoi);
    }
    const prevLens = lensWeights.get(item.candidate.lens) ?? 0;
    if (item.evoi > prevLens) lensWeights.set(item.candidate.lens, item.evoi);
  }

  const state: FacilityLocationState = {
    bestSim: new Array<number>(scored.length).fill(0),
    coveredTargets: new Set<string>(),
    coveredLenses: new Set<LensCategory>(),
    targetWeights,
    lensWeights,
  };

  const remaining = new Set<number>(scored.map((_, idx) => idx));
  const selected: ContrastiveFrameCard[] = [];
  const limit = Math.min(budgetK, scored.length);

  const availableLenses = new Set(scored.map((s) => s.candidate.lens));

  while (selected.length < limit && remaining.size > 0) {
    const uncoveredAvailable = [...availableLenses].filter((l) => !state.coveredLenses.has(l));
    const slotsLeft = limit - selected.length;
    const mustCoverUncoveredLens = uncoveredAvailable.length > 0 && slotsLeft <= uncoveredAvailable.length;

    let bestIdx = -1;
    let bestGain = -1;
    let bestItem: ScoredCandidate | undefined;

    for (const idx of remaining) {
      const item = scored[idx];
      if (!item) continue;
      if (mustCoverUncoveredLens && state.coveredLenses.has(item.candidate.lens)) continue;
      const gain = marginalGain(item, scored, state);
      const isBetter =
        gain > bestGain ||
        (gain === bestGain &&
          bestItem !== undefined &&
          (item.evoi > bestItem.evoi ||
            (item.evoi === bestItem.evoi && item.candidate.id < bestItem.candidate.id)));
      if (bestItem === undefined || isBetter) {
        bestIdx = idx;
        bestGain = gain;
        bestItem = item;
      }
    }

    if (bestItem === undefined || bestIdx < 0) break;

    remaining.delete(bestIdx);
    for (let i = 0; i < scored.length; i += 1) {
      const u = scored[i];
      if (!u) continue;
      const sim = candidateSimilarity(u, bestItem);
      if (sim > (state.bestSim[i] ?? 0)) {
        state.bestSim[i] = sim;
      }
    }
    for (const target of bestItem.targetSet) state.coveredTargets.add(target);
    state.coveredLenses.add(bestItem.candidate.lens);

    selected.push(toContrastiveFrameCard(bestItem, Math.max(0, bestGain)));
  }

  return {
    selected,
    omittedCount: Math.max(0, scored.length - selected.length),
  };
}
