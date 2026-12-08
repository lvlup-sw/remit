/**
 * `remit design` reads the design unit store. It appends no event.
 * A unit read names units by reference. A context read gives a task, its requirements and its decisions.
 * A find uses the full-text index of the store. An outline lists the units of a workflow.
 *
 * A current read gives the live units that reach a path. A history read gives each version of a unit. An export gives markdown.
 *
 * The text comes from the store, which prepare folds from the bundle store, so a read needs no docs mount.
 * When the file read is cheaper and the file holds the record bytes, the answer gives the path and digest of the file.
 * A read of units then keeps each unit with no intent part, so the state, the result and the live units stay in the answer.
 *
 * Settle folds each batch into the states and the results. A unit view holds the newest result, or null when no settlement reached the unit.
 *
 * A history read holds each result of each version. Its related rows give the actor and the reason of each decided deviation.
 * A `superseded` change of a history read names each unit of the later workflow that replaced the unit.
 * A read that touches a stream whose unit store is not complete names the stream, the capsule version and the reason.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DesignUnitStateV1Schema, type DesignUnitStateV1, type DesignUnitV1 } from '@lvlup-sw/bifrost-contracts/workflow';
import { z } from 'zod';
import { contentDigest } from '../../../contract/capsule/capsule-digest.js';
import type { DispatchContext } from '../../../dispatch/core/dispatch.js';
import type { EventStore } from '../../../events/store.js';
import type { ToolResult } from '../../../format.js';
import {
  DESIGN_DEFAULT_BUDGET_TOKENS,
  DESIGN_ECONOMY_BUDGET_TOKENS,
  DESIGN_PARTS,
  DESIGN_READS,
  DesignArgumentsSchema,
  type DesignArguments,
  type DesignExport,
  type DesignFileRead,
  type DesignIncompleteStream,
  type DesignPart,
  type DesignPrecedentHit,
  type DesignRead,
  type DesignRelatedChange,
  type DesignResultChange,
  type DesignStateChange,
  type DesignUnitHead,
  type DesignUnitVersion,
  type DesignUnitView,
} from './read-schema.js';
import { expandImportNeighborhood } from './import-graph.js';
import { normalPath } from './units.js';
import { isLiveState, isTerminalState } from './lifecycle.js';
import {
  DEFAULT_SEMANTIC_THRESHOLD,
  deserializeVector,
  hybridSearchUnits,
  tokenizeText,
  type SemanticUnitCandidate,
} from './semantic-index.js';
import {
  backfillDesignUnits,
  parseUnitReference,
  readDesignUnit,
  readDesignUnitEmbeddings,
  readDesignUnitStore,
  readDesignUnitTouchedPaths,
  readPreparedDesignRecord,
  searchDesignUnitsRelaxed,
  type DesignUnitRelatedEntry,
  type DesignUnitResultEntry,
  type DesignUnitStore,
} from './store.js';

/** The number of hits of a find that names no limit. */
const DEFAULT_FIND_LIMIT = 20;

/** The number of semantic precedents expanded into a full-unit context/current read when no limit is given. */
const DEFAULT_PRECEDENT_LIMIT = 5;

/** One block of an export: the markdown of one unit, with its reference and its digest. */
interface ExportBlock {
  readonly reference: string;
  readonly digest: string;
  readonly markdown: string;
}

/**
 * The items of one read before the budget, most relevant first, and the references that named no unit.
 * `as` says how the answer gives the units: as unit views, heads, versions of one unit, or export blocks.
 */
interface Selection {
  readonly read: DesignRead;
  readonly units: readonly DesignUnitV1[];
  readonly as: 'units' | 'heads' | 'versions' | 'export';
  readonly missing?: readonly string[];
  readonly exportKind?: DesignExport;
  readonly title?: string;
  readonly emptyMessage: string;
  readonly precedents?: readonly DesignPrecedentHit[];
}

/** A record under this size in bytes is cheaper to read as a file than through any read of its units. */
const SMALL_RECORD_BYTES = 4096;

/** The reads that return the text of units. Only these can point to the file of the record. */
const TEXT_READS: ReadonlySet<DesignRead> = new Set(['unit', 'context', 'current', 'export']);

/** A refusal of the input. */
function invalid(message: string): ToolResult {
  return { success: false, error: { code: 'INVALID_INPUT', message } };
}

/** The estimated tokens of a value, as the response economy of dispatch counts them: a quarter of the bytes of its JSON. */
function tokensOf(value: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value), 'utf8') / 4);
}

/** The stores of the streams that one read opens, each read once. */
class StoreCache {
  private readonly stores = new Map<string, DesignUnitStore>();

  /** Each stream whose rows the read used: a store that it opened, or a stream that set a state that it read. */
  readonly touched = new Set<string>();

  constructor(private readonly eventStore: EventStore) {}

  of(feature: string): DesignUnitStore {
    this.touched.add(feature);
    let store = this.stores.get(feature);
    if (store === undefined) {
      store = readDesignUnitStore(this.eventStore, feature);
      this.stores.set(feature, store);
    }
    return store;
  }

  /** Each state of one unit in every stream, in the order of time. A later workflow writes `superseded` in its own rows. */
  statesOf(reference: string): DesignUnitStateV1[] {
    const rows = this.eventStore.readDesignUnitStatesOf(reference);
    for (const row of rows) this.touched.add(row.streamId);
    return rows.map(state => DesignUnitStateV1Schema.parse({
      reference: state.reference, state: state.state, timestamp: state.timestamp,
      trigger: { streamId: state.streamId, sequence: state.sequence, eventType: state.eventType },
    }));
  }

  /** The reference of each unit of `streamId` that supersedes the unit `reference`, in the stored order. */
  supersedingOf(streamId: string, reference: string): string[] {
    const from = this.of(streamId).links.filter(link => link.kind === 'supersedes' && link.to === reference).map(link => link.from);
    return [...new Set(from)];
  }

  /** The newest state of one unit, or `undefined` when no row set one. */
  stateOf(reference: string): DesignUnitStateV1 | undefined {
    return this.statesOf(reference).at(-1);
  }

  /** Each result of one unit, oldest first. Settle writes the results of a unit in the stream of the unit. */
  resultsOf(unit: DesignUnitV1): DesignUnitResultEntry[] {
    return this.of(unit.feature).results.filter(entry => entry.result.reference === unit.reference);
  }

  /** Each related row of one unit, in the order of the ledger. Settle writes them in the stream of the unit. */
  relatedOf(unit: DesignUnitV1): DesignUnitRelatedEntry[] {
    return this.of(unit.feature).related.filter(entry => entry.reference === unit.reference);
  }
}

