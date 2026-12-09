/**
 * The plugin package directory that the host catalogs install holds only the files that a host loads.
 * It holds no package.json, so a host installs no dependencies. Each manifest path resolves inside it.
 *
 * @oracle-sources: the plugin/ directory as checked in, ../../../tools/release/build-plugin-stubs.ts
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The package directory. */
const PACKAGE = resolve(import.meta.dirname, '../../../plugin');

/** The largest total size of the package, in bytes. */
const MAXIMUM_PACKAGE_BYTES = 1024 * 1024;

/** Each file under the package, as an absolute path. */
function filesOf(directory: string): string[] {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe('plugin package', () => {
  /** The package has no package.json and stays small. */
  it('PluginPackage_HasNoPackageJsonAndIsSmall', () => {
    expect(existsSync(join(PACKAGE, 'package.json'))).toBe(false);
    const bytes = filesOf(PACKAGE).reduce((total, file) => total + statSync(file).size, 0);
    expect(bytes).toBeLessThan(MAXIMUM_PACKAGE_BYTES);
  });

  /** Each agent and the skill directory of the Claude Code manifest resolve inside the package. */
  it('PluginPackage_ManifestPathsResolveInsideThePackage', () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE, '.claude-plugin', 'plugin.json'), 'utf8')) as { agents: string[]; skills: string };
    expect(manifest.agents.length).toBeGreaterThan(0);
    for (const path of [...manifest.agents, manifest.skills]) {
      const target = resolve(PACKAGE, path);
      expect(target.startsWith(PACKAGE)).toBe(true);
      expect(existsSync(target), path).toBe(true);
    }
    const codex = JSON.parse(readFileSync(join(PACKAGE, '.codex-plugin', 'plugin.json'), 'utf8')) as { skills: string };
    expect(existsSync(resolve(PACKAGE, codex.skills))).toBe(true);
  });
});
