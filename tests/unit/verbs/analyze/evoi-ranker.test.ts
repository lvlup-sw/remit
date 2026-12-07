/**
 * Unit tests for opposing-prior EVOI scoring, fork against recommended classification,
 * Contrastive Frame Card formatting, and greedy submodular facility-location selection.
 */

import { describe, it, expect } from 'vitest';
import {
  classifyTier,
  computePriorDivergence,
  DEFAULT_BUDGET_K,
  FORK_DIVERGENCE_THRESHOLD,
  marginalGain,
  rankCandidatesWithSubmodularEvoi,
  scoreCandidate,
  type FacilityLocationState,
} from '../../../../src/verbs/analyze/evoi-ranker.js';
import type { CandidateQuestion, LensCategory } from '../../../../src/verbs/analyze/schemas.js';

function makeCandidate(overrides: Partial<CandidateQuestion> & { id: string; lens: LensCategory }): CandidateQuestion {
  return {
    id: overrides.id,
    lens: overrides.lens,
    question: overrides.question ?? `Question for ${overrides.id}?`,
    default: overrides.default ?? `Default behavior for ${overrides.id}.`,
    contrast: overrides.contrast ?? {
      input: { key: overrides.id },
      optionA: `Strict option A for ${overrides.id}`,
      optionB: `Permissive option B for ${overrides.id}`,
      frame: `Unrelated inputs for ${overrides.id} remain unchanged.`,
    },
    appliesTo: overrides.appliesTo ?? ['T-default'],
    suggestedCheck: overrides.suggestedCheck ?? {
      kind: 'testgen',
      summary: `Check ${overrides.id}`,
    },
    ambiguityProb: overrides.ambiguityProb ?? 0.8,
    strictPrior: overrides.strictPrior ?? 0.5,
    permissivePrior: overrides.permissivePrior ?? 0.5,
    blastRadius: overrides.blastRadius ?? 1.5,
    ...(overrides.evidenceRefs !== undefined ? { evidenceRefs: overrides.evidenceRefs } : {}),
  };
}

