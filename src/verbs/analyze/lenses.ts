/**
 * Four orthogonal specification lenses for `analyze-design`.
 * Extracts deterministic structural candidates across Markdown prose, HTML/CSS mockups,
 * TypeScript signatures, and optional bounded model sampling.
 */

import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { DesignUnitView } from '../../projections/views/design-units/read-schema.js';
import {
  LENS_CATEGORIES,
  type CandidateQuestion,
  type CheckJsonValue,
  type LensCategory,
  type SuggestedCheck,
} from './schemas.js';

/** Maximum tokens requested per lens during bounded model sampling. */
export const MODEL_SAMPLING_MAX_TOKENS = 1500;

/** Request payload sent to an optional bounded model sampling provider. */
export interface ModelSamplingRequest {
  readonly lens: LensCategory;
  readonly prompt: string;
  readonly maxTokens: number;
  readonly temperature: 0;
}

/** Candidate shape returned by an optional model sampling provider before normalization. */
export interface ModelSamplingCandidate {
  readonly lens?: LensCategory;
  readonly question: string;
  readonly default: string;
  readonly contrast: {
    readonly input: CheckJsonValue;
    readonly optionA: string;
    readonly optionB: string;
    readonly frame: string;
  };
  readonly appliesTo: readonly string[];
  readonly ambiguityProb?: number;
  readonly strictPrior?: number;
  readonly permissivePrior?: number;
  readonly blastRadius?: number;
  readonly suggestedCheck?: SuggestedCheck;
  readonly evidenceRefs?: readonly string[];
}

/** Optional bounded inference callback permitted only on pre-approval analysis. */
export interface ModelSamplingProvider {
  readonly name: string;
  sampleCandidates(request: ModelSamplingRequest): Promise<readonly ModelSamplingCandidate[]>;
}

/** Task metadata used to map extracted questions onto concrete tasks and blast radius. */
export interface TaskTarget {
  readonly id: string;
  readonly title?: string;
  readonly files: readonly string[];
  readonly testFiles: readonly string[];
  readonly riskTier?: 'low' | 'medium' | 'high';
}

/** Loaded source file content for static signature and boundary extraction. */
export interface SourceFileArtifact {
  readonly path: string;
  readonly content: string;
}

/** Loaded HTML or CSS mockup content for cross-artifact inspection. */
export interface MockupArtifact {
  readonly path: string;
  readonly content: string;
}

/** Complete input bundle passed through the four lenses and entailment pruner. */
export interface AnalysisContext {
  readonly markdown: string;
  readonly artifactPath?: string;
  readonly mockups: readonly MockupArtifact[];
  readonly sourceFiles: readonly SourceFileArtifact[];
  readonly testFiles: readonly SourceFileArtifact[];
  readonly precedentUnits: readonly DesignUnitView[];
  readonly tasks: readonly TaskTarget[];
  readonly scope: readonly string[];
}

/** Output of multi-lens extraction before entailment pruning and ranking. */
export interface LensExtractionResult {
  readonly candidates: readonly CandidateQuestion[];
  readonly modelUsed: boolean;
  readonly warnings: readonly string[];
}

/** Parsed section of the Markdown design artifact. */
export interface ParsedMarkdownSection {
  readonly heading: string;
  readonly slug: string;
  readonly body: string;
  readonly normativeLines: readonly string[];
}

/** Parsed plan decision embedded inside a `remit-plan` fence. */
export interface ParsedPlanDecision {
  readonly id: string;
  readonly question: string;
  readonly default: string;
  readonly status?: string;
  readonly answer?: string;
  readonly appliesTo: readonly string[];
}

/** Structured summary parsed from the Markdown design document. */
export interface ParsedMarkdownArtifact {
  readonly sections: readonly ParsedMarkdownSection[];
  readonly tasks: readonly TaskTarget[];
  readonly decisions: readonly ParsedPlanDecision[];
  readonly mentionedPaths: readonly string[];
  readonly mentionedUiStates: readonly string[];
}

/** Interactive control or form field parsed from an HTML mockup. */
export interface HtmlControl {
  readonly tag: string;
  readonly name?: string;
  readonly id?: string;
  readonly type?: string;
  readonly required: boolean;
  readonly disabled: boolean;
  readonly label: string;
  readonly sourcePath: string;
}

/** Structured summary parsed from HTML/CSS mockups. */
export interface ParsedMockupSummary {
  readonly controls: readonly HtmlControl[];
  readonly uiStates: readonly string[];
  readonly cssTokens: readonly string[];
  readonly stateClasses: readonly string[];
  readonly hasMediaQuery: boolean;
}

/** Exported TypeScript interface field parsed without the compiler AST dependency. */
export interface TsFieldSignature {
  readonly name: string;
  readonly type: string;
  readonly optional: boolean;
}

/** Exported TypeScript signature extracted from a source file. */
export interface TsSymbolSignature {
  readonly kind: 'interface' | 'type' | 'function' | 'enum';
  readonly name: string;
  readonly filePath: string;
  readonly fields: readonly TsFieldSignature[];
  readonly unionVariants: readonly string[];
  readonly paramsText: string;
  readonly returnType: string;
}

/** Structured summary parsed from TypeScript source files. */
export interface ParsedSourceSummary {
  readonly symbols: readonly TsSymbolSignature[];
  readonly importsByFile: ReadonlyMap<string, readonly string[]>;
  readonly errorConventions: readonly ('envelope' | 'throw' | 'null-return')[];
  readonly ioSignals: readonly string[];
}

const KNOWN_UI_STATES: readonly string[] = [
  'loading',
  'empty',
  'error',
  'disabled',
  'offline',
  'stale',
  'pagination',
  'search',
  'filter',
  'sort',
  'modal',
  'delete',
  'export',
];

const NORMATIVE_LINE_RE =
  /\b(?:must|shall|always|never|required|reject|refuse|return|preserve|default\s+to|clamp|throw|at\s+least|at\s+most|exact(?:ly)?)\b|<=|>=|!==|===/i;

const HEDGE_RE = /\b(?:tbd|todo|maybe|perhaps|unclear|open\s+question|either|or\s+alternatively)\b|\?\s*$/i;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

function slugify(text: string): string {
  const slug = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length === 0 ? 'item' : slug.slice(0, 48);
}

