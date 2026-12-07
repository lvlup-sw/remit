/**
 * Comparison of emitted decision and requirement tests against approved check tables.
 * Supports structured defineApprovedCheck descriptors, JSON descriptors, and version: 2 blocks.
 */
import { contentDigest } from '../../contract/capsule/capsule-digest.js';
import type { CapsuleScope, RemitCapsuleV1 } from '../../contract/capsule/remit-capsule.js';
import { createGitObserver } from '../../utils/git-observer.js';
import { canonicalCheckJson, CheckJsonValueSchema, type UnitKind } from '../../workflow/design-record/decision-check.js';
import type { CheckTableMismatch, SettlementClaim } from './adjudicate.js';
import type { VerificationRun } from './settlement-reads.js';
import type { ClaimedTree } from './settle-scope.js';

/** File extensions that testgen emitters and test suites can use. */
const EMITTED_EXTENSIONS = /\.(?:[cm]?ts|[cm]?js|cs)$/;

/** Maximum changed or declared test files read for one task's check tables. */
export const MAX_CHANGED_FILES = 64;

/** Maximum combined byte size read for one task's check tables. */
export const MAX_CHANGED_BYTES = 8 * 1024 * 1024;

const TYPESCRIPT_CASE = /const source = JSON\.parse\(("(?:[^"\\\n]|\\.)*")\)/g;
const CSHARP_CASE = /using var document = JsonDocument\.Parse\(("(?:[^"\\\n]|\\.)*")\)/g;
const TYPESCRIPT_PROPERTY = /version:\s*2,\s*propertyRef:\s*("(?:[^"\\\n]|\\.)*"),\s*method:/g;
const CSHARP_PROPERTY = /version\s*=\s*2,\s*propertyRef\s*=\s*("(?:[^"\\\n]|\\.)*"),\s*method\s*=/g;

type BoundKnowledge = NonNullable<NonNullable<RemitCapsuleV1['graph']['tasks'][number]['taskContext']>['boundKnowledge']>;
export type BoundTestgenRequest = NonNullable<BoundKnowledge['checks']>[number]['request'];

/** Normalized testgen check bound to a task for a decision or requirement. */
export interface BoundTestgenCheck {
  readonly unitKind: UnitKind;
  readonly decisionId: string;
  readonly request: BoundTestgenRequest;
}

/** Normalized test file check bound to a task for a decision or requirement. */
export interface BoundFileCheck {
  readonly unitKind: UnitKind;
  readonly decisionId: string;
  readonly path: string;
}

/** Return all deduplicated testgen checks bound to a capsule task. */
export function boundTestgenChecksOf(capsule: RemitCapsuleV1, taskId: string): BoundTestgenCheck[] {
  const bound = capsule.graph.tasks.find((node) => node.taskId === taskId)?.taskContext?.boundKnowledge;
  if (bound === undefined) return [];
  const results: BoundTestgenCheck[] = [];
  const seen = new Set<string>();
  const add = (unitKind: UnitKind, decisionId: string, request: BoundTestgenRequest): void => {
    const key = `${unitKind}\u0000${decisionId}\u0000${request.propertyRef}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ unitKind, decisionId, request });
  };
  for (const check of bound.checks ?? []) add('decision', check.decisionId, check.request);
  for (const check of bound.requirementChecks ?? []) {
    if (check.kind === 'testgen') add('requirement', check.requirementId, check.request);
  }
  for (const check of bound.unitChecks ?? []) {
    if (check.kind === 'testgen') add(check.unitKind, check.unitId, check.request);
  }
  return results;
}

/** Return all deduplicated file-path checks bound to a capsule task. */
export function boundFileChecksOf(capsule: RemitCapsuleV1, taskId: string): BoundFileCheck[] {
  const bound = capsule.graph.tasks.find((node) => node.taskId === taskId)?.taskContext?.boundKnowledge;
  if (bound === undefined) return [];
  const results: BoundFileCheck[] = [];
  const seen = new Set<string>();
  const add = (unitKind: UnitKind, decisionId: string, path: string): void => {
    const key = `${unitKind}\u0000${decisionId}\u0000${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ unitKind, decisionId, path });
  };
  for (const check of bound.fileChecks ?? []) add('decision', check.decisionId, check.path);
  for (const check of bound.requirementChecks ?? []) {
    if (check.kind === 'test') add('requirement', check.requirementId, check.path);
  }
  for (const check of bound.unitChecks ?? []) {
    if (check.kind === 'test') add(check.unitKind, check.unitId, check.path);
  }
  return results;
}

