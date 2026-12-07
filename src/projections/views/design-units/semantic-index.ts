/**
 * Deterministic local quantized semantic sketch and BM25 + Cosine Reciprocal Rank Fusion (RRF).
 * Builds L2-normalized 256-dimensional `Int8Array` vectors from identifier stems, subword n-grams,
 * bigrams, and software domain concept clusters with zero external model daemon.
 */

/** Model identifier for the built-in deterministic local sketch. */
export const LOCAL_EMBEDDING_MODEL = 'remit-local-sketch-v1';

/** Vector dimension of the built-in semantic sketch. */
export const LOCAL_EMBEDDING_DIMS = 256;

/** Quantization tag stored alongside `Int8Array` vectors in SQLite. */
export const LOCAL_EMBEDDING_QUANTIZATION = 'int8';

/** Minimum cosine similarity required for a semantic-only precedent hit. */
export const DEFAULT_SEMANTIC_THRESHOLD = 0.24;

/** Default RRF smoothing constant. */
const DEFAULT_RRF_K = 60;

/** Common short words excluded from token and concept indexing. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'do', 'does',
  'each', 'for', 'from', 'had', 'has', 'have', 'if', 'in', 'into', 'is', 'it', 'its', 'may',
  'must', 'no', 'not', 'of', 'on', 'one', 'or', 'our', 'per', 'should', 'so', 'such', 'than',
  'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'to',
  'two', 'use', 'used', 'using', 'via', 'was', 'were', 'when', 'where', 'which', 'while',
  'who', 'will', 'with', 'without', 'would', 'your',
]);

/** Canonical software domain concept clusters mapping related vocabulary onto shared axes. */
const CONCEPT_CLUSTERS: Readonly<Record<string, readonly string[]>> = {
  idempotency_replay: [
    'idempotency', 'idempotent', 'duplicate', 'duplicates', 'duplicated', 'dedup', 'dedupe',
    'deduplicate', 'deduplication', 'replay', 'replays', 'replayed', 'retry', 'retries',
    'retried', 'retrying', 'original', 'receipt', 'receipts', 'once', 'repeat', 'repeated',
    'claim', 'claims', 'noop', 'collapse', 'collapses',
  ],
  webhook_event: [
    'webhook', 'webhooks', 'callback', 'callbacks', 'event', 'events', 'hook', 'hooks',
    'payload', 'payloads', 'delivery', 'deliver', 'dispatch', 'notify', 'notification',
    'notifications', 'subscribe', 'subscription', 'listener',
  ],
  payment_ledger: [
    'payment', 'payments', 'pay', 'billing', 'invoice', 'invoices', 'charge', 'charges',
    'refund', 'refunds', 'checkout', 'stripe', 'ledger', 'transaction', 'transactions',
    'balance', 'settlement', 'settle', 'settled', 'receipt', 'receipts',
  ],
  auth_session: [
    'auth', 'authenticate', 'authentication', 'authorize', 'authorization', 'oauth', 'oidc',
    'jwt', 'token', 'tokens', 'session', 'sessions', 'cookie', 'cookies', 'credential',
    'credentials', 'login', 'logout', 'refresh', 'renewal', 'renew', 'expiry', 'expire',
    'expired', 'ttl', 'rbac', 'permission', 'permissions', 'scope', 'acl', 'bearer',
  ],
  concurrency_locking: [
    'lock', 'locks', 'locking', 'mutex', 'semaphore', 'atomic', 'atomically', 'race',
    'concurrent', 'concurrency', 'serial', 'serialize', 'serialization', 'contention',
    'deadlock', 'optimistic', 'occ', 'cas', 'queue', 'queued',
  ],
  persistence_sqlite: [
    'sqlite', 'sql', 'db', 'database', 'table', 'tables', 'row', 'rows', 'schema',
    'ddl', 'changeset', 'alter', 'rollback', 'revert', 'downgrade', 'upgrade',
    'index', 'fts', 'fts5', 'wal', 'pragma', 'query', 'store', 'storage', 'persist',
    'persisted', 'persistence',
  ],
  cache_memo: [
    'cache', 'cached', 'caching', 'memo', 'memoize', 'memoized', 'evict', 'eviction',
    'invalidate', 'invalidation', 'stale', 'etag', 'snapshot',
  ],
  rate_limit_backoff: [
    'ratelimit', 'throttle', 'throttling', 'quota', 'bucket', 'backoff', 'jitter',
    'circuit', 'breaker', 'timeout', 'deadline', 'bound', 'bounded', 'limit', 'limits',
  ],
  validation_schema: [
    'validate', 'validation', 'valid', 'invalid', 'schema', 'schemas', 'zod', 'parse',
    'parser', 'sanitize', 'sanitization', 'strict', 'constraint', 'constraints', 'invariant',
    'invariants', 'guard', 'guards', 'admissibility', 'refuse', 'refusal',
  ],
  crypto_integrity: [
    'hash', 'hashes', 'sha256', 'digest', 'digests', 'merkle', 'hmac', 'sign', 'signature',
    'verify', 'verification', 'tamper', 'corrupt', 'corruption', 'custody', 'immutable',
    'immutability', 'encrypt', 'encryption', 'decrypt', 'secret', 'secrets',
  ],
  error_recovery: [
    'error', 'errors', 'fail', 'failure', 'failed', 'recover', 'recovery', 'compensate',
    'compensation', 'abort', 'rollback', 'reset', 'fallback', 'graceful', 'degrade', 'degraded',
  ],
  api_transport: [
    'http', 'https', 'rest', 'graphql', 'rpc', 'grpc', 'mcp', 'endpoint', 'endpoints',
    'route', 'routes', 'handler', 'handlers', 'middleware', 'request', 'response', 'status',
    'header', 'headers', 'cors', 'webhook',
  ],
  filesystem_git: [
    'file', 'files', 'path', 'paths', 'dir', 'directory', 'fs', 'read', 'write', 'worktree',
    'git', 'branch', 'commit', 'merge', 'diff', 'repo', 'repository',
  ],
  testing_verification: [
    'test', 'tests', 'testing', 'spec', 'specs', 'assert', 'assertion', 'oracle', 'probe',
    'mutation', 'kill', 'coverage', 'mock', 'stub', 'fixture', 'verify', 'verified',
  ],
  workflow_capsule: [
    'workflow', 'workflows', 'capsule', 'capsules', 'prepare', 'settle', 'task', 'tasks',
    'decision', 'decisions', 'requirement', 'requirements', 'deviation', 'supersede',
    'superseded', 'revise', 'revised', 'phase', 'stage',
  ],
  search_ranking: [
    'search', 'find', 'rank', 'ranking', 'score', 'cosine', 'similarity', 'bm25', 'fts5',
    'rrf', 'fusion', 'embedding', 'embeddings', 'vector', 'semantic', 'precedent',
    'precedents', 'neighbor', 'neighbors', 'graph',
  ],
  pagination_streaming: [
    'page', 'pagination', 'offset', 'cursor', 'stream', 'streaming', 'ndjson', 'chunk',
    'batch', 'budget', 'economy', 'truncate', 'omitted',
  ],
  observability_telemetry: [
    'log', 'logs', 'logging', 'metric', 'metrics', 'trace', 'tracing', 'span', 'telemetry',
    'audit', 'liveness', 'health', 'doctor',
  ],
};