/** Builds a deterministic short identifier from lens name and semantic key. */
function makeCandidateId(lens: LensCategory, key: string): string {
  const hash = createHash('sha256').update(`${lens}:${key}`).digest('hex').slice(0, 8);
  return `${lens}-${slugify(key)}-${hash}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value));
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function parsePlanFence(raw: string): { tasks: TaskTarget[]; decisions: ParsedPlanDecision[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = yaml.load(raw);
    } catch {
      return { tasks: [], decisions: [] };
    }
  }
  const doc = asRecord(parsed);
  if (!doc) return { tasks: [], decisions: [] };
  const tasks: TaskTarget[] = [];
  for (const entry of Array.isArray(doc['tasks']) ? doc['tasks'] : []) {
    const rec = asRecord(entry);
    if (!rec || typeof rec['id'] !== 'string' || rec['id'].trim().length === 0) continue;
    const riskRaw = rec['riskTier'];
    const riskTier = riskRaw === 'low' || riskRaw === 'medium' || riskRaw === 'high' ? riskRaw : undefined;
    tasks.push({
      id: rec['id'],
      ...(typeof rec['title'] === 'string' ? { title: rec['title'] } : {}),
      files: asStringArray(rec['files']),
      testFiles: asStringArray(rec['testFiles']),
      ...(riskTier !== undefined ? { riskTier } : {}),
    });
  }
  const decisions: ParsedPlanDecision[] = [];
  for (const entry of Array.isArray(doc['decisions']) ? doc['decisions'] : []) {
    const rec = asRecord(entry);
    if (!rec || typeof rec['id'] !== 'string' || typeof rec['question'] !== 'string' || typeof rec['default'] !== 'string') {
      continue;
    }
    decisions.push({
      id: rec['id'],
      question: rec['question'],
      default: rec['default'],
      ...(typeof rec['status'] === 'string' ? { status: rec['status'] } : {}),
      ...(typeof rec['answer'] === 'string' ? { answer: rec['answer'] } : {}),
      appliesTo: asStringArray(rec['appliesTo']),
    });
  }
  return { tasks, decisions };
}

function extractNormativeLines(body: string): string[] {
  const lines = body
    .split(/\r?\n|(?<=[.!])\s+/u)
    .map((line) => line.replace(/^[-*+]\s+/, '').trim())
    .filter((line) => line.length >= 12);
  return lines.filter((line) => NORMATIVE_LINE_RE.test(line) && !HEDGE_RE.test(line));
}

/** Extract prose text from non-code mdast nodes in `[startOffset, endOffset)` so fenced code examples never become artifact rules. */
function extractProseText(
  tree: ReturnType<typeof fromMarkdown>,
  markdown: string,
  rangeStart: number,
  rangeEnd: number,
): string {
  const parts: string[] = [];
  for (const node of tree.children) {
    if (node.type === 'code') continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    if (end <= rangeStart || start >= rangeEnd) continue;
    const sliceStart = Math.max(start, rangeStart);
    const sliceEnd = Math.min(end, rangeEnd);
    const chunk = markdown.slice(sliceStart, sliceEnd).trim();
    if (chunk.length > 0) parts.push(chunk);
  }
  return parts.join('\n');
}

/** Parses Markdown headings, normative rules, file paths, UI states, and `remit-plan` blocks. */
export function parseMarkdownArtifact(markdown: string): ParsedMarkdownArtifact {
  const tree = fromMarkdown(markdown);
  const headings: { start: number; end: number; title: string }[] = [];
  const tasks: TaskTarget[] = [];
  const decisions: ParsedPlanDecision[] = [];

  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    if (node.type === 'code' && (node.lang?.startsWith('remit-plan') ?? false)) {
      const plan = parsePlanFence(node.value);
      tasks.push(...plan.tasks);
      decisions.push(...plan.decisions);
    }
    if (node.type === 'heading') {
      const rawHeading = markdown.slice(start, end).replace(/^#{1,6}[ \t]+/, '').trim();
      headings.push({ start, end, title: rawHeading });
    }
  }

  const sections: ParsedMarkdownSection[] = [];
  if (headings.length === 0) {
    const prose = extractProseText(tree, markdown, 0, markdown.length);
    sections.push({
      heading: 'Document',
      slug: 'document',
      body: markdown.trim(),
      normativeLines: extractNormativeLines(prose),
    });
  } else {
    const firstStart = headings[0]!.start;
    const introBody = markdown.slice(0, firstStart).trim();
    if (introBody.length > 0) {
      const introProse = extractProseText(tree, markdown, 0, firstStart);
      sections.push({
        heading: 'Overview',
        slug: 'overview',
        body: introBody,
        normativeLines: extractNormativeLines(introProse),
      });
    }
    headings.forEach((heading, idx) => {
      const nextStart = headings[idx + 1]?.start ?? markdown.length;
      const body = markdown.slice(heading.end, nextStart).trim();
      const prose = extractProseText(tree, markdown, heading.end, nextStart);
      sections.push({
        heading: heading.title,
        slug: slugify(heading.title),
        body,
        normativeLines: extractNormativeLines(prose),
      });
    });
  }

  const pathMatches = markdown.match(/\b(?:src|tests|content|tools)\/[A-Za-z0-9._/-]+\.[a-z]{1,6}\b/g) ?? [];
  const mentionedPaths = [...new Set(pathMatches)];
  const lower = markdown.toLowerCase();
  const mentionedUiStates = KNOWN_UI_STATES.filter((state) => new RegExp(`\\b${state}\\b`, 'i').test(lower));

  return { sections, tasks, decisions, mentionedPaths, mentionedUiStates };
}

function readAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(attrs);
  return m?.[1] ?? m?.[2] ?? m?.[3];
}

function hasBoolAttr(attrs: string, name: string): boolean {
  return new RegExp(`(?:^|\\s)${name}(?:\\s*=|\\s|$)`, 'i').test(attrs);
}

/** Parses interactive controls, CSS tokens, and UI state markers from HTML/CSS mockups. */
export function parseHtmlMockup(mockups: readonly MockupArtifact[]): ParsedMockupSummary {
  const controls: HtmlControl[] = [];
  const uiStates = new Set<string>();
  const cssTokens = new Set<string>();
  const stateClasses = new Set<string>();
  let hasMediaQuery = false;

  for (const mockup of mockups) {
    const { content, path: sourcePath } = mockup;
    const tagRe = /<(button|input|select|textarea|form|table|a)\b([^>]*)>(?:([^<]{0,120})<\/\1>)?/gi;
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(content)) !== null) {
      const tag = (match[1] ?? '').toLowerCase();
      const attrs = match[2] ?? '';
      const innerText = (match[3] ?? '').replace(/\s+/g, ' ').trim();
      const name = readAttr(attrs, 'name');
      const id = readAttr(attrs, 'id');
      const type = readAttr(attrs, 'type');
      const label = innerText || readAttr(attrs, 'aria-label') || readAttr(attrs, 'placeholder') || name || id || tag;
      controls.push({
        tag,
        ...(name !== undefined ? { name } : {}),
        ...(id !== undefined ? { id } : {}),
        ...(type !== undefined ? { type } : {}),
        required: hasBoolAttr(attrs, 'required'),
        disabled: hasBoolAttr(attrs, 'disabled'),
        label,
        sourcePath,
      });
    }

    const tokenMatches = content.match(/--[a-z][a-z0-9-]{2,}/gi) ?? [];
    for (const token of tokenMatches) cssTokens.add(token);

    const stateClassMatches = content.match(/\.(?:is-[a-z0-9-]+|empty-state|loading-state|error-state|disabled-state)\b/gi) ?? [];
    for (const cls of stateClassMatches) stateClasses.add(cls);

    if (/@media\b/i.test(content)) hasMediaQuery = true;

    const lower = content.toLowerCase();
    for (const state of KNOWN_UI_STATES) {
      if (new RegExp(`(?:\\b${state}\\b|data-state\\s*=\\s*["']${state}|is-${state}|${state}-state)`, 'i').test(lower)) {
        uiStates.add(state);
      }
    }
  }

  return {
    controls,
    uiStates: [...uiStates],
    cssTokens: [...cssTokens],
    stateClasses: [...stateClasses],
    hasMediaQuery,
  };
}

