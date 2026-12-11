/**
 * The split of a .NET suite: one leg for each test project of the root solution, and the project directories that each leg reaches.
 * The module reads the solution file, each project file and `global.json`. It starts no process.
 * A leg runs one test project. Thus a crash or a timeout stops one project, and a resume starts again at the first leg with no result.
 * A task head runs only the legs that reach a changed project, so the map of each project directory goes into the profile too.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** The largest number of projects that the split reads. A larger solution gives no split. */
const MAX_PROJECTS = 256;

/** The largest number of test projects. A solution with more test projects gives no split. */
const MAX_LEGS = 64;

/** The largest size of one file that the split reads. */
const MAX_FILE_BYTES = 1024 * 1024;

/** A test project file name: the name ends in `Tests` or `Test`. */
const TEST_PROJECT = /(?:Tests?)\.(?:cs|fs|vb)proj$/u;

/** One leg of a split suite, in the form of the profile. */
export interface DotnetSuiteLeg {
  readonly project: string;
  readonly argv: readonly string[];
  readonly reaches: readonly string[];
}

/** The split of a suite: the legs and the directory of each project of the solution. */
export interface DotnetSuiteSplit {
  readonly legs: readonly DotnetSuiteLeg[];
  readonly projects: readonly string[];
}

/** The text of a file, or undefined when it is absent, too large or not readable. */
function readText(file: string): string | undefined {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** A repository-relative path with forward slashes, or undefined when it leaves the root. */
function relativeTo(root: string, file: string): string | undefined {
  const relative = path.relative(root, file).split(path.sep).join('/');
  if (relative === '' || relative.startsWith('../') || relative === '..' || path.isAbsolute(relative)) return undefined;
  return relative;
}

/** The project paths of one solution file, relative to the root. A `.slnx` file is XML, and a `.sln` file holds `Project(...)` lines. */
function solutionProjects(root: string, solution: string): string[] {
  const text = readText(path.join(root, solution)) ?? '';
  const raw = solution.endsWith('.slnx')
    ? [...text.matchAll(/<Project\s[^>]*Path="([^"]+\.(?:cs|fs|vb)proj)"/gu)].map(match => match[1] ?? '')
    : [...text.matchAll(/^Project\([^)]*\)\s*=\s*"[^"]*",\s*"([^"]+\.(?:cs|fs|vb)proj)"/gmu)].map(match => match[1] ?? '');
  const base = path.dirname(path.join(root, solution));
  const projects = raw.flatMap(entry => {
    const relative = relativeTo(root, path.resolve(base, entry.replace(/\\/gu, '/')));
    return relative === undefined ? [] : [relative];
  });
  return [...new Set(projects)].sort();
}

/** The project references of one project file, relative to the root. */
function projectReferences(root: string, project: string): string[] {
  const text = readText(path.join(root, project)) ?? '';
  const base = path.dirname(path.join(root, project));
  return [...text.matchAll(/<ProjectReference\s[^>]*Include="([^"]+)"/gu)].flatMap(match => {
    const relative = relativeTo(root, path.resolve(base, (match[1] ?? '').replace(/\\/gu, '/')));
    return relative === undefined ? [] : [relative];
  });
}

/** True when `global.json` at the root selects Microsoft.Testing.Platform as the test runner. */
function usesTestingPlatform(root: string): boolean {
  const text = readText(path.join(root, 'global.json'));
  if (text === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || !('test' in parsed)) return false;
    const test = parsed.test;
    return typeof test === 'object' && test !== null && 'runner' in test && test.runner === 'Microsoft.Testing.Platform';
  } catch {
    return false;
  }
}

/** The directory of a project file, `.` for a project at the root. */
function directoryOf(project: string): string {
  const directory = path.posix.dirname(project);
  return directory === '' ? '.' : directory;
}

/**
 * The argv of the leg of one test project. Microsoft.Testing.Platform takes the project after `--project`.
 * VSTest takes it as an operand and writes a TRX report into the report directory of the leg.
 */
function legArgv(project: string, platform: boolean): readonly string[] {
  return platform
    ? ['dotnet', 'test', '--project', project]
    : ['dotnet', 'test', project, '--logger', 'trx', '--results-directory', '@reportDir@'];
}

/**
 * The split of the suite at `root`, or undefined when the root has no single solution file, or no test project, or too many projects.
 * Each test project of the solution is one leg, in path order. A project reference outside the solution still counts in the reach.
 */
export function dotnetSuiteSplit(root: string): DotnetSuiteSplit | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return undefined;
  }
  const solutions = entries.filter(name => name.endsWith('.sln') || name.endsWith('.slnx'));
  if (solutions.length !== 1) return undefined;
  const members = solutionProjects(root, solutions[0] ?? '');
  if (members.length === 0 || members.length > MAX_PROJECTS) return undefined;
  const references = new Map<string, readonly string[]>();
  const referencesOf = (project: string): readonly string[] => {
    let found = references.get(project);
    if (found === undefined) {
      found = projectReferences(root, project);
      references.set(project, found);
    }
    return found;
  };
  const tests = members.filter(project => TEST_PROJECT.test(project));
  if (tests.length === 0 || tests.length > MAX_LEGS) return undefined;
  const platform = usesTestingPlatform(root);
  const legs = tests.map(project => {
    const reached = new Set<string>();
    const pending = [project];
    while (pending.length > 0 && reached.size <= MAX_PROJECTS) {
      const next = pending.pop() ?? '';
      if (reached.has(next)) continue;
      reached.add(next);
      pending.push(...referencesOf(next));
    }
    return { project, argv: legArgv(project, platform), reaches: [...new Set([...reached].map(directoryOf))].sort() };
  });
  if (legs.some(leg => leg.reaches.length > MAX_PROJECTS)) return undefined;
  const projects = [...new Set([...members, ...references.keys()].map(directoryOf))].sort();
  if (projects.length > MAX_PROJECTS) return undefined;
  return { legs, projects };
}