/** The newest design version of a store, or `undefined` for a store with no unit. */
function newestVersion(store: DesignUnitStore): number | undefined {
  let newest: number | undefined;
  for (const unit of store.units) if (newest === undefined || unit.designVersion > newest) newest = unit.designVersion;
  return newest;
}

/** The units of the newest design version of a store, in the stored order. */
function newestUnits(store: DesignUnitStore): DesignUnitV1[] {
  const newest = newestVersion(store);
  return store.units.filter(unit => unit.designVersion === newest);
}

/** The references that a unit links to with one kind of link. */
function linkedFrom(store: DesignUnitStore, kind: string, from: string): string[] {
  return store.links.filter(link => link.kind === kind && link.from === from).map(link => link.to);
}

/** The decisions that reach a unit. A decision reaches the unit that it applies to. For a task, it also reaches from a requirement that the task implements. */
function decisionsOf(store: DesignUnitStore, unit: DesignUnitV1): DesignUnitV1[] {
  if (unit.kind === 'decision') return [];
  const targets = new Set([unit.reference, ...(unit.kind === 'task' ? linkedFrom(store, 'implements', unit.reference) : [])]);
  const reaching = new Set(store.links.filter(link => link.kind === 'appliesTo' && targets.has(link.to)).map(link => link.from));
  return store.units.filter(entry => entry.kind === 'decision' && reaching.has(entry.reference));
}

/** The units that a task needs, in the order task, requirements, decisions. No other task is in the list. */
function contextOfTasks(store: DesignUnitStore, tasks: readonly DesignUnitV1[]): DesignUnitV1[] {
  const byReference = new Map(store.units.map(unit => [unit.reference, unit]));
  const requirements = tasks.flatMap(task => linkedFrom(store, 'implements', task.reference))
    .map(reference => byReference.get(reference)).filter((unit): unit is DesignUnitV1 => unit !== undefined && unit.kind !== 'task');
  const decisions = tasks.flatMap(task => decisionsOf(store, task));
  return [...tasks, ...requirements, ...decisions];
}

/** The list with each reference one time, in the order of its first entry. */
function distinct(units: readonly DesignUnitV1[]): DesignUnitV1[] {
  const seen = new Set<string>();
  return units.filter(unit => (seen.has(unit.reference) ? false : (seen.add(unit.reference), true)));
}

/** The fields of a unit that its head holds or that its reference names. The intent part holds each other field. */
const HEAD_FIELDS: readonly string[] = ['reference', 'kind', 'title', 'digest', 'feature', 'id', 'designVersion'];

/** One unit with the parts that the caller asked for. */
function viewOf(unit: DesignUnitV1, cache: StoreCache, parts: ReadonlySet<DesignPart>, liveOnly = false): DesignUnitView {
  const { reference, kind, title, digest, feature } = unit;
  const intent = Object.fromEntries(Object.entries(unit).filter(([key]) => !HEAD_FIELDS.includes(key)));
  const view: DesignUnitView = { reference, kind, title, digest, size: Buffer.byteLength(unit.text, 'utf8') };
  if (parts.has('intent')) view.intent = intent;
  if (parts.has('decisions')) {
    view.decisions = decisionsOf(cache.of(feature), unit)
      .filter(decision => !liveOnly || !isTerminalState(cache.stateOf(decision.reference)?.state))
      .map(decision => ({ reference: decision.reference, status: decision.kind === 'decision' ? decision.status : 'unknown' }));
  }
  if (parts.has('state')) {
    const state = cache.stateOf(reference);
    view.state = state === undefined ? null : { state: state.state, timestamp: state.timestamp, trigger: state.trigger };
  }
  if (parts.has('result')) view.result = cache.resultsOf(unit).at(-1)?.result ?? null;
  return view;
}

/** One unit as a head: reference, kind, title, digest, newest state and size of its text. */
function headOf(unit: DesignUnitV1, cache: StoreCache): DesignUnitHead {
  return { reference: unit.reference, kind: unit.kind, title: unit.title, digest: unit.digest,
    state: cache.stateOf(unit.reference)?.state ?? null, size: Buffer.byteLength(unit.text, 'utf8') };
}

/** The tokens of the answer outside its items and the list of the units left out: the read, the digest, the message and the budget. */
const ENVELOPE_RESERVE_TOKENS = 512;

/** One unit that the budget left out, with its estimated tokens. */
interface OmittedEntry {
  readonly reference: string;
  readonly tokens: number;
}

/**
 * The items that fit the budget, in their order. An item that does not fit is left out, and a later smaller item can still fit.
 * The list of the units left out counts against the ceiling too, so the answer stays below the response ceiling of dispatch.
 * An item is kept only when the kept items and the entries of each item after it, all left out, fit the ceiling.
 * Each item and each entry costs one more token for its separator.
 */
function fit<T extends { reference: string }>(items: readonly T[], budget: number, ceiling: number): { kept: T[]; omitted: OmittedEntry[]; used: number } {
  const entries = items.map(item => ({ reference: item.reference, tokens: tokensOf(item) }));
  const rest: number[] = new Array<number>(entries.length + 1).fill(0);
  for (let index = entries.length - 1; index >= 0; index -= 1) rest[index] = (rest[index + 1] ?? 0) + tokensOf(entries[index]) + 1;
  const kept: T[] = [];
  const omitted: OmittedEntry[] = [];
  let used = 0;
  let charged = 0;
  items.forEach((item, index) => {
    const entry = entries[index] ?? { reference: item.reference, tokens: tokensOf(item) };
    if (used + entry.tokens <= budget && charged + entry.tokens + 1 + (rest[index + 1] ?? 0) <= ceiling) {
      kept.push(item);
      used += entry.tokens;
      charged += entry.tokens + 1;
    } else {
      omitted.push(entry);
      charged += tokensOf(entry) + 1;
    }
  });
  return { kept, omitted, used };
}

/** The ceiling of the items and the omitted list: the response ceiling less the envelope and the fixed fields of the answer. */
function ceilingOf(fixed: unknown): number {
  return DESIGN_ECONOMY_BUDGET_TOKENS - ENVELOPE_RESERVE_TOKENS - tokensOf(fixed);
}

/** A unit view with no intent part. The file of the record holds the intent, and the ledger parts stay in the answer. */
function withoutIntent(view: DesignUnitView): DesignUnitView {
  const copy = { ...view };
  delete copy.intent;
  return copy;
}

