/** Verify the local skill copy from a clean checkout. */
import { existsSync, mkdtempSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { installSkills } from '../../src/install/install-skills.js';
import { loadAllRuntimes } from '../../src/install/runtimes/load.js';
import { execFileAsync, spawnAsyncBuffer } from '../../tools/test-helpers/spawn.js';
import { rmrf } from '../../tools/test-helpers/temp-dir.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../');

let clone: string;
let scratch: string;

/**
 * Materializes the tracked content of HEAD, with no working-tree residue and no `.git`. The
 * archive stays a Buffer, because it is binary and utf8 decoding corrupts it.
 */
async function materializeCleanClone(dest: string): Promise<void> {
  const archive = await spawnAsyncBuffer('git', ['archive', '--format=tar', 'HEAD'], {
    cwd: REPO_ROOT,
  });
  if (archive.status !== 0 || archive.error !== undefined) {
    throw new Error(
      `git archive failed (exit ${String(archive.status)}): ${archive.error?.message ?? archive.stderr.toString('utf8')}`,
    );
  }
  await execFileAsync('tar', ['-x', '-C', dest], { input: archive.stdout });
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'remit-fresh-install-'));
  clone = join(scratch, 'clone');
  mkdirSync(clone, { recursive: true });
  await materializeCleanClone(clone);
}, 120_000);

afterAll(() => {
  if (scratch) rmrf(scratch);
});

describe('FreshInstall', () => {
  /**
   * The install runs against the clone with a throwaway home directory.
   *
   * The harness reads `~/.claude/skills/<name>/SKILL.md`: flat, one directory for each skill. The
   * per-runtime nesting of the source tree must not survive the install. Each skill authored for
   * this harness must arrive, because a count of the installed skills passes on any subset.
   */
  it('RenderedSkill_IsDiscoveredByAHarness', async () => {
    const home = join(scratch, 'home');
    mkdirSync(home, { recursive: true });

    const runtimes = loadAllRuntimes(join(clone, 'content/harness/runtimes'));
    const claude = runtimes.find((r) => r.name === 'claude');
    expect(claude, 'the claude runtime map is absent from the clone').toBeDefined();

    await installSkills({
      agent: 'claude',
      runtimes,
      skillsSource: join(clone, 'rendered/skills'),
      homeDir: () => home,
      projectRoot: clone,
      scope: 'user',
      isInteractive: false,
      log: () => {},
      errLog: () => {},
    });

    const installed = join(home, '.claude', 'skills');
    expect(existsSync(installed), `nothing installed at ${installed}`).toBe(true);

    const names = readdirSync(installed, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    expect(names.length, 'the install placed no skills').toBeGreaterThan(0);

    for (const name of names) {
      expect(
        existsSync(join(installed, name, 'SKILL.md')),
        `installed skill '${name}' has no SKILL.md at the flat harness path`,
      ).toBe(true);
    }

    const sourceRoot = join(clone, 'rendered/skills');
    const expected = new Set<string>();
    for (const tier of ['standard', 'claude']) {
      const dir = join(sourceRoot, tier);
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) expected.add(entry.name);
      }
    }
    expect(expected.size, 'no skills found in the clone to install').toBeGreaterThan(0);
    expect([...expected].filter((n) => !names.includes(n)), 'authored skills never installed').toEqual(
      [],
    );

    expect(
      names.filter((n) => ['standard', 'claude', 'codex', 'cursor', 'generic'].includes(n)),
      'a per-runtime directory survived the flatten',
    ).toEqual([]);
  }, 120_000);

});
