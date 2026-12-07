/**
 * Deterministic dual-polarity oracle perturbation and base failure classification.
 * Mutates expected values within CheckDomain bounds to detect vacuous test bindings.
 */
import type { BaseFailureKind, PerturbationSummary } from '../../contract/verification/decision-run.js';
import {
  canonicalCheckJson,
  CheckJsonValueSchema,
  type CheckDomain,
  type CheckJsonValue,
} from '../../workflow/design-record/decision-check.js';

/** Domain input accepted by perturbation: a raw expected domain, a pair, or a wrapped record domain. */
export type PerturbationDomainInput =
  | CheckDomain
  | { readonly input: CheckDomain; readonly expected: CheckDomain };

/** One deterministic counterfactual perturbation generated for an approved check row. */
export interface PerturbedCheckCase {
  readonly caseIndex: number;
  readonly originalExpected: CheckJsonValue;
  readonly perturbedExpected: CheckJsonValue;
  readonly caseValue: CheckJsonValue;
  readonly strategy: 'domain-mutation' | 'cross-row-swap' | 'fallback-mutation';
}

function isPlainRecord(value: unknown): value is Record<string, CheckJsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Extract the expected-value domain from a CheckDomain pair, wrapped record domain, or bare CheckDomain. */
export function resolveExpectedDomain(domain: PerturbationDomainInput): CheckDomain {
  if ('kind' in domain) {
    if (domain.kind === 'record' && 'expected' in domain.fields && domain.fields.expected !== undefined) {
      return domain.fields.expected;
    }
    return domain;
  }
  return domain.expected;
}

/** Return one deterministic in-domain value for a CheckDomain, used for nullable/array expansions. */
function representativeValue(domain: CheckDomain): CheckJsonValue {
  switch (domain.kind) {
    case 'boolean':
      return false;
    case 'integer':
      return domain.min;
    case 'number':
      return Object.is(domain.min, -0) ? 0 : domain.min;
    case 'string': {
      const char = domain.alphabet[0] ?? 'a';
      return char.repeat(domain.minLength);
    }
    case 'enum':
      return domain.values[0] ?? '';
    case 'nullable':
      return null;
    case 'array':
      return Array.from({ length: domain.minLength }, () => representativeValue(domain.element));
    case 'record': {
      const out: Record<string, CheckJsonValue> = {};
      for (const key of Object.keys(domain.fields).sort()) {
        const field = domain.fields[key];
        if (field !== undefined) out[key] = representativeValue(field);
      }
      return out;
    }
  }
}