/** The read that the arguments name, or a message that says why they name none or more than one. */
function readOf(args: DesignArguments): DesignRead | string {
  if (args.exportOffset !== undefined && args.export === undefined) return 'exportOffset requires an export.';
  const current = args.current === true;
  const named = [args.id !== undefined, args.taskId !== undefined, args.files !== undefined, args.query !== undefined, current,
    args.history !== undefined, args.export !== undefined].filter(Boolean).length;
  if (named > 1) return 'Name one read: id, taskId, files, query, current, history or export.';
  if (args.path !== undefined && !current) return 'path goes with current: pass current with path.';
  const hasPrecedentArgs = args.includeNeighbors === true || args.intentQuery !== undefined;
  if (current) return args.path === undefined ? 'A current read needs path.' : 'current';
  if (args.history !== undefined) {
    if (hasPrecedentArgs) return 'includeNeighbors and intentQuery go with context, current or find.';
    return args.featureId === undefined ? 'history' : 'A history reference names its workflow, so do not give featureId with history.';
  }
  if (args.export !== undefined) {
    if (hasPrecedentArgs) return 'includeNeighbors and intentQuery go with context, current or find.';
    return args.featureId === undefined ? 'An export needs featureId.' : 'export';
  }
  if (args.id !== undefined) {
    if (hasPrecedentArgs) return 'includeNeighbors and intentQuery go with context, current or find.';
    return args.featureId === undefined ? 'unit' : 'A unit reference names its workflow, so do not give featureId with id.';
  }
  if (args.taskId !== undefined) return args.featureId === undefined ? 'A taskId read needs featureId.' : 'context';
  if (args.files !== undefined) return 'context';
  if (args.query !== undefined) return 'find';
  if (args.intentQuery !== undefined) return 'find';
  if (args.includeNeighbors === true) return 'includeNeighbors goes with context, current or find.';
  return args.featureId === undefined
    ? 'Name one read: id, taskId, files, query, current with path, history, export, or featureId alone for an outline.' : 'outline';
}

/** The units of a unit read, and each reference that names no unit. */
function selectUnits(ids: readonly string[], eventStore: EventStore): Selection {
  const units: DesignUnitV1[] = [];
  const missing: string[] = [];
  for (const reference of ids) {
    const record = readDesignUnit(eventStore, reference);
    if (record === undefined) missing.push(reference);
    else units.push(record.unit);
  }
  return { read: 'unit', as: 'units', units: distinct(units), missing, emptyMessage: 'The store holds no unit that these references name.' };
}

/**
 * The decisions of each parent task of `task` in another workflow, and of the parents of those parents.
 * A decision that applies to a parent task, or to a requirement that it implements, reaches the child.
 * A parent task itself is not in the list. A task that the walk already read is not read again, so a cycle ends.
 */
function parentDecisionsOf(store: DesignUnitStore, task: DesignUnitV1, cache: StoreCache): DesignUnitV1[] {
  const seen = new Set<string>([task.reference]);
  const decisions: DesignUnitV1[] = [];
  const queue: { store: DesignUnitStore; task: DesignUnitV1 }[] = [{ store, task }];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const reference of linkedFrom(next.store, 'implements', next.task.reference)) {
      const hash = reference.indexOf('#');
      const parentFeature = hash > 0 ? reference.slice(0, hash) : undefined;
      if (parentFeature === undefined || parentFeature === next.task.feature || seen.has(reference)) continue;
      const parentStore = cache.of(parentFeature);
      const parent = parentStore.units.find(unit => unit.reference === reference && unit.kind === 'task');
      if (parent === undefined) continue;
      seen.add(reference);
      decisions.push(...decisionsOf(parentStore, parent));
      queue.push({ store: parentStore, task: parent });
    }
  }
  return decisions;
}

/** The context of one task: the newest design version of the task, its requirements, its decisions and the decisions of its parent tasks. */
function selectTask(feature: string, taskId: string, cache: StoreCache): Selection {
  const store = cache.of(feature);
  let task: DesignUnitV1 | undefined;
  for (const unit of store.units) {
    if (unit.kind === 'task' && unit.id === taskId && (task === undefined || unit.designVersion > task.designVersion)) task = unit;
  }
  return { read: 'context', as: 'units', units: task === undefined ? [] : distinct([...contextOfTasks(store, [task]), ...parentDecisionsOf(store, task, cache)]),
    emptyMessage: `The workflow '${feature}' holds no task '${taskId}'.` };
}

/** The context of files: each live task of the newest design version that touches one of them, with its requirements and decisions. */
function selectFiles(files: readonly string[], feature: string | undefined, eventStore: EventStore, cache: StoreCache): Selection {
  const links = eventStore.readDesignUnitLinksTo('touches', [...new Set(files.map(normalPath))])
    .filter(link => feature === undefined || link.streamId === feature);
  const tasks: DesignUnitV1[] = [];
  const context: DesignUnitV1[] = [];
  for (const streamId of [...new Set(links.map(link => link.streamId))]) {
    const store = cache.of(streamId);
    const from = new Set(links.filter(link => link.streamId === streamId).map(link => link.from));
    const live = newestUnits(store).filter(unit => unit.kind === 'task' && from.has(unit.reference)
      && !isTerminalState(cache.stateOf(unit.reference)?.state));
    tasks.push(...live);
    context.push(...contextOfTasks(store, live).filter(unit => unit.kind !== 'task' && !isTerminalState(cache.stateOf(unit.reference)?.state)));
  }
  return { read: 'context', as: 'units', units: distinct([...tasks, ...context]), emptyMessage: 'No live task touches these files.' };
}

/** The most recent verified results of live decisions on the named files, with their settlement sequence. */
export function earlierCheckedDecisions(eventStore: EventStore, feature: string, paths: readonly string[]) {
  const cache = new StoreCache(eventStore);
  const units = selectFiles(paths, undefined, eventStore, cache).units;
  return units.flatMap(unit => {
    if (unit.kind !== 'decision' || unit.feature === feature || isTerminalState(cache.stateOf(unit.reference)?.state)) return [];
    const latest = cache.resultsOf(unit).at(-1);
    return latest?.result.kind === 'decision' && latest.result.level === 'verified'
      ? [{ feature: unit.feature, id: unit.id, reference: unit.reference, sequence: latest.trigger.sequence }] : [];
  });
}

/** True when a unit is a decision whose latest settlement result verified it. */
function isVerifiedDecision(unit: DesignUnitV1, cache: StoreCache): boolean {
  if (unit.kind !== 'decision') return false;
  const latest = cache.resultsOf(unit).at(-1);
  return latest?.result.kind === 'decision' && latest.result.level === 'verified';
}

