/**
 * Proves the fallback parser of `tools/local-ci/local.sh`. It must select the steps of `.buildkite/pipeline.yml` as the admission build does.
 * The cases cover the Buildkite glob syntax, `if_changed` with include and exclude, and the plan of the real pipeline file.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SKIP_REASON, changedMatches, globRegex, parsePipeline, planSteps } from '../../tools/local-ci/pipeline.mjs';

/** The root of the checkout. */
const ROOT = join(import.meta.dirname, '..', '..');

/** The text of the pull request pipeline. */
const PIPELINE = readFileSync(join(ROOT, '.buildkite', 'pipeline.yml'), 'utf8');

/** Returns the step keys of the real pipeline that run for the changed files. */
function runKeys(changed: readonly string[]): string[] {
  return planSteps(parsePipeline(PIPELINE, changed, ROOT))
    .filter((step) => step.skip === '')
    .map((step) => step.key);
}

describe('globRegex', () => {
  it.each([
    ['**', 'a/b/c.ts', true],
    ['*.md', 'README.md', true],
    ['*.md', 'docs/README.md', false],
    ['docs/**', 'docs/a/b.md', true],
    ['**/*.ts', 'x.ts', true],
    ['**/*.ts', 'a/b/x.ts', true],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['{src,tools}/**', 'tools/ci/x.mjs', true],
    ['{src,tools}/**', 'tests/x.ts', false],
    ['file[0-9].txt', 'file7.txt', true],
    ['file[^0-9].txt', 'file7.txt', false],
    ['.github/ISSUE_TEMPLATE/**', '.github/ISSUE_TEMPLATE/bug.yml', true],
  ])('%s matches %s: %s', (glob, file, expected) => {
    expect(globRegex(glob).test(file)).toBe(expected);
  });

  it('refuses an unclosed brace', () => {
    expect(() => globRegex('{a,b')).toThrow(/unclosed brace/);
  });
});

describe('changedMatches', () => {
  it('selects a step when one changed file is included and not excluded', () => {
    const rule = { include: ['**'], exclude: ['README.md'] };
    expect(changedMatches(rule, ['README.md'])).toBe(false);
    expect(changedMatches(rule, ['README.md', 'src/a.ts'])).toBe(true);
  });

  it('accepts a bare glob or a list of globs', () => {
    expect(changedMatches('src/**', ['src/a.ts'])).toBe(true);
    expect(changedMatches(['docs/**', 'src/**'], ['tools/a.ts'])).toBe(false);
  });

  it('refuses an object with no include key', () => {
    expect(() => changedMatches({ exclude: ['x'] }, ['x'])).toThrow(/needs include/);
  });
});

describe('the real pipeline', () => {
  it('runs every step for a source change', () => {
    expect(runKeys(['src/index.ts'])).toEqual(['static', 'tests', 'ts-conventions']);
  });

  it('skips the tests for a change that only touches paths no test reads', () => {
    expect(runKeys(['README.md', 'CHANGELOG.md'])).toEqual(['static', 'ts-conventions']);
  });

  it('gives each step the image, queue and timeout of the file', () => {
    const tests = planSteps(parsePipeline(PIPELINE, ['README.md'], ROOT)).find((step) => step.key === 'tests');
    expect(tests).toMatchObject({
      image: 'ghcr.io/lvlup-sw/ci-worker-remit-validation:stable',
      queue: 'pr-large',
      timeout: 45,
      skip: SKIP_REASON,
      commands: ['scripts/ci/pr-lane.sh tests'],
    });
  });

  it('runs a skipped step when its key is named, and refuses an unknown key', () => {
    const document = parsePipeline(PIPELINE, ['README.md'], ROOT);
    expect(planSteps(document, { keys: ['tests'] }).map((step) => [step.key, step.skip])).toEqual([['tests', '']]);
    expect(() => planSteps(document, { keys: ['nope'] })).toThrow(/no command step with key nope/);
  });

  it('keeps the artifact paths of a step', () => {
    const conventions = planSteps(parsePipeline(PIPELINE, ['src/index.ts'], ROOT)).find((step) => step.key === 'ts-conventions');
    expect(conventions?.artifactPaths).toContain('.lvlup/ts-conventions/summary.json');
    expect(conventions?.softFail).toBe(true);
  });
});

describe('planSteps', () => {
  it('flattens groups, inherits a group skip, and needs an image', () => {
    const document = {
      image: 'img',
      steps: [
        { group: 'g', skip: 'off', steps: [{ key: 'a', command: 'x' }] },
        { key: 'b', commands: ['y', 'z'], agents: ['queue=pr-small'], env: ['A=1=2'] },
        'wait',
      ],
    };
    expect(planSteps(document)).toMatchObject([
      { key: 'a', skip: 'off', image: 'img' },
      { key: 'b', skip: '', commands: ['y', 'z'], queue: 'pr-small', env: { A: '1=2' } },
    ]);
    expect(planSteps(document, { all: true }).map((step) => step.skip)).toEqual(['', '']);
    expect(() => planSteps({ steps: [{ key: 'c', command: 'x' }] })).toThrow(/has no image/);
  });
});
