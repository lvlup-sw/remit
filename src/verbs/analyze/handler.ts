/**
 * Stateless handler for `analyze-design`.
 * Loads artifact, mockups, target files, tests, and live design unit precedents,
 * runs the four specification lenses, prunes entailed questions, and ranks cards via submodular EVOI.
 */

import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DispatchContext } from '../../dispatch/core/dispatch.js';
import type { EventStore } from '../../events/store.js';
import type { ToolResult } from '../../format.js';
import { isLiveState } from '../../projections/views/design-units/lifecycle.js';
import type { DesignUnitView } from '../../projections/views/design-units/read-schema.js';
import {
  backfillDesignUnits,
  readDesignUnitStore,
} from '../../projections/views/design-units/store.js';
import { normalPath } from '../../projections/views/design-units/units.js';
import { pruneEntailedCandidates } from './entailment.js';
import { DEFAULT_BUDGET_K, rankCandidatesWithSubmodularEvoi } from './evoi-ranker.js';
import {
  extractLensCandidates,
  parseMarkdownArtifact,
  type AnalysisContext,
  type MockupArtifact,
  type ModelSamplingProvider,
  type SourceFileArtifact,
  type TaskTarget,
} from './lenses.js';
import {
  AnalyzeDesignDataSchema,
  AnalyzeDesignInputSchema,
  type AnalyzeCounts,
  type AnalyzeDesignData,
  type AnalyzeDesignInput,
} from './schemas.js';

/** Optional runtime dependencies injected into `handleAnalyzeDesign` for testing or bounded model sampling. */
export interface AnalyzeDesignOptions {
  readonly modelProvider?: ModelSamplingProvider;
  readonly precedentUnits?: readonly DesignUnitView[];
}

function invalidInput(message: string): ToolResult {
  return { success: false, error: { code: 'INVALID_INPUT', message } };
}

async function resolveContainedPath(repoRoot: string, targetPath: string): Promise<string | undefined> {
  const resolved = path.resolve(repoRoot, targetPath);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(repoRoot), realpath(resolved)]);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) return undefined;
    return realTarget;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return resolved;
    return undefined;
  }
}

async function readRegularFile(filePath: string): Promise<string | undefined> {
  const info = await stat(filePath);
  if (!info.isFile()) return undefined;
  return readFile(filePath, 'utf8');
}

function normalizeTasks(
  inputTasks: AnalyzeDesignInput['tasks'],
  markdownTasks: readonly TaskTarget[],
): TaskTarget[] {
  const merged = new Map<string, TaskTarget>();
  for (const task of markdownTasks) {
    merged.set(task.id, task);
  }
  for (const task of inputTasks ?? []) {
    const existing = merged.get(task.id);
    merged.set(task.id, {
      id: task.id,
      ...(task.title !== undefined
        ? { title: task.title }
        : existing?.title !== undefined
          ? { title: existing.title }
          : {}),
      files: task.files ?? existing?.files ?? [],
      testFiles: task.testFiles ?? existing?.testFiles ?? [],
      ...(task.riskTier !== undefined
        ? { riskTier: task.riskTier }
        : existing?.riskTier !== undefined
          ? { riskTier: existing.riskTier }
          : {}),
    });
  }
  return [...merged.values()];
}

const HEAD_FIELDS = new Set(['reference', 'kind', 'title', 'digest', 'feature', 'id', 'designVersion']);