/** Runs hybrid BM25 + cosine RRF search over persisted unit embeddings. */
function runHybridPrecedentSearch(
  queryText: string,
  options: { readonly feature?: string | undefined; readonly limit: number; readonly liveOnly: boolean },
  eventStore: EventStore,
  cache: StoreCache,
): { readonly unit: DesignUnitV1; readonly precedent: DesignPrecedentHit }[] {
  const trimmed = queryText.trim();
  if (trimmed.length === 0) return [];
  const embeddingRows = readDesignUnitEmbeddings(eventStore, options.feature === undefined ? {} : { streamId: options.feature });
  const newestByStream = new Map<string, Set<string>>();
  const candidates: SemanticUnitCandidate[] = [];
  const unitByRef = new Map<string, DesignUnitV1>();
  for (const row of embeddingRows) {
    const store = cache.of(row.streamId);
    let newestRefs = newestByStream.get(row.streamId);
    if (newestRefs === undefined) {
      newestRefs = new Set(newestUnits(store).map(unit => unit.reference));
      newestByStream.set(row.streamId, newestRefs);
    }
    const unit = store.units.find(entry => entry.reference === row.reference);
    if (unit === undefined) continue;
    const live = newestRefs.has(unit.reference) && !isTerminalState(cache.stateOf(unit.reference)?.state);
    if (options.liveOnly && !live) continue;
    unitByRef.set(unit.reference, unit);
    candidates.push({
      streamId: row.streamId,
      reference: row.reference,
      kind: row.kind,
      vector: deserializeVector(row.vector, row.dims, row.quantization),
      live,
      verifiedDecision: isVerifiedDecision(unit, cache),
    });
  }
  if (candidates.length === 0) return [];
  const cleanTerms = tokenizeText(trimmed);
  const ftsTerms = cleanTerms.length > 0 ? cleanTerms : trimmed.split(/\s+/u).filter(term => term.length > 0);
  const bm25Limit = Math.max(options.limit * 3, 30);
  let bm25Hits: { readonly reference: string }[] = [];
  if (ftsTerms.length > 0) {
    try {
      const exact = eventStore.searchDesignUnits(ftsTerms, bm25Limit, options.feature);
      const relaxed = searchDesignUnitsRelaxed(eventStore, ftsTerms, bm25Limit, options.feature);
      const seen = new Set<string>();
      bm25Hits = [...exact, ...relaxed].filter(hit => (seen.has(hit.reference) ? false : (seen.add(hit.reference), true)));
    } catch {
      bm25Hits = [];
    }
  }
  const hits = hybridSearchUnits({
    query: trimmed,
    candidates,
    bm25Hits,
    limit: options.limit,
    minCosineSimilarity: DEFAULT_SEMANTIC_THRESHOLD,
    liveOnly: options.liveOnly,
  });
  return hits.flatMap((hit) => {
    const unit = unitByRef.get(hit.reference);
    if (unit === undefined) return [];
    return [{
      unit,
      precedent: {
        reference: hit.reference,
        match: hit.match,
        score: hit.score,
        ...(hit.verifiedDecision ? { verified: true } : {}),
      },
    }];
  });
}

/** Collects live units touching `files` (excluding tasks already in `seenRefs`) alongside the matched file. */
function liveUnitsForNeighborFiles(
  neighborFiles: readonly string[],
  scopeFeature: string | undefined,
  seenRefs: ReadonlySet<string>,
  eventStore: EventStore,
  cache: StoreCache,
): { readonly unit: DesignUnitV1; readonly matchedFile: string }[] {
  if (neighborFiles.length === 0) return [];
  const links = eventStore.readDesignUnitLinksTo('touches', neighborFiles)
    .filter(link => scopeFeature === undefined || link.streamId === scopeFeature);
  const matched: { readonly unit: DesignUnitV1; readonly matchedFile: string }[] = [];
  const added = new Set<string>(seenRefs);
  for (const streamId of [...new Set(links.map(link => link.streamId))]) {
    const store = cache.of(streamId);
    const streamLinks = links.filter(link => link.streamId === streamId);
    const fileByTask = new Map<string, string>();
    for (const link of streamLinks) if (!fileByTask.has(link.from)) fileByTask.set(link.from, link.to);
    const liveTasks = newestUnits(store).filter(unit => unit.kind === 'task' && fileByTask.has(unit.reference)
      && !added.has(unit.reference) && !isTerminalState(cache.stateOf(unit.reference)?.state));
    for (const task of liveTasks) {
      const via = fileByTask.get(task.reference) ?? '';
      const bundle = contextOfTasks(store, [task])
        .filter(unit => unit.reference === task.reference || (!added.has(unit.reference) && !isTerminalState(cache.stateOf(unit.reference)?.state)));
      for (const unit of bundle) {
        if (added.has(unit.reference)) continue;
        added.add(unit.reference);
        matched.push({ unit, matchedFile: via });
      }
    }
  }
  return matched;
}

/** Expands a Tier-1 selection with Tier-2 1-hop import neighbors and Tier-3 hybrid semantic precedents. */
async function expandSelectionWithPrecedents(
  base: Selection,
  seedFiles: readonly string[],
  options: {
    readonly cwd: string;
    readonly scopeFeature: string | undefined;
    readonly includeNeighbors: boolean;
    readonly intentQuery: string | undefined;
    readonly limit: number;
  },
  eventStore: EventStore,
  cache: StoreCache,
): Promise<Selection> {
  const units: DesignUnitV1[] = [...base.units];
  const seen = new Set(units.map(unit => unit.reference));
  const precedents: DesignPrecedentHit[] = units.map(unit => ({
    reference: unit.reference,
    match: 'direct',
    score: 1,
    ...(isVerifiedDecision(unit, cache) ? { verified: true } : {}),
  }));

  if (options.includeNeighbors && seedFiles.length > 0) {
    const candidateFiles =
      options.scopeFeature !== undefined
        ? [...new Set(cache.of(options.scopeFeature).units.flatMap(u => (u.kind === 'task' ? u.touches : [])))]
        : readDesignUnitTouchedPaths(eventStore);
    const neighborhood = await expandImportNeighborhood({ cwd: options.cwd, files: seedFiles, candidateFiles });
    if (base.read === 'current') {
      for (let i = units.length - 1; i >= 0; i -= 1) {
        const unit = units[i];
        if (unit === undefined) continue;
        const latest = eventStore.readDesignUnitStatesOf(unit.reference).at(-1);
        if (latest !== undefined && !isLiveState(latest.state)) {
          const removedRef = unit.reference;
          units.splice(i, 1);
          seen.delete(removedRef);
          const pIdx = precedents.findIndex(p => p.reference === removedRef);
          if (pIdx !== -1) precedents.splice(pIdx, 1);
        }
      }
    }
    const neighborFiles = neighborhood.neighbors.map(entry => entry.file);
    for (const { unit, matchedFile } of liveUnitsForNeighborFiles(neighborFiles, options.scopeFeature, seen, eventStore, cache)) {
      if (seen.has(unit.reference)) continue;
      seen.add(unit.reference);
      units.push(unit);
      precedents.push({
        reference: unit.reference,
        match: 'neighbor',
        score: 0.75,
        viaFile: matchedFile,
        ...(isVerifiedDecision(unit, cache) ? { verified: true } : {}),
      });
    }
  }

  const semanticQuery = options.intentQuery
    ?? (options.includeNeighbors ? [...seedFiles, ...base.units.slice(0, 3).map(unit => unit.title)].join(' ').trim() : '');
  if (semanticQuery.length > 0) {
    const searchLimit = Math.max(options.limit * 3, 10);
    const freshHits = runHybridPrecedentSearch(semanticQuery, {
      feature: options.scopeFeature, limit: searchLimit, liveOnly: true,
    }, eventStore, cache)
      .filter(hit => !seen.has(hit.unit.reference));
    const verifiedHits = freshHits.filter(hit => hit.precedent.verified === true);
    const selectedHits = (verifiedHits.length > 0 ? verifiedHits : freshHits).slice(0, options.limit);
    for (const hit of selectedHits) {
      seen.add(hit.unit.reference);
      units.push(hit.unit);
      precedents.push(hit.precedent);
    }
  }

  return { ...base, units, ...(precedents.length > 0 ? { precedents } : {}) };
}

