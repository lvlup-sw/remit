import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../');
describe('InstallSkills', () => {
  /**
   * The standalone installer probes fixed roots to find its payload. When a
   * probe names a root that does not exist, a published binary installs nothing
   * and each test that reads the repository tree still passes. A probe that
   * names `skills` or `command-aliases` must reach it through `rendered`. A
   * match on the tree name alone also flags the correct form.
   */
  it('RootProbes_ResolveUnderTheNewLayout', () => {
    const source = readFileSync(join(REPO_ROOT, 'src/install/install-skills.ts'), 'utf8');

    const probeLines = source
      .split('\n')
      .filter((l) => /candidates\.push|path\.resolve\(path\.dirname\(process\.execPath\)/.test(l));
    expect(probeLines.length, 'no root probes found to check').toBeGreaterThan(0);

    const stale = probeLines
      .filter((l) => /['"`](skills|command-aliases)['"`]|\/(skills|command-aliases)['"`]/.test(l))
      .filter((l) => !l.includes('rendered'));
    expect(stale, 'probe still names a pre-move root').toEqual([]);
  });
});