function parseInterfaceFields(body: string): TsFieldSignature[] {
  const fields: TsFieldSignature[] = [];
  const lineRe = /^\s*(?:readonly\s+)?([A-Za-z_][A-Za-z0-9_]*)(\?)?\s*:\s*([^;\n]+);?/gm;
  let match: RegExpExecArray | null;
  while ((match = lineRe.exec(body)) !== null) {
    const name = match[1];
    const type = match[3]?.trim();
    if (!name || !type) continue;
    fields.push({ name, type, optional: match[2] === '?' });
  }
  return fields;
}

/** Parses exported TypeScript interfaces, type aliases, enums, functions, and error patterns. */
export function parseTypeScriptSignatures(sourceFiles: readonly SourceFileArtifact[]): ParsedSourceSummary {
  const symbols: TsSymbolSignature[] = [];
  const importsByFile = new Map<string, readonly string[]>();
  const errorConventions = new Set<'envelope' | 'throw' | 'null-return'>();
  const ioSignals = new Set<string>();

  for (const file of sourceFiles) {
    const { content, path: filePath } = file;

    const importMatches: string[] = [];
    const importRe = /from\s+['"]([^'"]+)['"]/g;
    let imp: RegExpExecArray | null;
    while ((imp = importRe.exec(content)) !== null) {
      if (imp[1]) importMatches.push(imp[1]);
    }
    importsByFile.set(filePath, importMatches);

    const ifaceRe = /export\s+interface\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{([^}]*)\}/g;
    let iface: RegExpExecArray | null;
    while ((iface = ifaceRe.exec(content)) !== null) {
      const name = iface[1];
      const body = iface[2] ?? '';
      if (!name) continue;
      symbols.push({
        kind: 'interface',
        name,
        filePath,
        fields: parseInterfaceFields(body),
        unionVariants: [],
        paramsText: '',
        returnType: '',
      });
    }

    const typeUnionRe = /export\s+type\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;\n]+);/g;
    let typ: RegExpExecArray | null;
    while ((typ = typeUnionRe.exec(content)) !== null) {
      const name = typ[1];
      const rhs = typ[2] ?? '';
      if (!name) continue;
      const variants = [...rhs.matchAll(/['"]([A-Za-z0-9_-]+)['"]/g)].map((m) => m[1]).filter((v): v is string => Boolean(v));
      symbols.push({
        kind: 'type',
        name,
        filePath,
        fields: [],
        unionVariants: variants,
        paramsText: '',
        returnType: rhs.trim(),
      });
    }

    const fnRe = /export\s+(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*(?::\s*([^\{;\n]+))?/g;
    let fn: RegExpExecArray | null;
    while ((fn = fnRe.exec(content)) !== null) {
      const name = fn[1];
      if (!name) continue;
      symbols.push({
        kind: 'function',
        name,
        filePath,
        fields: [],
        unionVariants: [],
        paramsText: (fn[2] ?? '').trim(),
        returnType: (fn[3] ?? '').trim(),
      });
    }

    if (/\bsuccess\s*:\s*false\b|\bToolResult\b|\bINVALID_INPUT\b/.test(content)) errorConventions.add('envelope');
    if (/\bthrow\s+new\s+[A-Za-z0-9_]*Error\b/.test(content)) errorConventions.add('throw');
    if (/\breturn\s+(?:null|undefined)\s*;/.test(content)) errorConventions.add('null-return');
    if (/\b(?:node:fs|fs\/promises|better-sqlite3|sqlite|fetch\(|spawnSync|execFile)\b/.test(content)) {
      ioSignals.add(filePath);
    }
  }

  return {
    symbols,
    importsByFile,
    errorConventions: [...errorConventions],
    ioSignals: [...ioSignals],
  };
}

function resolveTargets(
  keywords: readonly string[],
  context: AnalysisContext,
  fallbackTarget: string,
): string[] {
  const matched = new Set<string>();
  const lowerKeys = keywords.map((k) => k.toLowerCase());

  for (const task of context.tasks) {
    const haystack = `${task.id} ${task.title ?? ''} ${task.files.join(' ')}`.toLowerCase();
    if (lowerKeys.some((k) => k.length >= 3 && haystack.includes(k))) {
      matched.add(task.id);
    }
  }
  if (matched.size === 0) {
    for (const filePath of context.scope) {
      const lower = filePath.toLowerCase();
      if (lowerKeys.some((k) => k.length >= 3 && lower.includes(k))) {
        matched.add(filePath);
      }
    }
  }
  if (matched.size === 0 && context.tasks.length > 0 && context.tasks[0] !== undefined) {
    matched.add(context.tasks[0].id);
  }
  if (matched.size === 0 && context.scope.length > 0 && context.scope[0] !== undefined) {
    matched.add(context.scope[0]);
  }
  if (matched.size === 0) {
    matched.add(fallbackTarget);
  }
  return [...matched];
}

function computeBlastRadius(targets: readonly string[], context: AnalysisContext, baseWeight: number): number {
  let multiplier = 1 + Math.max(0, targets.length - 1) * 0.25;
  for (const target of targets) {
    const task = context.tasks.find((t) => t.id === target);
    if (task?.riskTier === 'high') multiplier += 0.6;
    else if (task?.riskTier === 'medium') multiplier += 0.25;
  }
  return Number((baseWeight * multiplier).toFixed(4));
}

function extractBoundaryCandidates(
  context: AnalysisContext,
  md: ParsedMarkdownArtifact,
  mockups: ParsedMockupSummary,
  sources: ParsedSourceSummary,
): CandidateQuestion[] {
  const out: CandidateQuestion[] = [];
  const fullText = `${context.markdown}\n${mockups.controls.map((c) => `${c.name ?? ''} ${c.type ?? ''} ${c.label}`).join(' ')}\n${sources.symbols.map((s) => `${s.name} ${s.paramsText} ${s.fields.map((f) => `${f.name}:${f.type}`).join(' ')}`).join(' ')}`;

  const hasCollection = /\b(?:items|list|results|rows|entries|records|array|table|collection)\b|\[\]|\bArray<|\breadonly\s+[A-Za-z0-9_]+\[\]/i.test(fullText);
  if (hasCollection) {
    const targets = resolveTargets(['list', 'items', 'table', 'collection', 'results'], context, 'collection-boundary');
    out.push({
      id: makeCandidateId('boundary', 'empty-collection-zero'),
      lens: 'boundary',
      question: 'When the input collection has 0 items, must the operation return an empty result or reject with a validation error?',
      default: 'Return an empty collection/empty state rather than throwing on length 0.',
      contrast: {
        input: { items: [], count: 0 },
        optionA: 'Return an empty result or render the empty state with count 0.',
        optionB: 'Reject empty input with INVALID_INPUT or an error state.',
        frame: 'Non-empty collections (>= 1 item) retain identical processing and ordering.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Verify length 0 and length 1 boundary behavior for collection inputs.',
        boundaryInputs: [{ items: [] }, { items: ['single'] }],
      },
      ambiguityProb: 0.72,
      strictPrior: 0.35,
      permissivePrior: 0.65,
      blastRadius: computeBlastRadius(targets, context, 1.4),
      evidenceRefs: md.mentionedPaths.slice(0, 2),
    });
  }

  const limitFieldMatch = /\b(limit|max|cap|budget|threshold|pageSize|quota|count|length|size)\b/i.exec(fullText);
  const explicitMaxMatch =
    /\b(?:maximum|max|cap|at most|up to|no more than)\s+(?:of\s+)?(\d+)\b/i.exec(fullText) ??
    /\b(?:maximum|max|cap)\s*[:=]\s*(\d+)\b/i.exec(fullText);
  if (limitFieldMatch || explicitMaxMatch) {
    const fieldName = limitFieldMatch?.[1] ?? 'limit';
    const boundVal = explicitMaxMatch?.[1] ? Number(explicitMaxMatch[1]) : undefined;
    const targets = resolveTargets([fieldName, 'limit', 'page', 'budget'], context, 'numeric-bound');
    out.push({
      id: makeCandidateId('boundary', `negative-or-zero-${fieldName}`),
      lens: 'boundary',
      question:
        boundVal === undefined
          ? `For ${fieldName} <= 0 (such as 0 or -1) and its unspecified upper bound, must invalid values reject with INVALID_INPUT or clamp?`
          : `For ${fieldName} <= 0 (such as 0 or -1) up to maximum ${boundVal}, must the boundary reject with INVALID_INPUT or clamp to a fallback default?`,
      default: `Reject ${fieldName} <= 0 with INVALID_INPUT instead of clamping silently.`,
      contrast: {
        input: { [fieldName]: -1 },
        optionA: `Reject ${fieldName} <= 0 with INVALID_INPUT.`,
        optionB: `Clamp ${fieldName} <= 0 to default 1 or treat as unbounded.`,
        frame:
          boundVal === undefined
            ? `Positive values within the valid range of ${fieldName} behave identically.`
            : `Positive values within [1, ${boundVal}] behave identically.`,
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary:
          boundVal === undefined
            ? `Test ${fieldName} at -1, 0, 1, and its upper bound.`
            : `Test ${fieldName} at -1, 0, 1, ${boundVal}, and ${boundVal + 1}.`,
        boundaryInputs:
          boundVal === undefined
            ? [{ [fieldName]: -1 }, { [fieldName]: 0 }, { [fieldName]: 1 }]
            : [{ [fieldName]: -1 }, { [fieldName]: 0 }, { [fieldName]: 1 }, { [fieldName]: boundVal + 1 }],
      },
      ambiguityProb: 0.78,
      strictPrior: 0.85,
      permissivePrior: 0.15,
      blastRadius: computeBlastRadius(targets, context, 1.6),
    });

    out.push({
      id: makeCandidateId('boundary', `exact-upper-bound-${fieldName}-${boundVal ?? 'unspecified'}`),
      lens: 'boundary',
      question:
        boundVal === undefined
          ? `What is the explicit upper bound for ${fieldName}, and how are values above it handled?`
          : `At the exact upper bound ${fieldName} = ${boundVal} vs ${boundVal + 1}, is ${boundVal} inclusive and how is ${boundVal + 1} handled?`,
      default:
        boundVal === undefined
          ? `Enforce an explicit upper bound for ${fieldName} and reject overflow with INVALID_INPUT.`
          : `Treat ${boundVal} as inclusive (<= ${boundVal}) and reject ${boundVal + 1} with INVALID_INPUT.`,
      contrast: {
        input: boundVal === undefined ? { [fieldName]: 'above-max' } : { [fieldName]: boundVal + 1 },
        optionA:
          boundVal === undefined
            ? `Enforce an explicit documented maximum for ${fieldName} and reject overflow with INVALID_INPUT.`
            : `Include ${boundVal} and reject ${boundVal + 1} with an explicit boundary error.`,
        optionB:
          boundVal === undefined
            ? `Leave ${fieldName} unbounded or clamp silently.`
            : `Truncate or clamp ${boundVal + 1} silently down to ${boundVal}.`,
        frame:
          boundVal === undefined
            ? `Values within the normal operating range of ${fieldName} behave identically.`
            : `Values strictly below ${boundVal} are unaffected.`,
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary:
          boundVal === undefined
            ? `Check explicit upper-bound enforcement for ${fieldName}.`
            : `Check off-by-one inclusivity at ${boundVal} and overflow at ${boundVal + 1}.`,
        boundaryInputs:
          boundVal === undefined
            ? [{ [fieldName]: 1 }]
            : [{ [fieldName]: boundVal }, { [fieldName]: boundVal + 1 }],
      },
      ambiguityProb: 0.74,
      strictPrior: 0.78,
      permissivePrior: 0.22,
      blastRadius: computeBlastRadius(targets, context, 1.5),
    });
  }

  if (/\b(?:sort|rank|score|priority|top|tie|order)\b/i.test(fullText)) {
    const targets = resolveTargets(['sort', 'rank', 'score', 'priority'], context, 'tie-breaking');
    out.push({
      id: makeCandidateId('boundary', 'tie-breaking-determinism'),
      lens: 'boundary',
      question: 'When two items have equal rank or sort keys (a tie), must tie-breaking use a deterministic secondary key or preserve input order?',
      default: 'Break ties deterministically using a secondary unique identifier (ascending id).',
      contrast: {
        input: { items: [{ id: 'b', score: 10 }, { id: 'a', score: 10 }] },
        optionA: 'Sort tied items deterministically by secondary key (id ascending).',
        optionB: 'Preserve original input order on tied keys.',
        frame: 'Items with strictly distinct scores keep identical ranking.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Verify deterministic output across reversed equal-score inputs.',
        metamorphic: ['order-invariant'],
        boundaryInputs: [{ items: [{ id: 'b', score: 10 }, { id: 'a', score: 10 }] }],
      },
      ambiguityProb: 0.68,
      strictPrior: 0.52,
      permissivePrior: 0.48,
      blastRadius: computeBlastRadius(targets, context, 1.3),
    });
  }

  if (/\b(?:paginate|pagination|offset|cursor|page)\b/i.test(fullText)) {
    const targets = resolveTargets(['page', 'offset', 'cursor', 'pagination'], context, 'pagination-overflow');
    out.push({
      id: makeCandidateId('boundary', 'pagination-offset-beyond-end'),
      lens: 'boundary',
      question: 'When pagination offset or cursor exceeds total available records, must it return an empty page or an out-of-range error?',
      default: 'Return an empty page with total count and no nextCursor.',
      contrast: {
        input: { offset: 100, limit: 20, totalCount: 25 },
        optionA: 'Return empty items array with totalCount 25 and nextCursor null.',
        optionB: 'Reject with INVALID_INPUT or 404 out-of-range error.',
        frame: 'In-range pages (offset < totalCount) return identical slices.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Test pagination at offset 0, exact end, and beyond totalCount.',
        boundaryInputs: [{ offset: 0, limit: 20 }, { offset: 25, limit: 20 }, { offset: 100, limit: 20 }],
      },
      ambiguityProb: 0.65,
      strictPrior: 0.25,
      permissivePrior: 0.75,
      blastRadius: computeBlastRadius(targets, context, 1.2),
    });
  }

  if (/\b(?:timeout|retry|backoff|idempoten|duplicate|concurrent|debounce|throttle)\b/i.test(fullText)) {
    const targets = resolveTargets(['timeout', 'retry', 'idempotent', 'duplicate'], context, 'retry-idempotency');
    out.push({
      id: makeCandidateId('boundary', 'retry-idempotency-replay'),
      lens: 'boundary',
      question: 'When a request is retried with the same idempotency key or exhausts retries, must it replay the recorded outcome or fail closed?',
      default: 'Replay the prior recorded result on matching idempotency key without re-executing side effects.',
      contrast: {
        input: { idempotencyKey: 'op-123', attempt: 2, timeoutMs: 0 },
        optionA: 'Return the cached/recorded outcome idempotently and fail closed once retries exhaust.',
        optionB: 'Re-execute the operation or return a duplicate-conflict error.',
        frame: 'First-attempt valid requests behave identically.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Verify idempotent replay on duplicate request and fail-closed timeout behavior.',
        metamorphic: ['idempotent'],
        boundaryInputs: [{ idempotencyKey: 'op-123', attempt: 2 }],
      },
      ambiguityProb: 0.8,
      strictPrior: 0.88,
      permissivePrior: 0.12,
      blastRadius: computeBlastRadius(targets, context, 1.8),
    });
  }

  return out;
}

function extractFrameCandidates(
  context: AnalysisContext,
  _md: ParsedMarkdownArtifact,
  mockups: ParsedMockupSummary,
  sources: ParsedSourceSummary,
): CandidateQuestion[] {
  const out: CandidateQuestion[] = [];
  const fullText = `${context.markdown}\n${sources.symbols.map((s) => `${s.name} ${s.paramsText}`).join(' ')}`;

  if (/\b(?:update|patch|edit|merge|upsert|modify|Partial<)\b/i.test(fullText)) {
    const targets = resolveTargets(['update', 'patch', 'edit', 'merge'], context, 'frame-unmentioned-fields');
    out.push({
      id: makeCandidateId('frame', 'preserve-unmentioned-sibling-fields'),
      lens: 'frame',
      question: 'During an update or patch operation, must unmentioned sibling fields remain preserved unchanged rather than reset to defaults?',
      default: 'Preserve all unmentioned sibling fields verbatim.',
      contrast: {
        input: { existing: { id: 'u1', name: 'old', role: 'admin', tags: ['keep'] }, patch: { name: 'new' } },
        optionA: 'Update only `name` and preserve `role` and `tags` untouched.',
        optionB: 'Replace the full record and reset omitted optional fields to defaults.',
        frame: 'Fields explicitly supplied in the patch take their new values.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Assert unmentioned sibling keys remain byte-for-byte unchanged across patch.',
        metamorphic: ['preserves-unmentioned-keys'],
      },
      ambiguityProb: 0.82,
      strictPrior: 0.9,
      permissivePrior: 0.1,
      blastRadius: computeBlastRadius(targets, context, 1.9),
    });
  }

  const hasQueryOrNav =
    /\b(?:filter|query|search|tab|modal|navigate|route|url|params|selection)\b/i.test(fullText) ||
    mockups.controls.some((c) => c.tag === 'select' || c.type === 'search' || /filter|tab/i.test(c.label));
  if (hasQueryOrNav) {
    const targets = resolveTargets(['filter', 'query', 'search', 'tab', 'url', 'page'], context, 'frame-query-params');
    out.push({
      id: makeCandidateId('frame', 'preserve-query-params-and-filters'),
      lens: 'frame',
      question: 'When changing page, sort, or modal state, must existing query parameters and active filters be preserved or cleared?',
      default: 'Preserve unrelated query parameters and active filters across pagination or view transitions.',
      contrast: {
        input: { currentQuery: { filter: 'open', q: 'auth', page: 1 }, action: 'setPage', value: 2 },
        optionA: 'Keep `filter=open` and `q=auth` while updating only `page=2`.',
        optionB: 'Reset filter and search query params when navigating or switching view.',
        frame: 'The targeted parameter (`page`) reflects the newly selected value.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Verify unrelated query params and filter state survive navigation/sort transitions.',
        metamorphic: ['preserves-unmentioned-keys'],
      },
      ambiguityProb: 0.76,
      strictPrior: 0.55,
      permissivePrior: 0.45,
      blastRadius: computeBlastRadius(targets, context, 1.5),
    });
  }

  if (/\b(?:filter|dedupe|deduplicate|enrich|transform|map|select)\b/i.test(fullText)) {
    const targets = resolveTargets(['filter', 'dedupe', 'transform', 'order'], context, 'frame-relative-order');
    out.push({
      id: makeCandidateId('frame', 'preserve-relative-ordering'),
      lens: 'frame',
      question: 'When filtering or enriching a collection, must the original relative ordering of surviving items be preserved?',
      default: 'Preserve the original relative order of all surviving elements.',
      contrast: {
        input: { items: [{ id: 'c', keep: true }, { id: 'a', keep: false }, { id: 'b', keep: true }] },
        optionA: 'Return surviving items in original relative order [`c`, `b`].',
        optionB: 'Re-order surviving items by key or insertion hash.',
        frame: 'The membership set of surviving items is identical.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Verify relative sequence preservation for surviving items.',
        metamorphic: ['order-invariant'],
      },
      ambiguityProb: 0.66,
      strictPrior: 0.84,
      permissivePrior: 0.16,
      blastRadius: computeBlastRadius(targets, context, 1.3),
    });
  }

  if (/\b(?:save|submit|delete|write|persist|commit|mutate)\b/i.test(fullText)) {
    const targets = resolveTargets(['save', 'submit', 'delete', 'write', 'persist'], context, 'frame-error-nonmutation');
    out.push({
      id: makeCandidateId('frame', 'preserve-prior-state-on-failure'),
      lens: 'frame',
      question: 'If validation or persistence fails mid-operation, must all prior committed state and sibling records remain unchanged?',
      default: 'Fail atomically without partial writes or mutating prior persisted state.',
      contrast: {
        input: { priorState: { count: 3, status: 'active' }, invalidPayload: { count: -5 } },
        optionA: 'Reject atomically and leave `priorState` untouched.',
        optionB: 'Persist valid subset of fields and return partial failure warning.',
        frame: 'Valid operations commit the full intended state transition.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'testgen',
        summary: 'Assert zero state mutation when an invalid payload is rejected.',
        metamorphic: ['idempotent'],
      },
      ambiguityProb: 0.7,
      strictPrior: 0.92,
      permissivePrior: 0.08,
      blastRadius: computeBlastRadius(targets, context, 1.7),
    });
  }

  return out;
}

function extractCrossArtifactCandidates(
  context: AnalysisContext,
  md: ParsedMarkdownArtifact,
  mockups: ParsedMockupSummary,
  sources: ParsedSourceSummary,
): CandidateQuestion[] {
  const out: CandidateQuestion[] = [];
  const lowerMd = context.markdown.toLowerCase();

  if (context.mockups.length > 0) {
    const proseOnlyStates = md.mentionedUiStates.filter((state) => !mockups.uiStates.includes(state));
    if (proseOnlyStates.length > 0) {
      const targets = resolveTargets(proseOnlyStates, context, 'mockup-state-gap');
      const stateList = proseOnlyStates.join(', ');
      out.push({
        id: makeCandidateId('cross-artifact', `prose-states-missing-in-mockup-${stateList}`),
        lens: 'cross-artifact',
        question: `Prose specifies UI states (${stateList}) absent from the HTML/CSS mockup. Must the mockup layout include them or are they deferred?`,
        default: `Render explicit ${stateList} UI states matching the prose design specification.`,
        contrast: {
          input: { uiStates: proseOnlyStates, mockupPaths: context.mockups.map((m) => m.path) },
          optionA: `Implement explicit ${stateList} states in the component and mockup.`,
          optionB: `Defer ${stateList} states and remove them from this scope.`,
          frame: 'Primary happy-path layout and markup remain unchanged.',
        },
        appliesTo: targets,
        suggestedCheck: {
          kind: 'test',
          summary: `Verify component tests cover ${stateList} rendering states.`,
        },
        ambiguityProb: 0.78,
        strictPrior: 0.5,
        permissivePrior: 0.5,
        blastRadius: computeBlastRadius(targets, context, 1.4),
        evidenceRefs: context.mockups.map((m) => m.path),
      });
    }

    const unmentionedControls = mockups.controls.filter((control) => {
      const token = (control.name ?? control.id ?? control.label).toLowerCase().trim();
      return token.length >= 3 && !lowerMd.includes(token);
    });
    for (const control of unmentionedControls.slice(0, 3)) {
      const controlKey = control.name ?? control.id ?? control.label;
      const targets = resolveTargets([controlKey, control.tag], context, control.sourcePath);
      out.push({
        id: makeCandidateId('cross-artifact', `mockup-control-unmentioned-${controlKey}`),
        lens: 'cross-artifact',
        question: `Mockup (${control.sourcePath}) includes <${control.tag}> "${controlKey}" not specified in Markdown prose. What behavior must it trigger?`,
        default: `Wire "${controlKey}" to a documented handler or remove the unimplemented control from the UI.`,
        contrast: {
          input: { control: controlKey, tag: control.tag, mockup: control.sourcePath },
          optionA: `Implement interactive behavior for "${controlKey}" and document its contract.`,
          optionB: `Hide or remove "${controlKey}" as non-interactive placeholder chrome.`,
          frame: 'Existing documented controls keep their exact bindings.',
        },
        appliesTo: targets,
        suggestedCheck: {
          kind: 'test',
          summary: `Verify "${controlKey}" interaction or intentional absence in UI tests.`,
        },
        ambiguityProb: 0.8,
        strictPrior: 0.48,
        permissivePrior: 0.52,
        blastRadius: computeBlastRadius(targets, context, 1.3),
        evidenceRefs: [control.sourcePath],
      });
    }
  }

  for (const sym of sources.symbols) {
    if (sym.kind === 'type' && sym.unionVariants.length >= 2) {
      const missingVariants = sym.unionVariants.filter((variant) => {
        const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return !new RegExp(`\\b${escaped}\\b`, 'i').test(context.markdown);
      });
      if (missingVariants.length > 0 && missingVariants.length < sym.unionVariants.length) {
        const targets = resolveTargets([sym.name, ...missingVariants], context, sym.filePath);
        out.push({
          id: makeCandidateId('cross-artifact', `enum-gap-${sym.name}-${missingVariants.join('-')}`),
          lens: 'cross-artifact',
          question: `TypeScript union ${sym.name} defines variant(s) [${missingVariants.join(', ')}] unmentioned in the design prose. How must this feature handle them?`,
          default: `Handle [${missingVariants.join(', ')}] explicitly via exhaustive switch or explicit unsupported error.`,
          contrast: {
            input: { type: sym.name, variant: missingVariants[0] ?? 'unknown' },
            optionA: `Handle [${missingVariants.join(', ')}] explicitly in logic and UI.`,
            optionB: `Reject [${missingVariants.join(', ')}] as unsupported in this path.`,
            frame: `Covered variants (${sym.unionVariants.filter((v) => !missingVariants.includes(v)).join(', ')}) keep identical behavior.`,
          },
          appliesTo: targets,
          suggestedCheck: {
            kind: 'testgen',
            summary: `Test handling of all ${sym.name} variants including ${missingVariants.join(', ')}.`,
          },
          ambiguityProb: 0.85,
          strictPrior: 0.72,
          permissivePrior: 0.28,
          blastRadius: computeBlastRadius(targets, context, 1.6),
          evidenceRefs: [sym.filePath],
        });
      }
    }

    if (sym.kind === 'interface' && sym.fields.length > 0 && context.mockups.length > 0) {
      for (const control of mockups.controls) {
        if (!control.name) continue;
        const field = sym.fields.find((f) => f.name === control.name);
        if (field && field.optional && control.required) {
          const targets = resolveTargets([sym.name, field.name], context, sym.filePath);
          out.push({
            id: makeCandidateId('cross-artifact', `required-mismatch-${sym.name}-${field.name}`),
            lens: 'cross-artifact',
            question: `Field "${field.name}" is required in HTML mockup (${control.sourcePath}) but optional in TS interface ${sym.name} (${sym.filePath}). Which is authoritative?`,
            default: `Align ${sym.name}.${field.name} and mockup validation so both enforce the same requiredness.`,
            contrast: {
              input: {},
              optionA: `Make ${field.name} strictly required in both ${sym.name} and API validation.`,
              optionB: `Keep ${field.name} optional in ${sym.name} and remove required attribute from mockup.`,
              frame: `Requests providing a valid ${field.name} behave identically.`,
            },
            appliesTo: targets,
            suggestedCheck: {
              kind: 'testgen',
              summary: `Test missing/undefined ${field.name} against both schema and UI.`,
            },
            ambiguityProb: 0.9,
            strictPrior: 0.55,
            permissivePrior: 0.45,
            blastRadius: computeBlastRadius(targets, context, 1.7),
            evidenceRefs: [sym.filePath, control.sourcePath],
          });
        }
      }
    }
  }

  return out;
}

function extractConstructiveCandidates(
  context: AnalysisContext,
  md: ParsedMarkdownArtifact,
  _mockups: ParsedMockupSummary,
  sources: ParsedSourceSummary,
): CandidateQuestion[] {
  const out: CandidateQuestion[] = [];
  const lowerMd = context.markdown.toLowerCase();

  if (sources.errorConventions.length > 1 || (!/\berror\s+envelope\b|\bToolResult\b|\bINVALID_INPUT\b|\bthrow\b/i.test(context.markdown) && sources.symbols.some((s) => s.kind === 'function'))) {
    const targets = resolveTargets(['error', 'handler', 'result'], context, 'error-envelope-convention');
    out.push({
      id: makeCandidateId('constructive', 'error-envelope-convention'),
      lens: 'constructive',
      question: 'When inputs fail validation or an external dependency fails, must functions return a typed error envelope ({ success: false, error }) or throw?',
      default: 'Return a typed refusal envelope ({ success: false, error: { code, message } }) instead of throwing.',
      contrast: {
        input: { invalid: true },
        optionA: 'Return structured refusal { success: false, error: { code, message } }.',
        optionB: 'Throw a typed Error instance to the caller.',
        frame: 'Valid inputs return the identical success payload.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'test',
        summary: 'Assert failure paths match repository error-envelope contract.',
      },
      ambiguityProb: 0.72,
      strictPrior: 0.88,
      permissivePrior: 0.12,
      blastRadius: computeBlastRadius(targets, context, 1.6),
      evidenceRefs: context.sourceFiles.map((f) => f.path).slice(0, 3),
    });
  }

  if (sources.ioSignals.length > 0 && !/\b(?:inject|dependency|mock|seam|interface|provider|cleanup|close)\b/i.test(lowerMd)) {
    const targets = resolveTargets(sources.ioSignals, context, sources.ioSignals[0] ?? 'io-boundary');
    out.push({
      id: makeCandidateId('constructive', 'io-dependency-injection-boundary'),
      lens: 'constructive',
      question: 'Modules perform direct filesystem, database, or process IO. Must IO dependencies be injected behind an explicit seam for hermetic testing?',
      default: 'Inject IO/store dependencies through parameters or context rather than hard-coding global singletons.',
      contrast: {
        input: { ioModules: sources.ioSignals.slice(0, 3) },
        optionA: 'Accept IO/store dependencies via context or options interface.',
        optionB: 'Call module-level filesystem/database helpers directly.',
        frame: 'Production runtime behavior and outputs remain identical.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'test',
        summary: 'Verify handler executes hermetically with injected temp root / in-memory doubles.',
      },
      ambiguityProb: 0.65,
      strictPrior: 0.85,
      permissivePrior: 0.15,
      blastRadius: computeBlastRadius(targets, context, 1.4),
      evidenceRefs: sources.ioSignals.slice(0, 3),
    });
  }

  const scopeSet = new Set(context.scope);
  const outOfScopePaths = md.mentionedPaths.filter(
    (p) => scopeSet.size > 0 && !scopeSet.has(p) && !context.tasks.some((t) => t.files.includes(p) || t.testFiles.includes(p)),
  );
  if (outOfScopePaths.length > 0) {
    const targets = resolveTargets(outOfScopePaths, context, outOfScopePaths[0] ?? 'scope-boundary');
    out.push({
      id: makeCandidateId('constructive', `out-of-scope-paths-${outOfScopePaths.join('-')}`),
      lens: 'constructive',
      question: `Design prose references path(s) [${outOfScopePaths.join(', ')}] outside declared scope. Must scope expand to include them or remain read-only?`,
      default: 'Keep undeclared paths read-only and exclude them from edits unless added to task scope.',
      contrast: {
        input: { undeclaredPaths: outOfScopePaths },
        optionA: 'Keep undeclared paths strictly read-only.',
        optionB: 'Add the referenced paths to mutable implementation scope.',
        frame: 'Files already inside declared scope retain identical ownership.',
      },
      appliesTo: targets,
      suggestedCheck: {
        kind: 'test',
        summary: 'Confirm modified files stay strictly within declared task scope.',
      },
      ambiguityProb: 0.8,
      strictPrior: 0.82,
      permissivePrior: 0.18,
      blastRadius: computeBlastRadius(targets, context, 1.5),
      evidenceRefs: outOfScopePaths,
    });
  }

  for (const task of context.tasks) {
    if (task.riskTier === 'high' && task.testFiles.length === 0) {
      out.push({
        id: makeCandidateId('constructive', `high-risk-missing-tests-${task.id}`),
        lens: 'constructive',
        question: `High-risk task "${task.id}" declares no testFiles. Which test file must verify its invariants before settlement?`,
        default: `Assign an explicit test file under tests/ for high-risk task "${task.id}".`,
        contrast: {
          input: { taskId: task.id, riskTier: task.riskTier, testFiles: [] },
          optionA: `Require an explicit test file for ${task.id} before prepare.`,
          optionB: `Downgrade ${task.id} riskTier or waive testFile requirement.`,
          frame: 'Task implementation files and acceptance criteria remain unchanged.',
        },
        appliesTo: [task.id],
        suggestedCheck: {
          kind: 'test',
          summary: `Declare and run testFiles for high-risk task ${task.id}.`,
        },
        ambiguityProb: 0.9,
        strictPrior: 0.92,
        permissivePrior: 0.08,
        blastRadius: computeBlastRadius([task.id], context, 1.8),
      });
    }
  }

  return out;
}

function buildLensPrompt(lens: LensCategory, context: AnalysisContext): string {
  const scopeList = context.scope.slice(0, 20).join(', ') || 'unspecified';
  const taskList = context.tasks.map((t) => `${t.id}: ${t.title ?? t.files.join(', ')}`).join('; ') || 'none';
  return [
    `Lens: ${lens}`,
    `Scope: ${scopeList}`,
    `Tasks: ${taskList}`,
    `Artifact (${context.artifactPath ?? 'inline'}):`,
    context.markdown.slice(0, 6000),
  ].join('\n\n');
}

function normalizeModelCandidate(
  raw: ModelSamplingCandidate,
  fallbackLens: LensCategory,
  context: AnalysisContext,
): CandidateQuestion | undefined {
  const lens = raw.lens ?? fallbackLens;
  if (typeof raw.question !== 'string' || raw.question.trim().length === 0) return undefined;
  if (typeof raw.default !== 'string' || raw.default.trim().length === 0) return undefined;
  if (
    typeof raw.contrast?.optionA !== 'string' ||
    raw.contrast.optionA.trim().length === 0 ||
    typeof raw.contrast?.optionB !== 'string' ||
    raw.contrast.optionB.trim().length === 0 ||
    typeof raw.contrast?.frame !== 'string' ||
    raw.contrast.frame.trim().length === 0
  ) {
    return undefined;
  }
  const appliesTo = raw.appliesTo.filter((t) => t.trim().length > 0);
  const targets = appliesTo.length > 0 ? appliesTo : resolveTargets([raw.question], context, context.scope[0] ?? 'design');
  return {
    id: makeCandidateId(lens, `model-${raw.question}`),
    lens,
    question: raw.question.trim(),
    default: raw.default.trim(),
    contrast: {
      input: raw.contrast.input === undefined ? {} : raw.contrast.input,
      optionA: raw.contrast.optionA.trim(),
      optionB: raw.contrast.optionB.trim(),
      frame: raw.contrast.frame.trim(),
    },
    appliesTo: targets,
    suggestedCheck: raw.suggestedCheck ?? {
      kind: lens === 'boundary' || lens === 'frame' ? 'testgen' : 'test',
      summary: `Verify resolution for: ${raw.question.trim()}`,
    },
    ambiguityProb: clamp01(raw.ambiguityProb ?? 0.75),
    strictPrior: clamp01(raw.strictPrior ?? 0.5),
    permissivePrior: clamp01(raw.permissivePrior ?? 0.5),
    blastRadius: Math.max(0.1, typeof raw.blastRadius === 'number' && Number.isFinite(raw.blastRadius) ? raw.blastRadius : computeBlastRadius(targets, context, 1.4)),
    ...(raw.evidenceRefs !== undefined && raw.evidenceRefs.length > 0 ? { evidenceRefs: raw.evidenceRefs } : {}),
  };
}

/**
 * Runs all four orthogonal lenses deterministically and optionally merges bounded model samples.
 * Never throws on model provider failure. Falls back to deterministic extraction with a warning.
 */
export async function extractLensCandidates(
  context: AnalysisContext,
  options: { readonly modelProvider?: ModelSamplingProvider; readonly useModelSampling?: boolean } = {},
): Promise<LensExtractionResult> {
  const md = parseMarkdownArtifact(context.markdown);
  const mockups = parseHtmlMockup(context.mockups);
  const sources = parseTypeScriptSignatures(context.sourceFiles);

  const forks = [
    ...md.decisions.filter(decision => !decision.answer && !['resolved', 'approved', 'answered', 'delegated'].includes(decision.status ?? '')).map(decision => ({
      ref: decision.id, question: decision.question, choice: decision.default, targets: decision.appliesTo,
    })),
    ...md.sections.flatMap(section => section.body.replace(/```[\s\S]*?```/g, '').split(/\r?\n/).filter(line => HEDGE_RE.test(line)).map(line => ({
      ref: section.heading, question: line.trim().endsWith('?') ? line.trim() : `What resolves “${line.trim()}” in ${section.heading}?`,
      choice: 'Keep this requirement open until the decision is recorded.', targets: resolveTargets([line], context, section.slug),
    }))),
  ];
  const grounded = forks.flatMap(({ ref, question, choice, targets }): CandidateQuestion[] => {
    const candidate = normalizeModelCandidate({ question, default: choice, appliesTo: targets, evidenceRefs: [ref],
      contrast: { input: { ref }, optionA: choice, optionB: 'Record an alternative and its acceptance test.',
        frame: `Preserve the other requirements of ${ref}.` } }, 'constructive', context);
    return candidate ? [{ ...candidate, id: makeCandidateId('constructive', ref + question) }] : [];
  });
  const deterministic: CandidateQuestion[] = [
    ...grounded,
    ...[...extractBoundaryCandidates(context, md, mockups, sources), ...extractFrameCandidates(context, md, mockups, sources)]
      .flatMap(candidate => {
        const words = candidate.question.toLowerCase().match(/[a-z]{5,}/g) ?? [];
        const line = md.sections.flatMap(section => section.normativeLines)
          .find(rule => words.some(word => rule.toLowerCase().includes(word)));
        if (line) return [{ ...candidate, question: `“${line}” ${candidate.question}` }];
        return grounded.length ? [] : [{ ...candidate, question: `[Template] ${candidate.question}` }];
      }),
    ...extractCrossArtifactCandidates(context, md, mockups, sources),
    ...extractConstructiveCandidates(context, md, mockups, sources),
  ];

  const warnings: string[] = [];
  let modelUsed = false;
  const sampled: CandidateQuestion[] = [];

  if (options.modelProvider !== undefined && options.useModelSampling === true) {
    modelUsed = true;
    for (const lens of LENS_CATEGORIES) {
      try {
        const rawList = await options.modelProvider.sampleCandidates({
          lens,
          prompt: buildLensPrompt(lens, context),
          maxTokens: MODEL_SAMPLING_MAX_TOKENS,
          temperature: 0,
        });
        for (const item of rawList) {
          const normalized = normalizeModelCandidate(item, lens, context);
          if (normalized) sampled.push(normalized);
          else warnings.push(`Skipped invalid model sample for ${lens} lens (${options.modelProvider.name}).`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Model sampling failed for ${lens} lens (${options.modelProvider.name}): ${msg}`);
      }
    }
  }

  const byId = new Map<string, CandidateQuestion>();
  for (const candidate of [...deterministic, ...sampled]) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
  }

  return {
    candidates: [...byId.values()],
    modelUsed,
    warnings,
  };
}