/** The heads of the units matching exact FTS5 or hybrid BM25 + semantic precedent search. */
function selectFind(query: string, feature: string | undefined, limit: number, eventStore: EventStore, cache: StoreCache): Selection {
  const terms = query.split(/\s+/u).filter(term => term.length > 0);
  const units = eventStore.searchDesignUnits(terms, limit, feature)
    .map(hit => cache.of(hit.streamId).units.find(unit => unit.reference === hit.reference))
    .filter((unit): unit is DesignUnitV1 => unit !== undefined);
  return { read: 'find', as: 'heads', units, emptyMessage: `No unit holds the terms '${query}'.` };
}

/** Hybrid `find` combining FTS5 BM25 + cosine RRF and optional 1-hop neighbor expansion. */
async function selectFindHybrid(
  args: DesignArguments,
  feature: string | undefined,
  cwd: string,
  eventStore: EventStore,
  cache: StoreCache,
): Promise<Selection> {
  const query = args.query ?? '';
  const limit = args.limit ?? DEFAULT_FIND_LIMIT;
  const useHybridExplicit = args.intentQuery !== undefined || args.includeNeighbors === true;
  if (!useHybridExplicit) {
    return selectFind(query, feature, limit, eventStore, cache);
  }
  const combined = [query, args.intentQuery].filter((part): part is string => part !== undefined && part.trim().length > 0).join(' ');
  const hits = runHybridPrecedentSearch(combined, { feature, limit, liveOnly: false }, eventStore, cache);
  const units = hits.map(entry => entry.unit);
  const precedents: DesignPrecedentHit[] = hits.map(entry => entry.precedent);
  const seen = new Set(units.map(unit => unit.reference));

  if (args.includeNeighbors === true && units.length < limit) {
    const seedFiles = [...new Set(units.flatMap(unit => (unit.kind === 'task' ? unit.touches : [])))];
    if (seedFiles.length > 0) {
      const candidateFiles =
        feature !== undefined
          ? [...new Set(cache.of(feature).units.flatMap(u => (u.kind === 'task' ? u.touches : [])))]
          : readDesignUnitTouchedPaths(eventStore);
      const neighborhood = await expandImportNeighborhood({ cwd, files: seedFiles, candidateFiles });
      const neighborFiles = neighborhood.neighbors.map(entry => entry.file);
      for (const { unit, matchedFile } of liveUnitsForNeighborFiles(neighborFiles, feature, seen, eventStore, cache)) {
        if (units.length >= limit) break;
        if (seen.has(unit.reference)) continue;
        seen.add(unit.reference);
        units.push(unit);
        precedents.push({
          reference: unit.reference,
          match: 'neighbor',
          score: 0.75,
          viaFile: matchedFile,
          ...(isVerifiedDecision(unit, cache) ? { verified: true } : {}),
        });
      }
    }
  }
  return {
    read: 'find',
    as: 'heads',
    units,
    ...(precedents.length > 0 ? { precedents } : {}),
    emptyMessage: `No unit matches '${combined}'.`,
  };
}

/** The heads of the units of the newest design version of a workflow, in the order of the design record. */
function selectOutline(feature: string, cache: StoreCache): Selection {
  return { read: 'outline', as: 'heads', units: newestUnits(cache.of(feature)), emptyMessage: `The workflow '${feature}' holds no design unit.` };
}

/** The newest timestamp of a state row of a store, or the empty text for a store with no state. */
function newestTimestamp(store: DesignUnitStore): string {
  let newest = '';
  for (const state of store.states) if (state.timestamp > newest) newest = state.timestamp;
  return newest;
}

/**
 * The current units of a path. A workflow counts when a live task of its newest design version touches a file under the path.
 * The answer holds those tasks, their requirements and their decisions. Each unit is live, so no unit is superseded or revised.
 * The newest workflow comes first, by the newest state row of its store.
 */
function selectCurrent(prefix: string, feature: string | undefined, eventStore: EventStore, cache: StoreCache): Selection {
  const links = eventStore.readDesignUnitLinksUnder('touches', prefix).filter(link => feature === undefined || link.streamId === feature);
  const live = (unit: DesignUnitV1) => isLiveState(cache.stateOf(unit.reference)?.state);
  const groups: { streamId: string; newest: string; units: DesignUnitV1[] }[] = [];
  for (const streamId of [...new Set(links.map(link => link.streamId))]) {
    const store = cache.of(streamId);
    const from = new Set(links.filter(link => link.streamId === streamId).map(link => link.from));
    const tasks = newestUnits(store).filter(unit => unit.kind === 'task' && from.has(unit.reference) && live(unit));
    if (tasks.length > 0) groups.push({ streamId, newest: newestTimestamp(store), units: distinct(contextOfTasks(store, tasks)).filter(live) });
  }
  groups.sort((a, b) => (a.newest === b.newest ? a.streamId.localeCompare(b.streamId) : a.newest > b.newest ? -1 : 1));
  return { read: 'current', as: 'units', units: groups.flatMap(group => group.units),
    emptyMessage: `No live task of a local workflow touches a file under '${prefix}'.` };
}

/** Each version of the unit that a reference names, oldest design version first. The version of the reference does not limit the list. */
function selectHistory(reference: string, cache: StoreCache): Selection {
  const parts = parseUnitReference(reference);
  const store = parts === undefined ? undefined : cache.of(parts.feature);
  const units = parts === undefined || store === undefined ? [] : [...store.units, ...(store.removedUnits ?? [])]
    .filter(unit => unit.id === parts.id).sort((a, b) => a.designVersion - b.designVersion);
  return { read: 'history', as: 'versions', units, emptyMessage: `The store holds no unit that '${reference}' names.` };
}

