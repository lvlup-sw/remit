/**
 * Deterministic entailment pruner for `analyze-design`.
 * Filters out candidate questions already answered by the source artifact,
 * live settled or verified design units, or existing assertions in declared test files.
 */

import type { DesignUnitView } from '../../projections/views/design-units/read-schema.js';
import { isTerminalState } from '../../projections/views/design-units/lifecycle.js';
import { normalPath } from '../../projections/views/design-units/units.js';
import { parseMarkdownArtifact, type AnalysisContext } from './lenses.js';
import type {
  CandidateQuestion,
  ProposedSupersede,
  PrunedCandidate,
  SettledPrecedent,
} from './schemas.js';

/** Result returned by deterministic entailment pruning. */
export interface EntailmentResult {
  readonly surviving: readonly CandidateQuestion[];
  readonly pruned: readonly PrunedCandidate[];
  readonly settledPrecedents: readonly SettledPrecedent[];
  readonly proposedSupersedes: readonly ProposedSupersede[];
}

interface ParsedTestAssertion {
  readonly filePath: string;
  readonly line: number;
  readonly title: string;
  readonly body: string;
  readonly tokens: ReadonlySet<string>;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'be', 'been', 'being', 'to', 'of', 'and', 'or',
  'in', 'on', 'for', 'with', 'by', 'when', 'if', 'must', 'shall', 'should', 'can',
  'what', 'how', 'which', 'that', 'this', 'it', 'as', 'at', 'from', 'into', 'its',
  'than', 'rather', 'such', 'does', 'do', 'will', 'have', 'has', 'had', 'not',
  'all', 'any', 'one', 'two', 'both', 'each', 'other', 'same', 'new', 'existing',
]);

const SETTLED_PRECEDENT_STATES = new Set(['settled', 'verified']);

const POLARITY_PAIRS: readonly (readonly [RegExp, RegExp])[] = [
  [/\b(?:reject|refuse|throw|fail|error|invalid_input|block|forbid|deny)\b/i, /\b(?:allow|accept|permit|clamp|coerce|fallback|ignore|empty)\b/i],
  [/\b(?:preserve|unchanged|untouched|keep|retain)\b/i, /\b(?:reset|overwrite|clear|replace|drop|wipe)\b/i],
  [/\b(?:required|mandatory|non-empty|nonempty)\b/i, /\b(?:optional|nullable|omit|omitted)\b/i],
  [/\b(?:inclusive|<=)\b/i, /\b(?:exclusive|<)\b/i],
];

function splitIdentifier(token: string): string[] {
  return token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-zA-Z0-9-]+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length > 0);
}

/** Extracts normalized non-stopword tokens including camelCase parts and signed numbers. */
export function tokenizeConcepts(text: string): Set<string> {
  const tokens = new Set<string>();
  const rawMatches = text.match(/-?\d+|[A-Za-z_][A-Za-z0-9_-]*/g) ?? [];
  for (const raw of rawMatches) {
    const lower = raw.toLowerCase();
    if (/^-?\d+$/.test(lower)) {
      tokens.add(lower);
      continue;
    }
    if (!STOPWORDS.has(lower) && lower.length >= 2) {
      tokens.add(lower);
    }
    for (const part of splitIdentifier(raw)) {
      if (!STOPWORDS.has(part) && part.length >= 2) {
        tokens.add(part);
      }
    }
  }
  return tokens;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function tokenOverlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let count = 0;
  for (const item of a) {
    if (b.has(item)) count += 1;
  }
  return count;
}

function candidateCoreTokens(candidate: CandidateQuestion): Set<string> {
  const inputText = JSON.stringify(candidate.contrast.input);
  return tokenizeConcepts(`${candidate.question} ${candidate.default} ${inputText}`);
}

function candidateTopicTokens(candidate: CandidateQuestion): Set<string> {
  const inputText = JSON.stringify(candidate.contrast.input);
  return tokenizeConcepts(`${candidate.question} ${inputText}`);
}