/** Skip whitespace and JS/TS comments starting at `pos`. */
function skipTrivia(source: string, pos: number): number {
  let index = pos;
  while (index < source.length) {
    const ch = source[index];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      index += 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    break;
  }
  return index;
}

/** Read a single-quoted, double-quoted, or uninterpolated template string literal. */
function readStringLiteral(source: string, start: number): { value: string; end: number } | undefined {
  const quote = source[start];
  if (quote !== '"' && quote !== '\'' && quote !== '`') return undefined;
  let index = start + 1;
  let out = '';
  while (index < source.length) {
    const ch = source.charAt(index);
    if (ch === quote) return { value: out, end: index + 1 };
    if (quote === '`' && ch === '$' && source[index + 1] === '{') return undefined;
    if (ch === '\\') {
      const next = source[index + 1];
      if (next === undefined) return undefined;
      index += 2;
      switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case '\\': out += '\\'; break;
        case '\'': out += '\''; break;
        case '"': out += '"'; break;
        case '`': out += '`'; break;
        case 'x': {
          const hex = source.slice(index, index + 2);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 2;
          break;
        }
        case 'u': {
          if (source[index] === '{') {
            const close = source.indexOf('}', index + 1);
            if (close === -1) return undefined;
            const hex = source.slice(index + 1, close);
            if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined;
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            index = close + 1;
          } else {
            const hex = source.slice(index, index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            index += 4;
          }
          break;
        }
        default: out += next; break;
      }
      continue;
    }
    out += ch;
    index += 1;
  }
  return undefined;
}

/** Parse a JS/JSON literal value (object, array, string, number, boolean, null) at `start`. */
function parseLiteralValue(source: string, start: number): { value: unknown; end: number } | undefined {
  const pos = skipTrivia(source, start);
  const ch = source[pos];
  if (ch === undefined) return undefined;
  if (ch === '"' || ch === '\'' || ch === '`') return readStringLiteral(source, pos);
  if (ch === '{') {
    const obj: Record<string, unknown> = {};
    let cur = skipTrivia(source, pos + 1);
    while (cur < source.length && source[cur] !== '}') {
      let key: string;
      const keyCh = source[cur];
      if (keyCh === '"' || keyCh === '\'' || keyCh === '`') {
        const str = readStringLiteral(source, cur);
        if (!str) return undefined;
        key = str.value;
        cur = str.end;
      } else {
        const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(cur));
        if (!ident) return undefined;
        key = ident[0];
        cur += ident[0].length;
      }
      cur = skipTrivia(source, cur);
      if (source[cur] !== ':') return undefined;
      const val = parseLiteralValue(source, cur + 1);
      if (!val) return undefined;
      if (key !== '__proto__') obj[key] = val.value;
      cur = skipTrivia(source, val.end);
      if (source[cur] === ',') {
        cur = skipTrivia(source, cur + 1);
      } else if (source[cur] !== '}') {
        return undefined;
      }
    }
    if (source[cur] !== '}') return undefined;
    return { value: obj, end: cur + 1 };
  }
  if (ch === '[') {
    const arr: unknown[] = [];
    let cur = skipTrivia(source, pos + 1);
    while (cur < source.length && source[cur] !== ']') {
      const elem = parseLiteralValue(source, cur);
      if (!elem) return undefined;
      arr.push(elem.value);
      cur = skipTrivia(source, elem.end);
      if (source[cur] === ',') {
        cur = skipTrivia(source, cur + 1);
      } else if (source[cur] !== ']') {
        return undefined;
      }
    }
    if (source[cur] !== ']') return undefined;
    return { value: arr, end: cur + 1 };
  }
  if (source.startsWith('true', pos) && !/[A-Za-z0-9_$]/.test(source[pos + 4] ?? '')) return { value: true, end: pos + 4 };
  if (source.startsWith('false', pos) && !/[A-Za-z0-9_$]/.test(source[pos + 5] ?? '')) return { value: false, end: pos + 5 };
  if (source.startsWith('null', pos) && !/[A-Za-z0-9_$]/.test(source[pos + 4] ?? '')) return { value: null, end: pos + 4 };
  const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(pos));
  if (numMatch) {
    const parsed = Number(numMatch[0]);
    if (!Number.isFinite(parsed)) return undefined;
    return { value: parsed, end: pos + numMatch[0].length };
  }
  return undefined;
}

