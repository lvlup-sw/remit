/**
 * Static ESM and TypeScript 1-hop import-neighborhood expander.
 * Parses `import` and `export` edges on disk and resolves `.js` specifiers to `.ts` sources.
 * Missing paths fall back to directory siblings and their static imports.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { normalPath } from './units.js';

/** Extensions treated as JavaScript or TypeScript modules during neighborhood discovery. */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

/** Directories skipped during standalone repository walks. */
const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', 'dist', 'coverage', 'rendered', '.worktrees', '.serena',
]);

/** Maximum file size read when extracting static import edges (512 KB). */
const MAX_SOURCE_BYTES = 512 * 1024;

/** Default cap on sibling or walked files inspected per expansion. */
const DEFAULT_MAX_FILES = 500;

/** Relationship of a 1-hop neighbor file to the requested input files. */
export type ImportRelation = 'forward-import' | 'reverse-import' | 'directory-sibling' | 'sibling-import';

/** One 1-hop neighbor file with the edge that reached it. */
export interface ImportNeighbor {
  readonly file: string;
  readonly viaFile: string;
  readonly relation: ImportRelation;
}

/** Expanded 1-hop neighborhood of a list of direct repository paths. */
export interface ImportNeighborhood {
  readonly directFiles: readonly string[];
  readonly neighbors: readonly ImportNeighbor[];
}

/** Options for expanding the 1-hop import neighborhood from repository paths. */
export interface ExpandImportNeighborhoodOptions {
  readonly cwd: string;
  readonly files: readonly string[];
  readonly candidateFiles?: readonly string[];
  readonly maxFiles?: number;
}

/** Strips line and block comments while keeping string and template literals intact. */
function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const before = out.trimEnd();
      const isImportString =
        quote !== '`' &&
        (/(?:\bimport|\bfrom)\s*$/u.test(before) || /\b(?:import|require)\s*\(\s*$/u.test(before));
      let j = i + 1;
      while (j < len) {
        const cur = source[j];
        if (cur === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        j += 1;
        if (cur === quote) break;
      }
      out += isImportString ? source.slice(i, j) : `${quote}${quote}`;
      i = j;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extracts static ESM/TS `import`, `export ... from`, dynamic `import()`, and `require()` specifiers in source order. */
export function extractStaticImports(source: string): string[] {
  const cleaned = stripComments(source);
  const hits: { readonly index: number; readonly specifier: string }[] = [];
  const patterns: readonly RegExp[] = [
    /\b(?:import|export)\s+(?:type\s+)?(?:\*\s+(?:as\s+[A-Za-z_$][\w$]*\s+)?from\s+|\{[^}]*\}\s*from\s+|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}))?\s+from\s+)['"]([^'"]+)['"]/gu,
    /\bimport\s+['"]([^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(cleaned)) !== null) {
      const specifier = match[1];
      if (specifier !== undefined && specifier.length > 0) hits.push({ index: match.index, specifier });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  const specifiers: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.specifier)) continue;
    seen.add(hit.specifier);
    specifiers.push(hit.specifier);
  }
  return specifiers;
}

/** Candidate source path variants for an ESM `.js` or extensionless specifier. */
function targetCandidates(resolved: string): string[] {
  const out = [resolved];
  const swap: readonly [RegExp, readonly string[]][] = [
    [/\.js$/u, ['.ts', '.tsx']],
    [/\.jsx$/u, ['.tsx', '.ts']],
    [/\.mjs$/u, ['.mts']],
    [/\.cjs$/u, ['.cts']],
  ];
  for (const [regex, replacements] of swap) {
    if (regex.test(resolved)) {
      for (const ext of replacements) out.push(resolved.replace(regex, ext));
      return out;
    }
  }
  const ext = path.posix.extname(resolved);
  if (ext === '') {
    for (const suffix of ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js']) {
      out.push(`${resolved}${suffix}`);
    }
  }
  return out;
}