describe('evoi-ranker (Opposing-Prior EVOI + Greedy Submodular Selector)', () => {
  it('computePriorDivergence_SymmetricPriorsYieldForkAndStrongPriorsYieldRecommended', () => {
    const symmetric = computePriorDivergence(0.5, 0.5);
    expect(symmetric).toBe(1);
    expect(classifyTier(symmetric)).toBe('fork');

    const borderlineFork = computePriorDivergence(0.67, 0.33);
    expect(borderlineFork).toBeGreaterThanOrEqual(FORK_DIVERGENCE_THRESHOLD);
    expect(classifyTier(borderlineFork)).toBe('fork');

    const strongConvention = computePriorDivergence(0.85, 0.15);
    expect(strongConvention).toBeLessThan(FORK_DIVERGENCE_THRESHOLD);
    expect(classifyTier(strongConvention)).toBe('recommended');

    const zeroPriors = computePriorDivergence(0, 0);
    expect(zeroPriors).toBe(0);
    expect(classifyTier(zeroPriors)).toBe('recommended');
  });

  it('scoreCandidate_ComputesExactEvoiProductAndContrastiveFrameCardFields', () => {
    const candidate = makeCandidate({
      id: 'q-exact',
      lens: 'frame',
      ambiguityProb: 0.75,
      strictPrior: 0.6,
      permissivePrior: 0.4,
      blastRadius: 2,
      appliesTo: ['T-api'],
    });

    const scored = scoreCandidate(candidate);
    expect(scored.priorDivergence).toBe(0.8);
    expect(scored.evoi).toBe(1.2);
    expect(scored.tier).toBe('fork');

    const result = rankCandidatesWithSubmodularEvoi([candidate]);
    expect(result.omittedCount).toBe(0);
    expect(result.selected).toHaveLength(1);
    const card = result.selected[0];
    expect(card).toBeDefined();
    expect(card?.tier).toBe('fork');
    expect(card?.contrast).toEqual(candidate.contrast);
    expect(card?.appliesTo).toEqual(['T-api']);
    expect(card?.suggestedCheck).toEqual(candidate.suggestedCheck);
    expect(card?.evoi).toBe(1.2);
    expect(card?.marginalGain).toBeGreaterThan(0);
  });

  it('submodularSelection_BeatsNaiveTopKWhenNoisyWidgetHas15QuestionsAndBackendHas3HighRiskQuestions', () => {
    const widgetCandidates: CandidateQuestion[] = Array.from({ length: 15 }, (_, idx) =>
      makeCandidate({
        id: `ui-widget-${String(idx + 1).padStart(2, '0')}`,
        lens: 'cross-artifact',
        question: `UI widget spacing and button label variant ${idx + 1} behavior on empty table?`,
        appliesTo: ['T-ui-widget'],
        ambiguityProb: 0.92,
        strictPrior: 0.5,
        permissivePrior: 0.5,
        blastRadius: 1.0 - idx * 0.005,
      }),
    );

    const backendCandidates: CandidateQuestion[] = [
      makeCandidate({
        id: 'backend-frame-preserve',
        lens: 'frame',
        question: 'Patch endpoint must preserve unmentioned sibling auth metadata fields?',
        appliesTo: ['T-backend-auth'],
        ambiguityProb: 0.85,
        strictPrior: 0.55,
        permissivePrior: 0.45,
        blastRadius: 0.95,
      }),
      makeCandidate({
        id: 'backend-boundary-idempotency',
        lens: 'boundary',
        question: 'Duplicate retry request with identical idempotency key must replay or fail?',
        appliesTo: ['T-backend-auth'],
        ambiguityProb: 0.84,
        strictPrior: 0.52,
        permissivePrior: 0.48,
        blastRadius: 0.9,
      }),
      makeCandidate({
        id: 'backend-constructive-envelope',
        lens: 'constructive',
        question: 'Auth handler validation refusal must emit typed error envelope or throw?',
        appliesTo: ['T-backend-auth'],
        ambiguityProb: 0.82,
        strictPrior: 0.5,
        permissivePrior: 0.5,
        blastRadius: 0.88,
      }),
    ];

    const pool = [...widgetCandidates, ...backendCandidates];
    const budgetK = 6;

    const naiveTopK = [...pool]
      .map(scoreCandidate)
      .sort((a, b) => b.evoi - a.evoi)
      .slice(0, budgetK);
    const naiveBackendCount = naiveTopK.filter((s) => s.candidate.appliesTo.includes('T-backend-auth')).length;
    expect(naiveBackendCount).toBe(0);

    const submodular = rankCandidatesWithSubmodularEvoi(pool, { budgetK });
    expect(submodular.selected).toHaveLength(budgetK);
    expect(submodular.omittedCount).toBe(pool.length - budgetK);

    const selectedBackend = submodular.selected.filter((c) => c.appliesTo.includes('T-backend-auth'));
    expect(selectedBackend).toHaveLength(3);

    const coveredLenses = new Set(submodular.selected.map((c) => c.lens));
    expect(coveredLenses).toEqual(new Set(['boundary', 'frame', 'cross-artifact', 'constructive']));
  });

  it('marginalGain_ExhibitsDiminishingReturnsWhenSimilarSlotsAreCovered', () => {
    const a1 = scoreCandidate(
      makeCandidate({
        id: 'a1',
        lens: 'boundary',
        question: 'When limit is 0 must handler reject or clamp?',
        appliesTo: ['T-1'],
        blastRadius: 2,
      }),
    );
    const a2 = scoreCandidate(
      makeCandidate({
        id: 'a2',
        lens: 'boundary',
        question: 'When limit is -1 must handler reject or clamp?',
        appliesTo: ['T-1'],
        blastRadius: 2,
      }),
    );
    const all = [a1, a2];
    const state: FacilityLocationState = {
      bestSim: [0, 0],
      coveredTargets: new Set(),
      coveredLenses: new Set(),
      targetWeights: new Map([['T-1', a1.evoi]]),
      lensWeights: new Map([['boundary', a1.evoi]]),
    };

    const gainBefore = marginalGain(a2, all, state);
    state.bestSim[0] = 1;
    state.bestSim[1] = 0.85;
    state.coveredTargets.add('T-1');
    state.coveredLenses.add('boundary');
    const gainAfter = marginalGain(a2, all, state);

    expect(gainBefore).toBeGreaterThan(gainAfter);
  });

  it('rankCandidatesWithSubmodularEvoi_HandlesEmptyPoolAndDefaultBudget', () => {
    expect(DEFAULT_BUDGET_K).toBe(12);
    const empty = rankCandidatesWithSubmodularEvoi([]);
    expect(empty.selected).toEqual([]);
    expect(empty.omittedCount).toBe(0);
  });
});