async function loadPrecedentsFromStore(
  eventStore: EventStore | undefined,
  scopePaths: readonly string[],
  warnings: string[],
): Promise<DesignUnitView[]> {
  if (!eventStore || typeof eventStore.pendingDesignUnitStreams !== 'function') {
    return [];
  }
  const views: DesignUnitView[] = [];
  try {
    for (const feature of eventStore.pendingDesignUnitStreams()) {
      await backfillDesignUnits(eventStore, feature);
    }
    const normalized = [...new Set(scopePaths.map(normalPath).filter((p) => p.length > 0))];
    const streamIds = new Set<string>();
    if (normalized.length > 0 && typeof eventStore.readDesignUnitLinksTo === 'function') {
      for (const link of eventStore.readDesignUnitLinksTo('touches', normalized)) {
        streamIds.add(link.streamId);
      }
      if (typeof eventStore.readDesignUnitLinksUnder === 'function') {
        for (const prefix of normalized) {
          for (const link of eventStore.readDesignUnitLinksUnder('touches', prefix)) {
            streamIds.add(link.streamId);
          }
        }
      }
    }

    const seenRefs = new Set<string>();
    const normalizedSet = new Set(normalized);
    for (const streamId of streamIds) {
      const store = readDesignUnitStore(eventStore, streamId);
      const currentVersion = store.units.reduce((max, u) => Math.max(max, u.designVersion), 0);
      const currentUnits = store.units.filter((u) => u.designVersion === currentVersion);
      const scopedTaskReqs = new Set<string>();
      for (const u of currentUnits) {
        if (u.kind !== 'task') continue;
        const touches = Array.isArray((u as Record<string, unknown>)['touches'])
          ? ((u as Record<string, unknown>)['touches'] as unknown[])
              .filter((v): v is string => typeof v === 'string')
              .map((v) => normalPath(v))
          : [];
        const taskMatches =
          normalized.length === 0 ||
          touches.some((t) =>
            [...normalizedSet].some((s) => s === t || t.startsWith(`${s}/`) || s.startsWith(`${t}/`)),
          );
        if (!taskMatches) continue;
        const impls = (u as Record<string, unknown>)['implements'];
        if (Array.isArray(impls)) {
          for (const reqId of impls) {
            if (typeof reqId === 'string') scopedTaskReqs.add(reqId);
          }
        }
      }
      for (const unit of currentUnits) {
        if (seenRefs.has(unit.reference)) continue;
        const rows = eventStore.readDesignUnitStatesOf(unit.reference);
        const latest = rows.at(-1);
        if (!latest || !isLiveState(latest.state)) continue;
        seenRefs.add(unit.reference);
        const rawIntent = Object.fromEntries(
          Object.entries(unit).filter(([key]) => !HEAD_FIELDS.has(key)),
        );
        const appliesTo = Array.isArray(rawIntent['appliesTo'])
          ? rawIntent['appliesTo'].filter((v): v is string => typeof v === 'string')
          : [];
        const linkedViaTask =
          (unit.kind === 'requirement' && scopedTaskReqs.has(unit.id)) ||
          appliesTo.some((target) => scopedTaskReqs.has(target));
        const intent = linkedViaTask ? { ...rawIntent, __scopedMatch: true } : rawIntent;
        const latestResult = store.results
          .filter((entry) => entry.result.reference === unit.reference)
          .at(-1)?.result ?? null;
        views.push({
          reference: unit.reference,
          kind: unit.kind,
          title: unit.title,
          digest: unit.digest,
          size: Buffer.byteLength(unit.text, 'utf8'),
          intent,
          state: {
            state: latest.state,
            timestamp: latest.timestamp,
            trigger: {
              streamId: latest.streamId,
              sequence: latest.sequence,
              eventType: latest.eventType,
            },
          },
          result: latestResult,
        });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push(`Could not load live design unit precedents from event store: ${message}`);
  }
  return views;
}

function buildCounts(
  extracted: number,
  pruned: number,
  surviving: number,
  selected: AnalyzeDesignData['candidates'],
): AnalyzeCounts {
  const byLens = {
    boundary: 0,
    frame: 0,
    'cross-artifact': 0,
    constructive: 0,
  };
  let forks = 0;
  let recommended = 0;
  for (const card of selected) {
    byLens[card.lens] += 1;
    if (card.tier === 'fork') forks += 1;
    else recommended += 1;
  }
  return {
    extracted,
    pruned,
    surviving,
    selected: selected.length,
    forks,
    recommended,
    byLens,
  };
}

/**
 * Executes stateless pre-approval specification analysis across four orthogonal lenses,
 * deterministic entailment pruning, and greedy submodular EVOI ranking.
 * Appends no events to the event store.
 */
export async function handleAnalyzeDesign(
  raw: Record<string, unknown>,
  ctx: DispatchContext,
  options: AnalyzeDesignOptions = {},
): Promise<ToolResult> {
  const parsed = AnalyzeDesignInputSchema.safeParse(raw);
  if (!parsed.success) {
    return invalidInput(parsed.error.message);
  }
  const args = parsed.data;
  if (args.artifactContent === undefined && args.artifactPath === undefined) {
    return invalidInput('Either artifactPath or artifactContent is required.');
  }

  const repoRoot = path.resolve(args.repoRoot ?? ctx.cwd ?? process.cwd());
  const warnings: string[] = [];

  let markdown = args.artifactContent ?? '';
  if (args.artifactContent === undefined && args.artifactPath !== undefined) {
    const resolvedArtifact = await resolveContainedPath(repoRoot, args.artifactPath);
    if (!resolvedArtifact) {
      return invalidInput(`artifactPath '${args.artifactPath}' escapes repoRoot.`);
    }
    try {
      const content = await readRegularFile(resolvedArtifact);
      if (content === undefined || content.trim().length === 0) {
        return invalidInput(`artifactPath '${args.artifactPath}' is empty or not a regular file.`);
      }
      markdown = content;
    } catch {
      return invalidInput(`artifactPath '${args.artifactPath}' could not be read.`);
    }
  }

  const mockups: MockupArtifact[] = [];
  if (args.mockupContent !== undefined && args.mockupContent.trim().length > 0) {
    mockups.push({ path: 'inline-mockup.html', content: args.mockupContent });
  }
  for (const mockupPath of args.mockupPaths ?? []) {
    const resolved = await resolveContainedPath(repoRoot, mockupPath);
    if (!resolved) {
      warnings.push(`Skipped mockupPath outside repoRoot: ${mockupPath}`);
      continue;
    }
    try {
      const content = await readRegularFile(resolved);
      if (content !== undefined) mockups.push({ path: normalPath(mockupPath), content });
      else warnings.push(`Skipped non-file mockupPath: ${mockupPath}`);
    } catch {
      warnings.push(`Could not read mockupPath: ${mockupPath}`);
    }
  }

  const parsedMd = parseMarkdownArtifact(markdown);
  const tasks = normalizeTasks(args.tasks, parsedMd.tasks);
  const scopeSet = new Set<string>([
    ...(args.targetPaths ?? []).map(normalPath),
    ...tasks.flatMap((t) => t.files.map(normalPath)),
  ]);
  const testPathSet = new Set<string>([
    ...(args.testFiles ?? []).map(normalPath),
    ...tasks.flatMap((t) => t.testFiles.map(normalPath)),
  ]);

  const sourceFiles: SourceFileArtifact[] = [];
  for (const relPath of scopeSet) {
    const resolved = await resolveContainedPath(repoRoot, relPath);
    if (!resolved) {
      warnings.push(`Skipped scope path outside repoRoot: ${relPath}`);
      continue;
    }
    try {
      const content = await readRegularFile(resolved);
      if (content !== undefined) sourceFiles.push({ path: relPath, content });
    } catch {
      void relPath;
    }
  }

  const testFiles: SourceFileArtifact[] = [];
  for (const relPath of testPathSet) {
    const resolved = await resolveContainedPath(repoRoot, relPath);
    if (!resolved) {
      warnings.push(`Skipped testFile path outside repoRoot: ${relPath}`);
      continue;
    }
    try {
      const content = await readRegularFile(resolved);
      if (content !== undefined) testFiles.push({ path: relPath, content });
      else warnings.push(`Skipped non-file testFile: ${relPath}`);
    } catch {
      warnings.push(`Could not read testFile: ${relPath}`);
    }
  }

  const storePrecedents = await loadPrecedentsFromStore(ctx.eventStore, [...scopeSet], warnings);
  const precedentMap = new Map<string, DesignUnitView>();
  for (const unit of [...storePrecedents, ...(args.precedentUnits ?? []), ...(options.precedentUnits ?? [])]) {
    precedentMap.set(unit.reference, unit as DesignUnitView);
  }

  const analysisContext: AnalysisContext = {
    markdown,
    ...(args.artifactPath !== undefined ? { artifactPath: args.artifactPath } : {}),
    mockups,
    sourceFiles,
    testFiles,
    precedentUnits: [...precedentMap.values()],
    tasks,
    scope: [...scopeSet],
  };

  const extraction = await extractLensCandidates(analysisContext, {
    ...(options.modelProvider !== undefined ? { modelProvider: options.modelProvider } : {}),
    ...(args.useModelSampling !== undefined ? { useModelSampling: args.useModelSampling } : {}),
  });
  warnings.push(...extraction.warnings);

  const entailment = pruneEntailedCandidates(extraction.candidates, analysisContext);
  const budgetK = args.budgetK ?? DEFAULT_BUDGET_K;
  const ranked = rankCandidatesWithSubmodularEvoi(entailment.surviving, { budgetK });

  const data: AnalyzeDesignData = AnalyzeDesignDataSchema.parse({
    candidates: [...ranked.selected],
    settledPrecedents: [...entailment.settledPrecedents],
    proposedSupersedes: [...entailment.proposedSupersedes],
    pruned: [...entailment.pruned],
    omittedCount: ranked.omittedCount,
    budgetK,
    counts: buildCounts(
      extraction.candidates.length,
      entailment.pruned.length,
      entailment.surviving.length,
      [...ranked.selected],
    ),
    modelUsed: extraction.modelUsed,
    warnings,
  });

  return { success: true, data };
}