function resolveCandidatePaths(fromFile: string, specifier: string): string[] {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return [];
  const baseDir = path.posix.dirname(normalPath(fromFile));
  const joined = path.posix.normalize(baseDir === '.' ? specifier : `${baseDir}/${specifier}`);
  if (joined === '..' || joined.startsWith('../') || path.posix.isAbsolute(joined)) return [];
  return targetCandidates(joined);
}

/**
 * Resolves a relative specifier from `fromFile` to a repo-relative POSIX path,
 * returning `undefined` for bare package imports or paths escaping the repository root.
 */
export function resolveImportTarget(
  fromFile: string,
  specifier: string,
  existingFiles?: ReadonlySet<string>,
): string | undefined {
  const candidates = resolveCandidatePaths(fromFile, specifier);
  if (candidates.length === 0) return undefined;
  if (existingFiles !== undefined) {
    for (const candidate of candidates) {
      if (existingFiles.has(candidate)) return candidate;
    }
  }
  return candidates[1] ?? candidates[0];
}

/** True when `name` is a non-declaration JS/TS source module. */
function isSourceModule(name: string): boolean {
  if (name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')) return false;
  return CODE_EXTENSIONS.has(path.posix.extname(name));
}

/** Safely resolves a repo-relative path inside `cwd`, or returns `undefined` on traversal escape. */
function safePath(cwd: string, relPath: string): string | undefined {
  const root = path.resolve(cwd);
  const target = path.resolve(root, relPath);
  const relative = path.relative(root, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return target;
}

/** Reads a file under `cwd` if it exists as a bounded regular file, else returns `undefined`. */
async function readSourceIfPresent(cwd: string, relPath: string): Promise<string | undefined> {
  const abs = safePath(cwd, relPath);
  if (abs === undefined) return undefined;
  try {
    const info = await stat(abs);
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return undefined;
    return await readFile(abs, 'utf8');
  } catch {
    return undefined;
  }
}

/** Lists non-declaration JS/TS sibling files in `dirRel` under `cwd`. */
async function listDirModules(cwd: string, dirRel: string, limit: number): Promise<string[]> {
  const root = path.resolve(cwd);
  const abs = dirRel === '.' ? root : safePath(cwd, dirRel);
  if (abs === undefined) return [];
  try {
    const entries = await readdir(abs, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !isSourceModule(entry.name)) continue;
      const rel = dirRel === '.' ? entry.name : `${dirRel}/${entry.name}`;
      files.push(normalPath(rel));
      if (files.length >= limit) break;
    }
    return files.sort();
  } catch {
    return [];
  }
}

/** Walks `cwd` up to `limit` source modules when no candidate file set was supplied. */
async function walkRepoModules(cwd: string, limit: number): Promise<string[]> {
  const root = path.resolve(cwd);
  const files: string[] = [];
  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    if (files.length >= limit) return;
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= limit) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const nextRel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
        await walk(path.join(absDir, entry.name), nextRel);
      } else if (entry.isFile() && isSourceModule(entry.name)) {
        files.push(normalPath(relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`));
      }
    }
  };
  await walk(root, '');
  return files;
}

/** Checks if `resolvedTarget` matches any target path in `directSet` (exact or stem equivalence). */
function matchesAnyTarget(fromFile: string, specifier: string, directSet: ReadonlySet<string>): string | undefined {
  const resolved = resolveImportTarget(fromFile, specifier, directSet);
  if (resolved !== undefined && directSet.has(resolved)) return resolved;
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  const baseDir = path.posix.dirname(normalPath(fromFile));
  const joined = path.posix.normalize(baseDir === '.' ? specifier : `${baseDir}/${specifier}`);
  for (const candidate of targetCandidates(joined)) {
    if (directSet.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Expands `files` to their 1-hop static import/export neighborhood under `cwd`.
 * Existing files contribute forward and reverse edges.
 * Missing files expand via directory siblings and those siblings' static imports.
 */
export async function expandImportNeighborhood(options: ExpandImportNeighborhoodOptions): Promise<ImportNeighborhood> {
  const directFiles = [...new Set(options.files.map(normalPath))];
  const directSet = new Set(directFiles);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const neighbors = new Map<string, ImportNeighbor>();
  const addNeighbor = (file: string, viaFile: string, relation: ImportRelation) => {
    const norm = normalPath(file);
    if (directSet.has(norm) || neighbors.has(norm)) return;
    neighbors.set(norm, { file: norm, viaFile, relation });
  };

  const existingFiles = new Set<string>(directFiles);
  const candidateSources = new Map<string, string>();
  const inspectPool = new Set<string>();
  for (const candidate of options.candidateFiles ?? []) inspectPool.add(normalPath(candidate));

  const missingFiles: string[] = [];
  for (const file of directFiles) {
    const source = await readSourceIfPresent(options.cwd, file);
    if (source !== undefined) {
      candidateSources.set(file, source);
    } else {
      missingFiles.push(file);
    }
  }

  for (const missing of missingFiles) {
    const dir = path.posix.dirname(missing);
    let siblings = await listDirModules(options.cwd, dir, maxFiles);
    if (siblings.length === 0 && dir !== '.' && path.posix.dirname(dir) !== '.') {
      siblings = await listDirModules(options.cwd, path.posix.dirname(dir), maxFiles);
    }
    for (const sibling of siblings) {
      existingFiles.add(sibling);
      inspectPool.add(sibling);
      addNeighbor(sibling, missing, 'directory-sibling');
      const siblingSource = await readSourceIfPresent(options.cwd, sibling);
      if (siblingSource === undefined) continue;
      candidateSources.set(sibling, siblingSource);
      for (const spec of extractStaticImports(siblingSource)) {
        for (const candidate of resolveCandidatePaths(sibling, spec)) {
          if (!existingFiles.has(candidate) && (await readSourceIfPresent(options.cwd, candidate)) !== undefined) {
            existingFiles.add(candidate);
          }
        }
        const target = resolveImportTarget(sibling, spec, existingFiles);
        if (target !== undefined) addNeighbor(target, sibling, 'sibling-import');
      }
    }
  }

  for (const file of directFiles) {
    const source = candidateSources.get(file);
    if (source === undefined) continue;
    const dir = path.posix.dirname(file);
    for (const sibling of await listDirModules(options.cwd, dir, maxFiles)) existingFiles.add(sibling);
    for (const spec of extractStaticImports(source)) {
      for (const candidate of resolveCandidatePaths(file, spec)) {
        if (!existingFiles.has(candidate) && (await readSourceIfPresent(options.cwd, candidate)) !== undefined) {
          existingFiles.add(candidate);
        }
      }
      const target = resolveImportTarget(file, spec, existingFiles);
      if (target !== undefined) {
        addNeighbor(target, file, 'forward-import');
      }
    }
  }

  if (options.candidateFiles === undefined) {
    for (const walked of await walkRepoModules(options.cwd, maxFiles)) {
      existingFiles.add(walked);
      inspectPool.add(walked);
    }
  }

  let checked = 0;
  for (const candidate of inspectPool) {
    if (checked >= maxFiles) break;
    if (directSet.has(candidate)) continue;
    checked += 1;
    let source = candidateSources.get(candidate);
    if (source === undefined) {
      source = await readSourceIfPresent(options.cwd, candidate);
      if (source === undefined) continue;
      candidateSources.set(candidate, source);
    }
    for (const spec of extractStaticImports(source)) {
      const matched = matchesAnyTarget(candidate, spec, directSet);
      if (matched !== undefined) {
        addNeighbor(candidate, matched, 'reverse-import');
        break;
      }
    }
  }

  return {
    directFiles,
    neighbors: [...neighbors.values()].sort((a, b) => a.file.localeCompare(b.file)),
  };
}