/** Reverse lookup from normalized token or stem to matching concept cluster names. */
const TOKEN_TO_CONCEPTS: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  const add = (key: string, concept: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(concept)) list.push(concept);
    map.set(key, list);
  };
  for (const [concept, words] of Object.entries(CONCEPT_CLUSTERS)) {
    for (const word of words) {
      add(word, concept);
      add(stemToken(word), concept);
    }
  }
  return map;
})();

/** Lightweight deterministic suffix stemmer for English and code identifiers. */
export function stemToken(raw: string): string {
  const token = raw.toLowerCase();
  if (token.length <= 3) return token;
  if (token.endsWith('ies') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ied') && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith('ation') && token.length > 7) return token.slice(0, -5);
  if (token.endsWith('ment') && token.length > 6) return token.slice(0, -4);
  if (token.endsWith('ness') && token.length > 6) return token.slice(0, -4);
  if (token.endsWith('ity') && token.length > 5) return token.slice(0, -3);
  if (token.endsWith('ing') && token.length > 5) return token.slice(0, -3);
  if (token.endsWith('ed') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('es') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('ly') && token.length > 4) return token.slice(0, -2);
  if (token.endsWith('s') && !token.endsWith('ss') && token.length > 3) return token.slice(0, -1);
  return token;
}

/** Splits text into lowercase identifier and word tokens, breaking camelCase and punctuation. */
export function tokenizeText(text: string): string[] {
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const matches = expanded.toLowerCase().match(/[a-z0-9]+/gu);
  if (matches === null) return [];
  return matches.filter(token => token.length >= 2 && !STOP_WORDS.has(token));
}

/** Deterministic 32-bit FNV-1a hash with an independent seed mix. */
function hash32(text: string, seed: number): number {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  return (hash ^ (hash >>> 16)) >>> 0;
}

/** Accumulates weighted features from one text segment into a feature weight map. */
function collectFeatures(text: string, sourceWeight: number, features: Map<string, number>): void {
  const tokens = tokenizeText(text);
  const stems: string[] = [];
  const add = (key: string, weight: number) => {
    features.set(key, (features.get(key) ?? 0) + weight);
  };
  for (const token of tokens) {
    const stem = stemToken(token);
    stems.push(stem);
    add(`t:${stem}`, 1.8 * sourceWeight);
    if (stem.length >= 3) {
      const padded = `#${stem}#`;
      for (let i = 0; i <= padded.length - 3; i += 1) add(`g3:${padded.slice(i, i + 3)}`, 0.25 * sourceWeight);
      for (let i = 0; i <= padded.length - 4; i += 1) add(`g4:${padded.slice(i, i + 4)}`, 0.2 * sourceWeight);
    }
    const concepts = TOKEN_TO_CONCEPTS.get(token) ?? TOKEN_TO_CONCEPTS.get(stem);
    if (concepts !== undefined) {
      for (const concept of concepts) add(`c:${concept}`, 3.5 * sourceWeight);
    }
  }
  for (let i = 0; i + 1 < stems.length; i += 1) {
    add(`b:${stems[i]}_${stems[i + 1]}`, 0.9 * sourceWeight);
  }
}

/** Options enriching a unit sketch with structural fields. */
export interface SketchOptions {
  readonly kind?: string;
  readonly touches?: readonly string[];
  readonly status?: string;
}

/**
 * Encodes a design unit's title, body text, and optional structural metadata into an L2-normalized
 * 256-dimensional quantized `Int8Array` semantic sketch. 100% deterministic and zero-daemon.
 */
export function encodeSemanticSketch(title: string, text: string, options: SketchOptions = {}): Int8Array {
  const features = new Map<string, number>();
  collectFeatures(title, 1.5, features);
  collectFeatures(text, 1.0, features);
  if (options.touches !== undefined && options.touches.length > 0) {
    collectFeatures(options.touches.join(' '), 0.8, features);
  }
  if (options.kind !== undefined) features.set(`k:${options.kind}`, 0.5);
  if (options.status !== undefined) features.set(`s:${options.status}`, 0.4);

  const dense = new Float32Array(LOCAL_EMBEDDING_DIMS);
  for (const [key, rawWeight] of features) {
    const weight = rawWeight <= 1 ? rawWeight : (key.startsWith('c:') ? 2.4 * (1 + Math.log(rawWeight)) : 1 + Math.log(rawWeight));
    const h1 = hash32(key, 0x9e3779b9);
    const h2 = hash32(key, 0x85ebca6b);
    const idx1 = h1 % LOCAL_EMBEDDING_DIMS;
    const sign1 = (h1 & 0x80000000) === 0 ? 1 : -1;
    const idx2 = h2 % LOCAL_EMBEDDING_DIMS;
    const sign2 = (h2 & 0x80000000) === 0 ? 1 : -1;
    dense[idx1] = (dense[idx1] ?? 0) + sign1 * weight;
    dense[idx2] = (dense[idx2] ?? 0) + sign2 * weight;
  }

  let normSq = 0;
  for (let i = 0; i < LOCAL_EMBEDDING_DIMS; i += 1) {
    const val = dense[i] ?? 0;
    normSq += val * val;
  }
  const quantized = new Int8Array(LOCAL_EMBEDDING_DIMS);
  if (normSq === 0) return quantized;
  const invNorm = 1 / Math.sqrt(normSq);
  for (let i = 0; i < LOCAL_EMBEDDING_DIMS; i += 1) {
    const scaled = Math.round((dense[i] ?? 0) * invNorm * 127);
    quantized[i] = Math.max(-127, Math.min(127, scaled));
  }
  return quantized;
}

/** Encodes a free-text query into the same quantized semantic vector space as unit sketches. */
export function encodeQuerySketch(query: string): Int8Array {
  return encodeSemanticSketch('', query);
}

/** Serializes an `Int8Array` or `Float32Array` vector to raw bytes for SQLite `BLOB` storage. */
export function serializeVector(vector: Int8Array | Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength).slice();
}