/** Attempt an in-domain mutation of one expected value, or return undefined if the domain is a singleton. */
function mutateInDomain(domain: CheckDomain, value: CheckJsonValue): CheckJsonValue | undefined {
  switch (domain.kind) {
    case 'boolean':
      return typeof value === 'boolean' ? !value : false;
    case 'integer': {
      if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isInteger(value))) return undefined;
      let parsed: bigint;
      let min: bigint;
      let max: bigint;
      try {
        parsed = BigInt(value);
        min = BigInt(domain.min);
        max = BigInt(domain.max);
      } catch {
        return undefined;
      }
      const next = parsed + 1n <= max ? parsed + 1n : parsed - 1n >= min ? parsed - 1n : undefined;
      if (next === undefined) return undefined;
      if (typeof value === 'number' && Number.isSafeInteger(Number(next))) return Number(next);
      return next.toString();
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
      const up = value + 1;
      if (up <= domain.max && up !== value) return up;
      const down = value - 1;
      if (down >= domain.min && down !== value) return down;
      if (domain.max > value) {
        const midUp = value + (domain.max - value) / 2;
        if (midUp !== value && Number.isFinite(midUp)) return midUp;
      }
      if (domain.min < value) {
        const midDown = value - (value - domain.min) / 2;
        if (midDown !== value && Number.isFinite(midDown)) return midDown;
      }
      return undefined;
    }
    case 'enum': {
      if (domain.values.length < 2) return undefined;
      const index = typeof value === 'string' ? domain.values.indexOf(value) : -1;
      const candidate = domain.values[(index + 1) % domain.values.length];
      return candidate !== value ? candidate : undefined;
    }
    case 'string': {
      if (typeof value !== 'string') return undefined;
      const chars = Array.from(domain.alphabet);
      if (value.length + 1 <= domain.maxLength && chars.length > 0) {
        for (const ch of chars) {
          const appended: string = `${value}${ch}`;
          if (appended !== value) return appended;
        }
      }
      const codePoints = Array.from(value);
      if (codePoints.length - 1 >= domain.minLength && codePoints.length > 0) {
        return codePoints.slice(0, -1).join('');
      }
      if (value.length > 0 && chars.length > 1) {
        const list = Array.from(value);
        const last = list[list.length - 1];
        const nextChar = chars.find((ch) => ch !== last);
        if (nextChar !== undefined) {
          list[list.length - 1] = nextChar;
          return list.join('');
        }
      }
      return undefined;
    }
    case 'nullable': {
      if (value === null) {
        return representativeValue(domain.value);
      }
      return mutateInDomain(domain.value, value) ?? null;
    }
    case 'array': {
      if (!Array.isArray(value)) return undefined;
      if (value.length + 1 <= domain.maxLength) {
        return [...value, representativeValue(domain.element)];
      }
      const codePoints = Array.from(value);
      if (codePoints.length - 1 >= domain.minLength && codePoints.length > 0) {
        return codePoints.slice(0, -1).join('');
      }
      if (value.length > 0) {
        const parsedFirst = CheckJsonValueSchema.safeParse(value[0]);
        if (parsedFirst.success) {
          const mutatedFirst = mutateInDomain(domain.element, parsedFirst.data);
          if (mutatedFirst !== undefined) return [mutatedFirst, ...value.slice(1)];
        }
      }
      return undefined;
    }
    case 'record': {
      if (!isPlainRecord(value)) return undefined;
      for (const key of Object.keys(domain.fields).sort()) {
        const fieldDomain = domain.fields[key];
        if (fieldDomain === undefined) continue;
        const current = Object.prototype.hasOwnProperty.call(value, key) ? value[key] : representativeValue(fieldDomain);
        if (current === undefined) continue;
        const mutated = mutateInDomain(fieldDomain, current);
        if (mutated !== undefined && canonicalCheckJson(mutated) !== canonicalCheckJson(current)) {
          return { ...value, [key]: mutated };
        }
      }
      return undefined;
    }
  }
}

/** Deterministic out-of-domain fallback mutation guaranteed to differ canonically from original. */
function fallbackMutate(original: CheckJsonValue): CheckJsonValue {
  const originalCanon = canonicalCheckJson(original);
  let candidate: CheckJsonValue;
  if (typeof original === 'boolean') candidate = !original;
  else if (typeof original === 'number') {
    if (!Number.isFinite(original)) candidate = 0;
    else candidate = original + 1 !== original ? original + 1 : original === 0 ? 1 : 0;
  } else if (typeof original === 'string') candidate = `${original}_perturbed`;
  else if (original === null) candidate = '__perturbed__';
  else if (Array.isArray(original)) candidate = [...original, '__perturbed__'];
  else {
    const prev = (original as Readonly<Record<string, CheckJsonValue>>)['__remit_perturbed__'];
    candidate = { ...original, __remit_perturbed__: prev === true ? false : true };
  }
  if (canonicalCheckJson(candidate) !== originalCanon) return candidate;
  return originalCanon === '"__remit_perturbed_fallback__"'
    ? '__remit_perturbed_fallback_alt__'
    : '__remit_perturbed_fallback__';
}

/**
 * Generate one deterministic counterfactual expected value per approved case row.
 * Uses in-domain mutations first, then cross-row swaps, then fallback mutations.
 */
