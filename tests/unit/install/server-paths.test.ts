import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = join(import.meta.dirname, '../../..');

describe('Server source paths', () => {
  it('serverSourcePath_afterMove_resolvesCorrectly', () => {
    expect(existsSync(join(repoRoot, 'src/index.ts'))).toBe(true);
  });

  it('buildScripts_afterMove_referenceNewPath', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));
    expect(pkg.scripts['build:binary']).toContain('build-binary');
    expect(pkg.scripts['build:bundle']).toBeUndefined();
  });
});
