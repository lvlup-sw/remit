/**
 * Writes the skill stubs of the plugin and the plugin package directory.
 * The stubs go to `skills/`. The package directory `plugin/` holds only the files that a host installs.
 * These are the three manifests, the skill stubs, the agent files and the license.
 * A host catalog names `plugin/` with a git-subdir source, so an install does not clone the repository or read its package.json.
 * With `--check`, it writes nothing and fails on each file that differs.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import matter from 'gray-matter';
import { readSkillLibrary } from '../../src/install/build-skills/library.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const check = process.argv.includes('--check');

/** The package directory that the host catalogs name. */
const PACKAGE_DIR = join(root, 'plugin');

/** The stub of one skill: its discovery metadata and the command that reads the full skill. */
function stubOf(name: string, description: string): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${JSON.stringify(description)}`,
    '---',
    '',
    `Run \`remit skills get ${name}\` and follow the returned skill.`,
    `Read its relative references with \`remit skills get ${name} <relative-path>\`, for example \`references/example.md\`.`,
    'For a path like `@skills/<skill>/<path>`, run `remit skills get <skill> <path>`. Use `_shared` as the skill name for shared references.',
    'If the CLI is unavailable, use the Remit installation instructions before continuing.',
    '',
  ].join('\n');
}

/** The skill stubs by name. */
function stubs(): Map<string, string> {
  const result = new Map<string, string>();
  for (const [name, files] of Object.entries(readSkillLibrary(root))) {
    if (name === '_shared') continue;
    const source = files['SKILL.md'];
    if (source === undefined) throw new Error(`Skill ${name} lacks SKILL.md.`);
    const { data } = matter(source);
    if (data.name !== name || typeof data.description !== 'string' || !data.description.trim()) {
      throw new Error(`Skill ${name} lacks valid discovery metadata.`);
    }
    result.set(name, stubOf(name, data.description));
  }
  return result;
}

/** The JSON text of one manifest, as the repository writes it. */
function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The Claude Code manifest of the package. Each agent path names the copy in `agents/` of the package. */
function claudeManifest(): string {
  const parsed: unknown = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('.claude-plugin/plugin.json does not hold a JSON object');
  }
  const manifest: Record<string, unknown> = { ...parsed };
  const agents = Array.isArray(manifest.agents) ? manifest.agents.filter((entry): entry is string => typeof entry === 'string') : [];
  return json({ ...manifest, agents: agents.map((entry) => `./agents/${entry.split('/').at(-1) ?? entry}`) });
}

/** Every file of the package directory, by path relative to that directory. */
function packageFiles(skillStubs: ReadonlyMap<string, string>): Map<string, string> {
  const files = new Map<string, string>();
  files.set('.claude-plugin/plugin.json', claudeManifest());
  files.set('.codex-plugin/plugin.json', readFileSync(join(root, '.codex-plugin', 'plugin.json'), 'utf8'));
  files.set('plugin.json', readFileSync(join(root, 'plugin.json'), 'utf8'));
  files.set('LICENSE', readFileSync(join(root, 'LICENSE'), 'utf8'));
  for (const agent of readdirSync(join(root, 'rendered', 'agents')).filter((name) => name.endsWith('.md')).sort()) {
    files.set(`agents/${agent}`, readFileSync(join(root, 'rendered', 'agents', agent), 'utf8'));
  }
  for (const [name, content] of skillStubs) files.set(`skills/${name}/SKILL.md`, content);
  return files;
}

/** Every file under a directory, by path relative to that directory. A missing directory has no files. */
function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
}

/** Writes or checks the files of one directory. A file that the directory holds and `files` does not name is stale. */
function emit(directory: string, files: ReadonlyMap<string, string>): void {
  for (const [path, content] of files) {
    const target = join(directory, path);
    if (check) {
      if (!existsSync(target) || readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== content.replaceAll('\r\n', '\n')) {
        process.stderr.write(`${relative(root, target)}: differs from its rendered source. Run npm run build:skills.\n`);
        process.exitCode = 1;
      }
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  }
  for (const path of filesUnder(directory)) {
    if (files.has(path)) continue;
    if (check) {
      process.stderr.write(`${relative(root, join(directory, path))}: has no rendered source.\n`);
      process.exitCode = 1;
    } else {
      rmSync(join(directory, path), { force: true });
    }
  }
}

const skillStubs = stubs();
emit(join(root, 'skills'), new Map([...skillStubs].map(([name, content]) => [`${name}/SKILL.md`, content])));
emit(PACKAGE_DIR, packageFiles(skillStubs));