function hasExplicitResolutionMatch(
  candidate: CandidateQuestion,
  candidateTokens: ReadonlySet<string>,
  ruleText: string,
  ruleTokens: ReadonlySet<string>,
): boolean {
  const overlap = tokenOverlapCount(candidateTokens, ruleTokens);
  if (overlap < 3) return false;
  const coverage = overlap / Math.max(1, Math.min(candidateTokens.size, 8));
  if (coverage < 0.42) return false;
  const hasNormative = /\b(?:must|shall|always|never|reject|refuse|return|preserve|unchanged|default|clamp|throw|required|optional|idempotent|deterministic|inclusive|exclusive|expect|assert|tobe|toequal|tothrow)\b|<=|>=|!==|===/i.test(ruleText);
  if (!hasNormative) return false;

  const inputTokens = tokenizeConcepts(JSON.stringify(candidate.contrast.input));
  const outcomeTokensA = tokenizeConcepts(candidate.contrast.optionA);
  const outcomeTokensB = tokenizeConcepts(candidate.contrast.optionB);
  const addressesInput = inputTokens.size === 0 || tokenOverlapCount(inputTokens, ruleTokens) >= 1;
  const distinguishesOutcome =
    tokenOverlapCount(outcomeTokensA, ruleTokens) >= 2 ||
    tokenOverlapCount(outcomeTokensB, ruleTokens) >= 2;
  return addressesInput && distinguishesOutcome;
}

function readPrecedentBody(unit: DesignUnitView): string {
  const intent = unit.intent ?? {};
  const result = unit.result ?? {};
  const isDelegated = unit.kind === 'decision' && (intent['status'] === 'delegated' || intent['delegated'] === true);
  const recordedChoices = Array.isArray(result['choices'])
    ? result['choices'].filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
    : [];

  if (isDelegated && recordedChoices.length === 0) {
    return '';
  }

  const parts: string[] = [unit.title];
  const intentKeys: readonly string[] = isDelegated
    ? ['text', 'question', 'instructions', 'summary']
    : ['text', 'question', 'answer', 'default', 'instructions', 'summary'];
  for (const key of intentKeys) {
    const val = intent[key];
    if (typeof val === 'string' && val.trim().length > 0) parts.push(val);
  }
  for (const choice of recordedChoices) {
    parts.push(choice);
  }
  if (Array.isArray(intent['acceptance'])) {
    for (const item of intent['acceptance']) {
      if (typeof item === 'string') parts.push(item);
    }
  }
  const resultKeys: readonly string[] = ['summary', 'decision', 'rationale'];
  for (const key of resultKeys) {
    const val = result[key];
    if (typeof val === 'string' && val.trim().length > 0) parts.push(val);
  }
  return parts.join(' ');
}