/** The units of an export: the decisions, or each unit, of the newest design version of a workflow, in the order of the store. */
function selectExport(feature: string, kind: DesignExport, cache: StoreCache): Selection {
  const units = newestUnits(cache.of(feature)).filter(unit => kind === 'record' || unit.kind === 'decision');
  const title = kind === 'decisions' ? `# Decisions of ${feature}` : `# Design record of ${feature}`;
  const what = kind === 'decisions' ? 'decision' : 'design unit';
  return { read: 'export', as: 'export', units, exportKind: kind, title, emptyMessage: `The workflow '${feature}' holds no ${what}.` };
}

/** The fields of a ledger row that a history read adds to the trigger of a state, a result or a related row. */
interface RowFacts {
  agentId?: string;
  source?: string;
  actor?: string;
  decision?: string;
  reason?: string;
}

/** The fields of a `deviation.decided` row that name the decider: the actor, the decision and the reason. */
const DeciderSchema = z.object({ actor: z.string().optional(), decision: z.string().optional(), rationale: z.string().optional() });

/** The actor, the decision and the reason of a `deviation.decided` row, or no field for another row. */
function deciderOf(type: string, data: unknown): Pick<RowFacts, 'actor' | 'decision' | 'reason'> {
  if (type !== 'deviation.decided') return {};
  const parsed = DeciderSchema.safeParse(data);
  if (!parsed.success) return {};
  const { actor, decision, rationale } = parsed.data;
  return { ...(actor === undefined ? {} : { actor }), ...(decision === undefined ? {} : { decision }), ...(rationale === undefined ? {} : { reason: rationale }) };
}

/** The ledger rows of the store, read one time each. A row gives the agent id, the source and the decider of a state change. */
class LedgerRowCache {
  private readonly rows = new Map<string, RowFacts>();

  constructor(private readonly eventStore: EventStore) {}

  async of(streamId: string, sequence: number): Promise<RowFacts> {
    const key = `${streamId}\u0000${sequence}`;
    let row = this.rows.get(key);
    if (row === undefined) {
      const [event] = await this.eventStore.query(streamId, { sinceSequence: sequence - 1, limit: 1 });
      row = event?.sequence === sequence
        ? { ...(event.agentId === undefined ? {} : { agentId: event.agentId }), ...(event.source === undefined ? {} : { source: event.source }),
          ...deciderOf(event.type, event.data) }
        : {};
      this.rows.set(key, row);
    }
    return row;
  }
}

/** The person approved the default of a decision or answered it. The agent makes a delegated choice. */
function actorOf(unit: DesignUnitV1): DesignUnitVersion['actor'] {
  if (unit.kind !== 'decision') return undefined;
  return { kind: unit.status === 'delegated' ? 'agent' : 'person', status: unit.status };
}

/**
 * One version of a unit with the parts that the caller asked for, each change of its state and the actor of a decision.
 * The related rows of the unit come apart from the changes, each with the actor and the reason of its ledger row.
 * With the result part, the version also holds each result that a settlement set.
 */
async function versionOf(unit: DesignUnitV1, cache: StoreCache, ledger: LedgerRowCache, parts: ReadonlySet<DesignPart>): Promise<DesignUnitVersion> {
  const changes: DesignStateChange[] = [];
  for (const state of cache.statesOf(unit.reference)) {
    const row = await ledger.of(state.trigger.streamId, state.trigger.sequence);
    const supersededBy = state.state === 'superseded' ? cache.supersedingOf(state.trigger.streamId, unit.reference) : [];
    changes.push({ state: state.state, timestamp: state.timestamp, trigger: { ...state.trigger, ...row },
      ...(supersededBy.length === 0 ? {} : { supersededBy }) });
  }
  const related: DesignRelatedChange[] = [];
  for (const entry of cache.relatedOf(unit)) {
    const row = await ledger.of(entry.trigger.streamId, entry.trigger.sequence);
    related.push({ timestamp: entry.timestamp, trigger: { ...entry.trigger, ...row } });
  }
  const results: DesignResultChange[] = [];
  for (const entry of parts.has('result') ? cache.resultsOf(unit) : []) {
    const row = await ledger.of(entry.trigger.streamId, entry.trigger.sequence);
    results.push({ result: entry.result, timestamp: entry.timestamp, trigger: { ...entry.trigger, ...row } });
  }
  const actor = actorOf(unit);
  return { ...viewOf(unit, cache, parts), designVersion: unit.designVersion, changes, related,
    ...(parts.has('result') ? { results } : {}), ...(actor === undefined ? {} : { actor }) };
}

/** A bullet list line for each field of a block that has a value. */
function lines(entries: readonly (readonly [string, string | undefined])[]): string {
  return entries.filter((entry): entry is readonly [string, string] => entry[1] !== undefined)
    .map(([label, value]) => `- ${label}: ${value}`).join('\n');
}

/** The markdown of one unit in an export, with its reference, its digest and the state that the store holds. */
function blockOf(unit: DesignUnitV1, cache: StoreCache): ExportBlock {
  const state = cache.stateOf(unit.reference)?.state ?? 'none';
  const tag = `\`${unit.reference}\` (${unit.digest})`;
  let markdown: string;
  if (unit.kind === 'decision') {
    const choice = unit.status === 'answered' ? unit.answer : unit.status === 'approved' ? unit.default : undefined;
    markdown = `### ${unit.id}: ${unit.question}\n\n${lines([
      ['Decision', choice], ['Delegated, with the default', unit.status === 'delegated' ? unit.default : undefined],
      ['Status', unit.status], ['Applies to', unit.appliesTo.map(target => `\`${target}\``).join(', ')],
      ['Round', String(unit.round)], ['State', state], ['Reference', tag],
    ])}`;
  } else {
    const heading = unit.kind === 'task' ? `${unit.id}: ${unit.title}` : unit.title;
    const touches = unit.kind === 'task' && unit.touches.length > 0 ? unit.touches.map(file => `\`${file}\``).join(', ') : undefined;
    markdown = `### ${heading}\n\n${unit.text}\n\n${lines([['Kind', unit.kind], ['Touches', touches], ['State', state], ['Reference', tag]])}`;
  }
  return { reference: unit.reference, digest: unit.digest, markdown };
}