/** Find the matching closing delimiter for `openChar` at `openPos`. */
function findMatchingDelimiter(source: string, openPos: number, openChar: '{' | '(' | '<', closeChar: '}' | ')' | '>'): number | undefined {
  if (source[openPos] !== openChar) return undefined;
  let depth = 0;
  let index = openPos;
  while (index < source.length) {
    const ch = source.charAt(index);
    if (ch === '"' || ch === '\'' || ch === '`') {
      const str = readStringLiteral(source, index);
      index = str ? str.end : index + 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index + 2);
      index = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
    index += 1;
  }
  return undefined;
}

/** Canonicalize an array of raw JSON case values, throwing if any case fails schema validation. */
function canonicalizeCases(rawCases: readonly unknown[]): string[] {
  return rawCases.map((entry) => canonicalCheckJson(CheckJsonValueSchema.parse(entry)));
}

/** Skip comments and string literals to find top-level `defineApprovedCheck` call argument starts. */
function findApprovedCheckCallOpenParens(source: string): number[] {
  const parens: number[] = [];
  let index = 0;
  const len = source.length;
  const isIdentChar = (ch: string | undefined): boolean =>
    ch !== undefined && /[A-Za-z0-9_$]/.test(ch);

  while (index < len) {
    const ch = source[index];
    if (ch === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index + 2);
      index = end === -1 ? len : end + 1;
      continue;
    }
    if (ch === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      index += 1;
      while (index < len) {
        if (source[index] === '\\') {
          index += 2;
          continue;
        }
        if (source[index] === quote) {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (
      source.startsWith('defineApprovedCheck', index) &&
      !isIdentChar(source[index - 1]) &&
      !isIdentChar(source[index + 'defineApprovedCheck'.length])
    ) {
      let cursor = skipTrivia(source, index + 'defineApprovedCheck'.length);
      if (source[cursor] === '<') {
        const closeAngle = findMatchingDelimiter(source, cursor, '<', '>');
        if (closeAngle !== undefined) {
          cursor = skipTrivia(source, closeAngle + 1);
        }
      }
      if (source[cursor] === '(') {
        parens.push(cursor);
        index = cursor + 1;
        continue;
      }
    }
    index += 1;
  }
  return parens;
}

/** Extract structured check occurrences from defineApprovedCheck calls and JSON descriptors. */
function structuredDescriptorOccurrences(source: string, propertyRef: string): string[][] {
  const occurrences: string[][] = [];
  const callRanges: { start: number; end: number }[] = [];

  for (const openParen of findApprovedCheckCallOpenParens(source)) {
    const argStart = skipTrivia(source, openParen + 1);
    if (source[argStart] !== '{') continue;
    const parsed = parseLiteralValue(source, argStart);
    if (!parsed || typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) continue;
    callRanges.push({ start: argStart, end: parsed.end });
    const record = Object.fromEntries(Object.entries(parsed.value));
    if (record.propertyRef === propertyRef && Array.isArray(record.cases)) {
      occurrences.push(canonicalizeCases(record.cases));
    }
  }

  for (const match of source.matchAll(/(?:\/\/\s*@remit-check\s+([^\n]+)|\/\*\s*@remit-check\s+([\s\S]*?)\*\/)/g)) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!raw.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('The @remit-check descriptor contains invalid JSON.');
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = Object.fromEntries(Object.entries(parsed));
      if (record.propertyRef === propertyRef && Array.isArray(record.cases)) {
        occurrences.push(canonicalizeCases(record.cases));
      }
    }
  }

  for (const match of source.matchAll(/\{\s*"?contractVersion"?\s*:\s*2\s*,/g)) {
    const pos = match.index;
    if (callRanges.some((range) => pos >= range.start && pos < range.end)) continue;
    const parsed = parseLiteralValue(source, pos);
    if (!parsed || typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) continue;
    const record = Object.fromEntries(Object.entries(parsed.value));
    if (record.propertyRef === propertyRef && Array.isArray(record.cases)) {
      occurrences.push(canonicalizeCases(record.cases));
    }
  }

  return occurrences;
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly name?: string;
}

/** Find top-level or nested call spans like `describe(...)`, `it(...)`, or `function foo(...) { ... }`. */
function findCallSpans(source: string, pattern: RegExp): Span[] {
  const spans: Span[] = [];
  for (const match of source.matchAll(pattern)) {
    const openParen = source.indexOf('(', match.index);
    if (openParen === -1) continue;
    const closeParen = findMatchingDelimiter(source, openParen, '(', ')');
    if (closeParen === undefined) continue;
    spans.push({ start: match.index, end: closeParen + 1 });
  }
  return spans;
}

/** Find brace-delimited declarations matching `pattern` (functions or C# classes). */
function findNamedBraceSpans(source: string, pattern: RegExp): Span[] {
  const spans: Span[] = [];
  for (const match of source.matchAll(pattern)) {
    let searchFrom = match.index;
    const parenIdx = source.indexOf('(', match.index);
    const braceBeforeParen = source.indexOf('{', match.index);
    if (parenIdx !== -1 && (braceBeforeParen === -1 || parenIdx < braceBeforeParen)) {
      const closeParen = findMatchingDelimiter(source, parenIdx, '(', ')');
      if (closeParen !== undefined) {
        searchFrom = closeParen + 1;
      }
    }
    const openBrace = source.indexOf('{', searchFrom);
    if (openBrace === -1) continue;
    const closeBrace = findMatchingDelimiter(source, openBrace, '{', '}');
    if (closeBrace === undefined) continue;
    spans.push({ start: match.index, end: closeBrace + 1, ...(match[1] === undefined ? {} : { name: match[1] }) });
  }
  return spans;
}

function enclosingSpan(spans: readonly Span[], pos: number): Span | undefined {
  let best: Span | undefined;
  for (const span of spans) {
    if (pos >= span.start && pos < span.end) {
      if (best === undefined || span.end - span.start < best.end - best.start) best = span;
    }
  }
  return best;
}

function parseVersion2Cases(section: string, pattern: RegExp): string[] {
  const cases: string[] = [];
  for (const match of section.matchAll(pattern)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const text: unknown = JSON.parse(raw);
    if (typeof text !== 'string') throw new Error('The emitted case literal must contain JSON text.');
    cases.push(canonicalCheckJson(CheckJsonValueSchema.parse(JSON.parse(text))));
  }
  return cases;
}

/** Extract emitted `version: 2, propertyRef: ...` occurrences with accurate multi-property scoping. */
function version2PropertyOccurrences(path: string, source: string, propertyRef: string): string[][] {
  const csharp = path.endsWith('.cs');
  const properties = [...source.matchAll(csharp ? CSHARP_PROPERTY : TYPESCRIPT_PROPERTY)];
  if (properties.length === 0) return [];

  const fnSpans = csharp
    ? findNamedBraceSpans(source, /(?:private|internal|public)?\s*(?:static\s+)?(?:sealed\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/g)
    : findNamedBraceSpans(source, /(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g);
  const outerSpans = csharp
    ? findNamedBraceSpans(source, /public\s+(?:sealed\s+)?class\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/g)
    : findCallSpans(source, /\b(?:describe|suite)(?:\.(?:only|skip))?\s*\(/g);
  const testSpans = csharp
    ? findNamedBraceSpans(source, /\[Test\][\s\S]{0,200}?public\s+async\s+Task\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\)/g)
    : findCallSpans(source, /\b(?:it|test)(?:\.(?:only|skip))?\s*\(/g);

  const ownerNames = properties.map((prop) => enclosingSpan(fnSpans, prop.index)?.name);
  const nameCounts = new Map<string, number>();
  for (const name of ownerNames) {
    if (name !== undefined) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  const firstPropIndex = properties[0]?.index ?? 0;
  const lastPropIndex = properties[properties.length - 1]?.index ?? 0;
  const casesBeforeFirst = [...source.slice(0, firstPropIndex).matchAll(csharp ? CSHARP_CASE : TYPESCRIPT_CASE)].length > 0;
  const casesAfterLast = [...source.slice(lastPropIndex).matchAll(csharp ? CSHARP_CASE : TYPESCRIPT_CASE)].length > 0;

  const occurrences: string[][] = [];
  for (const [index, property] of properties.entries()) {
    const rawRef = property[1];
    if (rawRef === undefined) continue;
    let parsedRef: unknown;
    try {
      parsedRef = JSON.parse(rawRef);
    } catch {
      continue;
    }
    if (parsedRef !== propertyRef) continue;

    const ownerName = ownerNames[index];
    if (ownerName !== undefined && nameCounts.get(ownerName) === 1 && testSpans.length > 0) {
      const callRegex = csharp ? new RegExp(`\\b${ownerName}\\.RunCase\\s*\\(`) : new RegExp(`\\b${ownerName}\\s*\\(`);
      const matchingTests = testSpans.filter((span) => callRegex.test(source.slice(span.start, span.end)));
      if (matchingTests.length > 0) {
        const collected = matchingTests.flatMap((span) =>
          parseVersion2Cases(source.slice(span.start, span.end), csharp ? CSHARP_CASE : TYPESCRIPT_CASE),
        );
        if (collected.length > 0) {
          occurrences.push(collected);
          continue;
        }
      }
    }

    const outer = enclosingSpan(outerSpans, property.index);
    if (outer !== undefined) {
      const innerProps = properties.filter((p) => p.index >= outer.start && p.index < outer.end);
      if (innerProps.length === 1) {
        const collected = parseVersion2Cases(source.slice(outer.start, outer.end), csharp ? CSHARP_CASE : TYPESCRIPT_CASE);
        if (collected.length > 0) {
          occurrences.push(collected);
          continue;
        }
      }
    }

    const section = csharp || (casesBeforeFirst && !casesAfterLast)
      ? source.slice(properties[index - 1]?.index ?? 0, property.index)
      : source.slice(property.index, properties[index + 1]?.index);
    const collected = parseVersion2Cases(section, csharp ? CSHARP_CASE : TYPESCRIPT_CASE);
    if (collected.length > 0) occurrences.push(collected);
  }
  return occurrences;
}

/**
 * Extract the canonical check cases for `propertyRef` from an emitted or structured test file.
 * Throws if a case fails to parse or if duplicate blocks for `propertyRef` disagree on case digests.
 */
function emittedCheckCases(path: string, source: string, propertyRef: string): string[] | undefined {
  const structured = path.endsWith('.cs') ? [] : structuredDescriptorOccurrences(source, propertyRef);
  const emittedV2 = version2PropertyOccurrences(path, source, propertyRef);
  const all = [...structured, ...emittedV2];
  const first = all[0];
  if (first === undefined) return undefined;
  const firstDigest = checkCasesDigest(first);
  for (let i = 1; i < all.length; i += 1) {
    const nextCases = all[i];
    if (nextCases !== undefined && checkCasesDigest(nextCases) !== firstDigest) {
      throw new Error(`Conflicting check tables for ${propertyRef} in ${path}.`);
    }
  }
  return first;
}

/** Paths changed by one task and its declared tests, in stable read order. */
export function taskCheckPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>,
  testFiles: readonly string[] | undefined): string[] {
  const declared = new Set(testFiles);
  return [...after].filter(([path, oid]) => EMITTED_EXTENSIONS.test(path) && (declared.has(path) || before.get(path) !== oid))
    .map(([path]) => path).sort();
}

/** Content digest of canonical case texts for check table comparison. */
export function checkCasesDigest(cases: readonly string[]): string {
  return contentDigest(cases);
}

/**
 * Compare bound check tables against emitted or structured test files.
 * Returns per-check mismatches and matching file paths by check identifier.
 */
export function compareCheckTables(
  checks: readonly { readonly decisionId: string; readonly request: BoundTestgenRequest; readonly unitKind?: UnitKind }[],
  files: ReadonlyMap<string, string>,
): { mismatches: CheckTableMismatch[]; paths: Map<string, string[]> } {
  const paths = new Map<string, string[]>();
  const mismatches: CheckTableMismatch[] = [];
  for (const { decisionId, request, unitKind = 'decision' } of checks) {
    const label = unitKind === 'requirement' ? 'requirement' : 'decision';
    const approved = checkCasesDigest(request.cases.map(canonicalCheckJson));
    const matching: string[] = [];
    paths.set(decisionId, matching);
    for (const [path, text] of files) {
      let emitted: string[] | undefined;
      try { emitted = emittedCheckCases(path, text, request.propertyRef); }
      catch (error) {
        matching.push(path);
        const detail = error instanceof Error && error.message.startsWith('Conflicting check tables')
          ? 'holds conflicting check tables for the same propertyRef'
          : 'holds a case that does not parse';
        mismatches.push({ decisionId, message: `the emitted test ${path} of ${label} ${JSON.stringify(decisionId)} ` +
          `${detail}, so its check does not count` });
        continue;
      }
      if (emitted === undefined) continue;
      matching.push(path);
      if (checkCasesDigest(emitted) === approved) continue;
      mismatches.push({ decisionId, message: `the emitted test ${path} of ${label} ${JSON.stringify(decisionId)} ` +
        `holds ${emitted.length} case(s) that differ from the ${request.cases.length} approved case(s), so its check does not count` });
    }
    if (matching.length === 0) {
      mismatches.push({ decisionId, message: `No emitted test for ${label} ${JSON.stringify(decisionId)} names ${request.propertyRef}.` });
    }
  }
  return { mismatches, paths };
}

/** Build mismatches for every bound check when a task tree cannot be read. */
function unreadable(checks: readonly BoundTestgenCheck[], reason: string): CheckTableMismatch[] {
  return checks.map(({ decisionId, unitKind }) => {
    const label = unitKind === 'requirement' ? 'requirement' : 'decision';
    return { decisionId,
      message: `settle cannot read the emitted test of ${label} ${JSON.stringify(decisionId)}: ${reason}, so its check does not count` };
  });
}

/**
 * Observe and compare bound check tables for each completed claim once per settle call.
 */
export async function observeCheckTables(
  gitPath: string | undefined,
  capsule: RemitCapsuleV1,
  claims: readonly SettlementClaim[],
  observations: ReadonlyMap<string, ClaimedTree>,
  runs: ReadonlyMap<string, VerificationRun>,
): Promise<ReadonlyMap<string, readonly CheckTableMismatch[]>> {
  const found = new Map<string, readonly CheckTableMismatch[]>();
  const scope: CapsuleScope | undefined = capsule.settlementContract.scope;
  const terms = capsule.settlementContract.taskVerification ?? {};
  let observer: Awaited<ReturnType<typeof createGitObserver>> | undefined;
  for (const claim of claims) {
    const checks = boundTestgenChecksOf(capsule, claim.taskId);
    const observed = observations.get(claim.taskId)?.observed;
    const hasBlockers = capsule.graph.dependencies.some(edge => edge.to === claim.taskId);
    const run = runs.get(claim.taskId);
    if (run && (run.kind !== 'ran' || run.outcome.kind !== 'verified')) continue;
    let base = hasBlockers ? claim.fields.forkCommit : terms[claim.taskId]?.baseCommit;
    let head = observed?.kind === 'tree' ? observed.head : undefined;
    if (run) {
      base = run.coordinate?.diffBaseCommit;
      head = run.coordinate?.observedHeadCommit;
    }
    if (claim.status !== undefined || checks.length === 0 || found.has(claim.taskId)) continue;
    if (scope === undefined || typeof base !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base) || head === undefined || gitPath === undefined) {
      found.set(claim.taskId, unreadable(checks, 'the claimed tree has no observed head'));
      continue;
    }
    const at = { checkout: scope.checkout, repository: scope.repository };
    try { observer ??= await createGitObserver(gitPath); }
    catch (error) { found.set(claim.taskId, unreadable(checks, error instanceof Error ? error.message : String(error))); continue; }
    const before = await observer.treePaths(at, base);
    const after = await observer.treePaths(at, head);
    if (before.kind !== 'observed' || after.kind !== 'observed') {
      found.set(claim.taskId, unreadable(checks, before.kind === 'refused' ? before.reason : after.kind === 'refused' ? after.reason : 'no tree'));
      continue;
    }
    const changed = taskCheckPaths(before.value, after.value,
      capsule.graph.tasks.find(task => task.taskId === claim.taskId)?.taskContext?.testFiles);
    if (changed.length > MAX_CHANGED_FILES) {
      found.set(claim.taskId, unreadable(checks, `the task changed ${changed.length} source files, over the limit of ${MAX_CHANGED_FILES}`));
      continue;
    }
    const read = await observer.treeFiles(at, head, changed, MAX_CHANGED_BYTES);
    if (read.kind !== 'observed') {
      found.set(claim.taskId, unreadable(checks, read.reason));
      continue;
    }
    const files = new Map([...read.value].map(([path, { bytes }]) => [path, bytes.toString('utf8')]));
    found.set(claim.taskId, compareCheckTables(checks, files).mismatches);
  }
  return found;
}