function unitTouchesScope(unit: DesignUnitView, scopeFiles: readonly string[], markdownLower: string): boolean {
  if (scopeFiles.length === 0) return true;
  const normalizedScope = scopeFiles.map((s) => normalPath(s));
  const intent = unit.intent ?? {};
  if (intent['__scopedMatch'] === true) return true;
  const touchesRaw = Array.isArray(intent['touches'])
    ? intent['touches'].filter((v): v is string => typeof v === 'string').map((v) => normalPath(v))
    : [];

  if (touchesRaw.length > 0) {
    for (const touched of touchesRaw) {
      if (
        normalizedScope.some(
          (s) => s === touched || touched.startsWith(`${s}/`) || s.startsWith(`${touched}/`),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  const textLower = `${unit.title} ${readPrecedentBody(unit)}`.toLowerCase();
  for (const file of normalizedScope) {
    const base = file.split('/').pop()?.replace(/\.[^.]+$/, '') ?? '';
    if (textLower.includes(file.toLowerCase()) || (base.length >= 4 && textLower.includes(base.toLowerCase()))) {
      return true;
    }
  }
  const titleWords = [...tokenizeConcepts(unit.title)].filter((w) => w.length >= 4);
  const sharedInArtifact = titleWords.filter((w) => markdownLower.includes(w));
  return sharedInArtifact.length >= 2;
}

function statementsConflict(textA: string, textB: string): boolean {
  const tokensA = tokenizeConcepts(textA);
  const tokensB = tokenizeConcepts(textB);
  const overlap = tokenOverlapCount(tokensA, tokensB);
  if (overlap < 2) return false;

  for (const [strictRe, permissiveRe] of POLARITY_PAIRS) {
    const aStrict = strictRe.test(textA);
    const aPermissive = permissiveRe.test(textA);
    const bStrict = strictRe.test(textB);
    const bPermissive = permissiveRe.test(textB);
    if ((aStrict && !aPermissive && bPermissive && !bStrict) || (aPermissive && !aStrict && bStrict && !bPermissive)) {
      return true;
    }
  }

  const numsA = [...textA.matchAll(/\b(\d+)\b/g)].map((m) => m[1]).filter((n): n is string => Boolean(n));
  const numsB = [...textB.matchAll(/\b(\d+)\b/g)].map((m) => m[1]).filter((n): n is string => Boolean(n));
  if (numsA.length > 0 && numsB.length > 0 && overlap >= 3) {
    const sameNumber = numsA.some((n) => numsB.includes(n));
    if (!sameNumber) return true;
  }

  return false;
}

function parseTestAssertions(testFiles: readonly { readonly path: string; readonly content: string }[]): ParsedTestAssertion[] {
  const assertions: ParsedTestAssertion[] = [];
  for (const file of testFiles) {
    const lines = file.content.split(/\r?\n/);
    const testCallRe = /^\s*(?:it|test)\s*\(\s*(['"`])([^'"`]+)\1/;
    lines.forEach((lineText, idx) => {
      const match = testCallRe.exec(lineText);
      if (!match) return;
      const title = match[2] ?? '';
      const windowLines = lines.slice(idx, Math.min(lines.length, idx + 25)).join('\n');
      const assertionLines = windowLines
        .split(/\r?\n/)
        .filter((line) => /\b(?:expect|assert)\b/.test(line) && !/expect\(\s*(?:true|false|\d+|['"`][^'"`]*['"`]|\{[^}]*\})\s*\)\.to(?:Be|Equal|StrictEqual)\(\s*(?:true|false|\d+|['"`][^'"`]*['"`]|\{[^}]*\})\s*\)/.test(line));
      if (assertionLines.length === 0) return;
      assertions.push({
        filePath: file.path,
        line: idx + 1,
        title,
        body: assertionLines.join('\n'),
        tokens: tokenizeConcepts(`${title} ${assertionLines.join(' ')}`),
      });
    });
  }
  return assertions;
}

/**
 * Prunes candidates entailed by the artifact, live settled/verified design units, or existing tests.
 * Also records live settled precedents and flags conflicting units as `proposedSupersedes`.
 */
export function pruneEntailedCandidates(
  candidates: readonly CandidateQuestion[],
  context: AnalysisContext,
): EntailmentResult {
  const md = parseMarkdownArtifact(context.markdown);
  const scopeFiles = [
    ...context.scope,
    ...context.tasks.flatMap((t) => [...t.files, ...t.testFiles]),
  ];
  const markdownLower = context.markdown.toLowerCase();

  const artifactRules: { readonly source: string; readonly text: string; readonly tokens: ReadonlySet<string> }[] = [];
  for (const decision of md.decisions) {
    if (decision.status === 'approved' || decision.status === 'answered') {
      const text = `${decision.question} ${decision.answer ?? decision.default}`;
      artifactRules.push({
        source: `plan decision ${decision.id}`,
        text,
        tokens: tokenizeConcepts(text),
      });
    }
  }
  for (const section of md.sections) {
    for (const line of section.normativeLines) {
      artifactRules.push({
        source: `${section.heading}: ${line.slice(0, 120)}`,
        text: line,
        tokens: tokenizeConcepts(line),
      });
    }
  }

  const liveSettledUnits = context.precedentUnits.filter((unit) => {
    const state = unit.state?.state;
    if (!state || isTerminalState(state) || !SETTLED_PRECEDENT_STATES.has(state)) return false;
    return unitTouchesScope(unit, scopeFiles, markdownLower);
  });

  const precedentEntries = liveSettledUnits.map((unit) => {
    const body = readPrecedentBody(unit);
    return {
      unit,
      body,
      tokens: tokenizeConcepts(body),
      answeredQuestions: new Set<string>(),
    };
  });

  const proposedSupersedesMap = new Map<string, ProposedSupersede>();
  for (const precedent of precedentEntries) {
    for (const rule of artifactRules) {
      if (statementsConflict(precedent.body, rule.text)) {
        if (!proposedSupersedesMap.has(precedent.unit.reference)) {
          proposedSupersedesMap.set(precedent.unit.reference, {
            reference: precedent.unit.reference,
            title: precedent.unit.title,
            conflictSummary: `Artifact rule conflicts with ${precedent.unit.state?.state ?? 'settled'} precedent "${precedent.unit.title}".`,
            artifactEvidence: rule.source,
          });
        }
      }
    }
  }

  const testAssertions = parseTestAssertions(context.testFiles);

  const surviving: CandidateQuestion[] = [];
  const pruned: PrunedCandidate[] = [];
  const seenSurviving: { readonly id: string; readonly lens: string; readonly tokens: ReadonlySet<string> }[] = [];

  for (const candidate of candidates) {
    const coreTokens = candidateCoreTokens(candidate);
    const topicTokens = candidateTopicTokens(candidate);

    const matchingPrecedent = precedentEntries.find(
      (p) => !proposedSupersedesMap.has(p.unit.reference) && hasExplicitResolutionMatch(candidate, coreTokens, p.body, p.tokens),
    );
    if (matchingPrecedent) {
      matchingPrecedent.answeredQuestions.add(candidate.question);
      pruned.push({
        id: candidate.id,
        lens: candidate.lens,
        question: candidate.question,
        reason: 'settled-precedent',
        evidence: matchingPrecedent.unit.reference,
      });
      continue;
    }

    const matchingArtifactRule = artifactRules.find((rule) =>
      hasExplicitResolutionMatch(candidate, coreTokens, rule.text, rule.tokens),
    );
    if (matchingArtifactRule) {
      pruned.push({
        id: candidate.id,
        lens: candidate.lens,
        question: candidate.question,
        reason: 'explicit-in-artifact',
        evidence: matchingArtifactRule.source,
      });
      continue;
    }

    const matchingTest = testAssertions.find((test) => {
      const overlap = tokenOverlapCount(topicTokens, test.tokens);
      const coverage = overlap / Math.max(1, Math.min(topicTokens.size, 6));
      if (overlap < 3 || coverage < 0.45) return false;
      const bodyTokens = tokenizeConcepts(test.body);
      const inputTokens = tokenizeConcepts(JSON.stringify(candidate.contrast.input));
      return inputTokens.size === 0 || tokenOverlapCount(inputTokens, bodyTokens) >= 1 || tokenOverlapCount(topicTokens, bodyTokens) >= 2;
    });
    if (matchingTest) {
      pruned.push({
        id: candidate.id,
        lens: candidate.lens,
        question: candidate.question,
        reason: 'existing-test-assertion',
        evidence: `${matchingTest.filePath}:${matchingTest.line} (${matchingTest.title})`,
      });
      continue;
    }

    const duplicateOf = seenSurviving.find(
      (prev) => prev.lens === candidate.lens && jaccardSimilarity(topicTokens, prev.tokens) >= 0.72,
    );
    if (duplicateOf) {
      pruned.push({
        id: candidate.id,
        lens: candidate.lens,
        question: candidate.question,
        reason: 'duplicate',
        evidence: `duplicate of ${duplicateOf.id}`,
      });
      continue;
    }

    seenSurviving.push({ id: candidate.id, lens: candidate.lens, tokens: topicTokens });
    surviving.push(candidate);
  }

  const settledPrecedents: SettledPrecedent[] = precedentEntries
    .filter((entry) => !proposedSupersedesMap.has(entry.unit.reference))
    .map((entry) => ({
      reference: entry.unit.reference,
      title: entry.unit.title,
      state: entry.unit.state?.state ?? 'settled',
      answeredQuestions: [...entry.answeredQuestions],
      summary: entry.body.slice(0, 240),
    }));

  return {
    surviving,
    pruned,
    settledPrecedents,
    proposedSupersedes: [...proposedSupersedesMap.values()],
  };
}