/** The selection of the read that the arguments name. */
async function selectionOf(
  read: DesignRead,
  args: DesignArguments,
  prefix: string | undefined,
  cwd: string,
  eventStore: EventStore,
  cache: StoreCache,
): Promise<Selection> {
  const feature = args.featureId;
  const expand = args.includeNeighbors === true || args.intentQuery !== undefined;
  const precedentLimit = args.limit ?? DEFAULT_PRECEDENT_LIMIT;
  switch (read) {
    case 'unit': return selectUnits(args.id ?? [], eventStore);
    case 'find': return selectFindHybrid(args, feature, cwd, eventStore, cache);
    case 'outline': return selectOutline(feature ?? '', cache);
    case 'current': {
      const base = selectCurrent(prefix ?? '', feature, eventStore, cache);
      if (!expand) return base;
      const seedFiles = [...new Set([
        ...base.units.flatMap(unit => (unit.kind === 'task' ? unit.touches : [])),
        ...(prefix !== undefined && !prefix.endsWith('/') ? [prefix] : []),
      ])];
      return expandSelectionWithPrecedents(base, seedFiles, {
        cwd, scopeFeature: feature, includeNeighbors: args.includeNeighbors === true,
        intentQuery: args.intentQuery, limit: precedentLimit,
      }, eventStore, cache);
    }
    case 'history': return selectHistory(args.history ?? '', cache);
    case 'export': return selectExport(feature ?? '', args.export ?? 'decisions', cache);
    case 'context': {
      if (args.taskId !== undefined) {
        const base = selectTask(feature ?? '', args.taskId, cache);
        if (!expand) return base;
        const seedFiles = [...new Set(base.units.flatMap(unit => (unit.kind === 'task' ? unit.touches : [])))];
        return expandSelectionWithPrecedents(base, seedFiles, {
          cwd, scopeFeature: undefined, includeNeighbors: args.includeNeighbors === true,
          intentQuery: args.intentQuery, limit: precedentLimit,
        }, eventStore, cache);
      }
      const files = args.files ?? [];
      const base = selectFiles(files, feature, eventStore, cache);
      if (!expand) return base;
      return expandSelectionWithPrecedents(base, files.map(normalPath), {
        cwd, scopeFeature: feature, includeNeighbors: args.includeNeighbors === true,
        intentQuery: args.intentQuery, limit: precedentLimit,
      }, eventStore, cache);
    }
  }
}

/** The workflows whose store a read opens by name. Their ledger rows are folded first when the store holds none of their rows. */
function namedFeatures(args: DesignArguments): string[] {
  const features = new Set<string>();
  if (args.featureId !== undefined) features.add(args.featureId);
  for (const reference of [...(args.id ?? []), ...(args.history === undefined ? [] : [args.history])]) {
    const feature = parseUnitReference(reference)?.feature;
    if (feature !== undefined) features.add(feature);
  }
  return [...features];
}

/** The longest reason of an incomplete stream in an answer, so that the list stays small against the response ceiling. */
const MAX_REASON_CHARS = 500;

/**
 * True when a read can hold units of any stream: a find, a current read or a context of files with no `featureId`.
 * Also true when a task context read requests cross-workflow neighbors or semantic precedents.
 */
function readsEveryStream(read: DesignRead, args: DesignArguments): boolean {
  if (read === 'context' && args.taskId !== undefined && (args.includeNeighbors === true || args.intentQuery !== undefined)) {
    return true;
  }
  if (args.featureId !== undefined) return false;
  return read === 'find' || read === 'current' || (read === 'context' && args.taskId === undefined);
}

/**
 * Each stream that the read touches whose unit store is not complete, with the capsule version and the reason.
 * A read never gives an answer from an incomplete store as a complete answer. A complete store adds nothing.
 */
function incompleteOf(read: DesignRead, args: DesignArguments, cache: StoreCache, eventStore: EventStore): DesignIncompleteStream[] {
  const touched = new Set([...namedFeatures(args), ...cache.touched]);
  const every = readsEveryStream(read, args);
  return eventStore.readIncompleteDesignUnitFolds()
    .filter(fold => every || touched.has(fold.streamId))
    .map(fold => ({ streamId: fold.streamId, capsuleVersion: fold.capsuleVersion ?? null,
      reason: (fold.reason ?? 'The fold of the stream did not read each prepared record.').slice(0, MAX_REASON_CHARS) }));
}

/** The message of an answer that touches a stream whose unit store is not complete. */
function incompleteMessage(incomplete: readonly DesignIncompleteStream[]): string {
  const list = incomplete.map(entry => `'${entry.streamId}'${entry.capsuleVersion === null ? '' : ` (capsule v${entry.capsuleVersion})`}`).join(', ');
  return `The answer is not complete: the unit store of ${list} lacks units of a prepared record that the fold cannot read.`;
}

/** True when a value names a read, not a message that refuses the arguments. */
function isDesignRead(value: string): value is DesignRead {
  return DESIGN_READS.some(read => read === value);
}