/** Deserializes a SQLite `BLOB` into an `Int8Array` or `Float32Array` matching its quantization. */
export function deserializeVector(blob: Uint8Array, dims: number, quantization: string): Int8Array | Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  if (quantization === 'f32') {
    if (copy.byteLength < dims * 4) throw new Error(`Expected at least ${dims * 4} bytes for f32 vector, got ${copy.byteLength}.`);
    return new Float32Array(copy.buffer, 0, dims);
  }
  if (copy.byteLength < dims) throw new Error(`Expected at least ${dims} bytes for int8 vector, got ${copy.byteLength}.`);
  return new Int8Array(copy.buffer, 0, dims);
}

/** Cosine similarity in `[-1, 1]` between two numeric vectors, or `0` when norms or lengths fail. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** One ranked entry in a retrieval leg for Reciprocal Rank Fusion. */
export interface RankedEntry {
  readonly reference: string;
  readonly weight?: number;
}

/**
 * Combines multiple ranked lists via Reciprocal Rank Fusion: `sum_r (weight_r / (k + rank_r))`.
 * Ranks are 1-based. Duplicate references within one list keep their earliest rank.
 */
export function reciprocalRankFusion(
  rankings: ReadonlyArray<readonly RankedEntry[]>,
  k = DEFAULT_RRF_K,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of rankings) {
    const seen = new Set<string>();
    let rank = 0;
    for (const entry of list) {
      if (seen.has(entry.reference)) continue;
      seen.add(entry.reference);
      rank += 1;
      const weight = entry.weight ?? 1;
      scores.set(entry.reference, (scores.get(entry.reference) ?? 0) + weight / (k + rank));
    }
  }
  return scores;
}

