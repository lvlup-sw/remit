import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as yamlLoad } from 'js-yaml';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

const PREVIEW_VERSION = '3.0.7';

const readJson = (rel: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(repoRoot, rel), 'utf-8')) as Record<string, unknown>;

const rootVersion = readJson('package.json').version as string;

describe('versioned packaging (Task 022, DR-4)', () => {
  it('versionCheck_RootMatchesPreviewReleaseTag', () => {
    expect(rootVersion).toBe(PREVIEW_VERSION);
  });

  it('EmbeddedSkills_HaveValidDeclarations', () => {
    const skillsDir = join(repoRoot, 'rendered/skills/standard');
    const skillFiles = readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(skillsDir, entry.name, 'SKILL.md'));

    expect(skillFiles.map((file) => basename(dirname(file))).sort())
      .toEqual(['decompose', 'execute-capsule', 'test-campaign']);

    for (const file of skillFiles) {
      const raw = readFileSync(file, 'utf-8');
      const fm = raw.match(/^---\n([\s\S]*?)\n---/);
      expect(fm, `SKILL.md missing YAML frontmatter: ${file}`).not.toBeNull();

      const parsed = yamlLoad(fm![1]);
      expect(
        parsed !== null && typeof parsed === 'object',
        `SKILL.md frontmatter did not parse to an object: ${file}`,
      ).toBe(true);

      const decl = parsed as Record<string, unknown>;
      expect(typeof decl.name, `SKILL.md frontmatter missing string 'name': ${file}`).toBe('string');
      expect(
        typeof decl.description,
        `SKILL.md frontmatter missing string 'description': ${file}`,
      ).toBe('string');
    }
  });
});