/** The sha256 digest of the bytes of a record, as `sha256sum` gives it for the file. */
function recordDigest(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** The bytes of the file at a record path under the base directory. A path that leaves the base, or no file, gives `undefined`. */
async function fileBytes(base: string, reference: string): Promise<Buffer | undefined> {
  const root = path.resolve(base);
  const target = path.resolve(root, reference);
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  try {
    return await readFile(target);
  } catch {
    return undefined;
  }
}

/**
 * The pointer to the file of the record when the file read is cheaper than the answer, or `undefined`.
 * The file read is cheaper for a record under 4 KB, or for an answer of more than half of the bytes of the record.
 * The rule applies only to a read of unit text whose units all come from one design record.
 * A read of units with no intent part gives no units here, so it never points to the file.
 * The file under the base directory must hold the bytes of the record, so a worktree with no docs mount still gets the units.
 */
async function fileReadOf(
  read: DesignRead, units: readonly DesignUnitV1[], answer: unknown, base: string, eventStore: EventStore,
): Promise<DesignFileRead | undefined> {
  if (!TEXT_READS.has(read) || units.length === 0) return undefined;
  const sources = new Set(units.map(unit => `${unit.feature}@${unit.designVersion}`));
  const [first] = units;
  if (sources.size !== 1 || first === undefined) return undefined;
  const record = await readPreparedDesignRecord(eventStore, first.feature, first.designVersion);
  if (record === undefined) return undefined;
  const recordBytes = Buffer.from(record.text, 'utf8');
  const answerBytes = Buffer.byteLength(JSON.stringify(answer), 'utf8');
  const reason = recordBytes.length < SMALL_RECORD_BYTES ? 'small-record'
    : answerBytes * 2 > recordBytes.length ? 'large-answer' : undefined;
  if (reason === undefined) return undefined;
  const digest = recordDigest(recordBytes);
  const onDisk = await fileBytes(base, record.reference);
  if (onDisk === undefined || recordDigest(onDisk) !== digest) return undefined;
  return { path: record.reference, digest, bytes: recordBytes.length, answerBytes, reason };
}

/** The message of an answer that points to the file of the record. */
function fileReadMessage(file: DesignFileRead): string {
  const why = file.reason === 'small-record'
    ? `the record is under ${SMALL_RECORD_BYTES} bytes`
    : `the answer is ${file.answerBytes} bytes, more than half of the ${file.bytes} bytes of the record`;
  return `The file read is cheaper: ${why}. Read ${file.path}, and compare its digest with ${file.digest}.`;
}

/** Runs `design`. The first export page keeps the file pointer small. Later pages spend the requested budget on the index. */
export async function handleDesign(raw: Record<string, unknown>, ctx: DispatchContext): Promise<ToolResult> {
  const parsed = DesignArgumentsSchema.safeParse(raw);
  if (!parsed.success) return invalid(parsed.error.message);
  const args = parsed.data;
  const named = readOf(args);
  if (!isDesignRead(named)) return invalid(named);
  const references = [...(args.id ?? []), ...(args.history === undefined ? [] : [args.history])];
  const malformed = references.filter(reference => parseUnitReference(reference) === undefined);
  if (malformed.length > 0) return invalid(`Each unit reference is <feature>#<id> or <feature>#<id>@<version>: ${malformed.join(', ')}.`);
  const prefix = args.path === undefined ? undefined : normalPath(args.path);
  if (prefix === '') return invalid('A current path names a file or a directory of the repository.');
  const { eventStore } = ctx;
  try {
    const features = readsEveryStream(named, args) ? eventStore.pendingDesignUnitStreams() : namedFeatures(args);
    for (const feature of features) await backfillDesignUnits(eventStore, feature);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: { code: 'CUSTODY_CORRUPT', message: `The design units cannot be folded from custody: ${message}` } };
  }
  const cwd = ctx.cwd ?? process.cwd();
  const cache = new StoreCache(eventStore);
  const selection = await selectionOf(named, args, prefix, cwd, eventStore, cache);
  const parts = new Set<DesignPart>(args.parts ?? DESIGN_PARTS);
  const budget = args.budget ?? DESIGN_DEFAULT_BUDGET_TOKENS;
  const empty = selection.units.length === 0;
  const missing = selection.missing !== undefined && selection.missing.length > 0 ? { missing: [...selection.missing] } : {};
  let body: Record<string, unknown>;
  let used: number;
  let omitted: OmittedEntry[];
  const blocks = selection.as === 'export' ? selection.units.map(unit => blockOf(unit, cache)) : [];
  const versions: DesignUnitVersion[] = [];
  if (selection.as === 'versions') {
    const ledger = new LedgerRowCache(eventStore);
    for (const unit of selection.units) versions.push(await versionOf(unit, cache, ledger, parts));
  }
  const heads = selection.as === 'heads' ? selection.units.map(unit => headOf(unit, cache)) : [];
  const views = selection.as === 'units' ? selection.units.map(unit => viewOf(unit, cache, parts, named === 'current' || args.files !== undefined)) : [];
  const incomplete = incompleteOf(named, args, cache, eventStore);
  const flagged = incomplete.length > 0 ? { incomplete } : {};
  const fixed = { ...missing, ...flagged, ...(incomplete.length > 0 ? { message: incompleteMessage(incomplete) } : {}) };
  const textUnits = selection.as === 'export' || (selection.as === 'units' && parts.has('intent')) ? selection.units : [];
  let fileRead: DesignFileRead | undefined;
  try {
    fileRead = await fileReadOf(named, textUnits, selection.as === 'export' ? blocks : views, cwd, eventStore);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, error: { code: 'CUSTODY_CORRUPT', message: `The design record cannot be read from custody: ${message}` } };
  }
  const ceiling = ceilingOf({
    ...fixed, fileRead, title: selection.title,
    ...(selection.precedents !== undefined ? { precedents: selection.precedents } : {}),
  });
  if (selection.as === 'export') {
    if (fileRead || args.exportOffset !== undefined) {
      const offset = args.exportOffset ?? 0;
      if (offset > blocks.length) return invalid('The export offset exceeds the number of units.');
      const pageBudget = args.exportOffset === undefined ? Math.min(100, budget) : budget;
      const exported = [];
      used = 0;
      omitted = [];
      for (const { reference, digest } of blocks.slice(offset)) {
        const entry = { reference, digest };
        const cost = tokensOf(entry) + 1;
        if (exported.length && used + cost > pageBudget) break;
        if (cost > budget) return invalid('The export budget cannot fit one reference and digest. Increase the budget.');
        exported.push(entry);
        used += cost;
      }
      const next = offset + exported.length;
      body = { export: selection.exportKind, exported, ...(fileRead ? { fileRead } : {}),
        ...(next < blocks.length ? { nextExportOffset: next } : {}) };
    } else {
      const fitted = fit(blocks, budget, ceiling);
      ({ used, omitted } = fitted);
      const markdown = [selection.title ?? '', ...fitted.kept.map(block => block.markdown)].join('\n\n') + '\n';
      body = { export: selection.exportKind, markdown, exported: fitted.kept.map(({ reference, digest }) => ({ reference, digest })) };
    }
  } else {
    const items = selection.as === 'versions' ? versions : selection.as === 'heads' ? heads : fileRead ? views.map(withoutIntent) : views;
    const fitted = fit<DesignUnitVersion | DesignUnitHead | DesignUnitView>(items, budget, ceiling);
    ({ used, omitted } = fitted);
    const keptRefs = new Set(fitted.kept.map(item => item.reference));
    const keptPrecedents = selection.precedents?.filter(entry => keptRefs.has(entry.reference));
    body = {
      [selection.as]: fitted.kept,
      ...(fileRead ? { fileRead } : {}),
      ...(keptPrecedents !== undefined && keptPrecedents.length > 0 ? { precedents: keptPrecedents } : {}),
    };
  }
  if (tokensOf({ ...body, omitted, ...fixed }) > DESIGN_ECONOMY_BUDGET_TOKENS - ENVELOPE_RESERVE_TOKENS) {
    return invalid('This selection exceeds the response ceiling, including the references of omitted units. Narrow the read by task, file or unit ID.');
  }
  const digest = `sha256:${contentDigest({ read: named, ...body, omitted, ...missing, ...flagged })}`;
  if (args.ifDigest === digest) return { success: true, data: { read: named, digest, unchanged: true, ...flagged } };
  const messages = [...(incomplete.length > 0 ? [incompleteMessage(incomplete)] : []), ...(fileRead ? [fileReadMessage(fileRead)] : []), ...(empty ? [selection.emptyMessage] : [])];
  return { success: true, data: {
    read: named, digest, empty, ...(messages.length > 0 ? { message: messages.join(' ') } : {}),
    ...body, omitted, ...missing, ...flagged, budget: { tokens: budget, used },
  } };
}