/** Candidate unit with its stored embedding and lifecycle metadata for hybrid ranking. */
export interface SemanticUnitCandidate {
  readonly streamId: string;
  readonly reference: string;
  readonly kind: string;
  readonly vector: ArrayLike<number>;
  readonly live: boolean;
  readonly verifiedDecision?: boolean;
}

/** One hybrid search hit with fused RRF score, cosine similarity, and retrieval provenance. */
export interface HybridSearchHit {
  readonly streamId: string;
  readonly reference: string;
  readonly score: number;
  readonly cosine: number;
  readonly bm25Rank?: number;
  readonly match: 'hybrid' | 'semantic';
  readonly verifiedDecision: boolean;
}

/** Parameters for hybrid BM25 + semantic vector search with live and verified decision boosting. */
export interface HybridSearchParams {
  readonly query: string;
  readonly candidates: readonly SemanticUnitCandidate[];
  readonly bm25Hits: readonly { readonly reference: string }[];
  readonly limit: number;
  readonly minCosineSimilarity?: number;
  readonly queryVector?: ArrayLike<number>;
  readonly liveOnly?: boolean;
}

/**
 * Ranks design units by combining FTS5 BM25 hits and cosine similarity through Reciprocal Rank Fusion.
 * Live units and verified decisions receive deterministic ranking priority among matched candidates.
 */