export function perturbCheckCases(
  domain: PerturbationDomainInput,
  cases: readonly CheckJsonValue[],
): PerturbedCheckCase[] {
  const hasExpectedTrue: true = true;
  const hasExpectedFalse: false = false;
  const expectedDomain = resolveExpectedDomain(domain);
  const extracted = cases.map((row) => {
    if (isPlainRecord(row)) {
      const expectedField = row['expected'];
      if (expectedField !== undefined) {
        return { hasExpectedKey: hasExpectedTrue, expected: expectedField, row };
      }
    }
    return { hasExpectedKey: hasExpectedFalse, expected: row, row };
  });

  return extracted.map((entry, caseIndex) => {
    const originalCanon = canonicalCheckJson(entry.expected);
    let perturbedExpected = mutateInDomain(expectedDomain, entry.expected);
    let strategy: PerturbedCheckCase['strategy'] = 'domain-mutation';

    if (perturbedExpected === undefined || canonicalCheckJson(perturbedExpected) === originalCanon) {
      const swap = extracted.find(
        (candidate, otherIndex) => otherIndex !== caseIndex && canonicalCheckJson(candidate.expected) !== originalCanon,
      );
      if (swap !== undefined) {
        perturbedExpected = swap.expected;
        strategy = 'cross-row-swap';
      } else {
        perturbedExpected = fallbackMutate(entry.expected);
        strategy = 'fallback-mutation';
      }
    }

    const caseValue: CheckJsonValue = entry.hasExpectedKey
      ? { ...entry.row, expected: perturbedExpected }
      : perturbedExpected;

    return {
      caseIndex,
      originalExpected: entry.expected,
      perturbedExpected,
      caseValue,
      strategy,
    };
  });
}

const MISSING_TARGET_PATTERNS: readonly RegExp[] = [
  /ERR_MODULE_NOT_FOUND/,
  /MODULE_NOT_FOUND/,
  /Cannot find module\b/i,
  /Cannot find package\b/i,
  /Failed to load url\b/i,
  /ModuleNotFoundError/i,
  /NotImplementedException/,
  /\bNotImplemented\b/,
  /\bis not a function\b/i,
  /\bis not defined\b/i,
  /\bhas no exported member\b/i,
  /\bdoes not provide an export named\b/i,
  /\bENOENT\b/,
  /\bTS2307\b/,
  /\bCS0246\b/,
  /\bCS0103\b/,
  /\bCS0117\b/,
];

const ASSERTION_FAILED_PATTERNS: readonly RegExp[] = [
  /AssertionError/,
  /ERR_ASSERTION/,
  /AssertionFailed/,
  /Assert\.That/,
  /\bexpected\b/i,
  /oracle returned false/i,
  /\btoBe\b/,
  /\btoEqual\b/,
  /\btoStrictEqual\b/,
];

/**
 * Classify a non-zero base run output into missing-target, assertion-failed, or runner-error.
 * Returns undefined when the process exited cleanly with code zero.
 */
export function classifyBaseFailure(output: string, exitCode?: number): BaseFailureKind | undefined {
  if (exitCode === 0) return undefined;
  if (MISSING_TARGET_PATTERNS.some((pattern) => pattern.test(output))) {
    return 'missing-target';
  }
  if (ASSERTION_FAILED_PATTERNS.some((pattern) => pattern.test(output))) {
    return 'assertion-failed';
  }
  return 'runner-error';
}

/** Build a PerturbationSummary from total and killed perturbation counts. */
export function perturbationSummary(totalCases: number, killedCases: number): PerturbationSummary {
  const safeTotal = Math.max(0, totalCases);
  const safeKilled = Math.max(0, Math.min(safeTotal, killedCases));
  return {
    totalCases: safeTotal,
    killedCases: safeKilled,
    passed: safeTotal === 0 || safeKilled === safeTotal,
  };
}