export function hybridSearchUnits(params: HybridSearchParams): HybridSearchHit[] {
  const minCosine = params.minCosineSimilarity ?? DEFAULT_SEMANTIC_THRESHOLD;
  const queryVec = params.queryVector ?? encodeQuerySketch(params.query);
  const byRef = new Map(params.candidates.map(candidate => [candidate.reference, candidate]));

  const bm25Rank = new Map<string, number>();
  const bm25List: RankedEntry[] = [];
  for (const hit of params.bm25Hits) {
    const candidate = byRef.get(hit.reference);
    if (candidate === undefined || (params.liveOnly === true && !candidate.live)) continue;
    if (!bm25Rank.has(hit.reference)) {
      bm25Rank.set(hit.reference, bm25List.length + 1);
      bm25List.push({ reference: hit.reference, weight: 1.0 });
    }
  }

  const scoredCosine: { reference: string; cosine: number; candidate: SemanticUnitCandidate }[] = [];
  for (const candidate of params.candidates) {
    if (params.liveOnly === true && !candidate.live) continue;
    const cosine = cosineSimilarity(queryVec, candidate.vector);
    if (cosine >= minCosine || bm25Rank.has(candidate.reference)) {
      scoredCosine.push({ reference: candidate.reference, cosine, candidate });
    }
  }

  scoredCosine.sort((a, b) => (b.cosine !== a.cosine ? b.cosine - a.cosine : a.reference.localeCompare(b.reference)));
  const semanticList: RankedEntry[] = scoredCosine
    .filter(entry => entry.cosine >= minCosine)
    .map(entry => ({ reference: entry.reference, weight: 1.0 }));

  const rrf = reciprocalRankFusion([bm25List, semanticList]);
  const cosineByRef = new Map(scoredCosine.map(entry => [entry.reference, entry.cosine]));

  const hits: HybridSearchHit[] = [];
  for (const [reference, baseScore] of rrf) {
    const candidate = byRef.get(reference);
    if (candidate === undefined) continue;
    const cosine = cosineByRef.get(reference) ?? 0;
    const rank = bm25Rank.get(reference);
    if (rank === undefined && cosine < minCosine) continue;
    const verifiedDecision = candidate.kind === 'decision' && candidate.verifiedDecision === true;
    const liveFactor = candidate.live ? 1.15 : 0.7;
    const verifiedFactor = verifiedDecision ? 1.25 : 1.0;
    const score = Number((baseScore * liveFactor * verifiedFactor + Math.max(0, cosine) * 0.001).toFixed(6));
    hits.push({
      streamId: candidate.streamId,
      reference,
      score,
      cosine: Number(cosine.toFixed(4)),
      ...(rank === undefined ? {} : { bm25Rank: rank }),
      match: rank !== undefined ? 'hybrid' : 'semantic',
      verifiedDecision,
    });
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.reference.localeCompare(b.reference)));
  return hits.slice(0, params.limit);
}
