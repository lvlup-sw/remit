#!/usr/bin/env node
/**
 * Reads `.buildkite/pipeline.yml` the way the pull request admission build reads it, for `tools/local-ci/local.sh`.
 *
 * The `parse` command applies `if_changed` to a list of changed files and prints the JSON of `buildkite-agent pipeline upload --dry-run --format json`.
 * `local.sh` uses the real agent when version 3.115 or later is installed, and this command only as a fallback.
 * The `plan` command flattens that JSON into the command steps to run, in file order.
 * Each step keeps its image, queue, timeout, env and artifact paths.
 *
 * Usage: node tools/local-ci/pipeline.mjs parse <pipeline> --changed-files-path <file>
 * Usage: node tools/local-ci/pipeline.mjs plan <dry-run.json> [--step <key>]... [--all]
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** The skip reason that Buildkite gives a step whose `if_changed` matched no changed file. */
export const SKIP_REASON = 'if_changed pattern did not match';

/** The usage text. */
const USAGE = [
  'usage: node tools/local-ci/pipeline.mjs parse <pipeline> --changed-files-path <file>',
  '       node tools/local-ci/pipeline.mjs plan <dry-run.json> [--step <key>]... [--all]',
].join('\n');

/**
 * Converts one Buildkite glob to an anchored regular expression.
 * The rules follow the Buildkite glob pattern syntax: `**` crosses `/`, `*` and `?` stay in one segment, and `{a,b}` and `[...]` are sets.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globRegex(pattern) {
  let out = '';
  let depth = 0;
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === '\\' && index + 1 < pattern.length) {
      out += escapeRegex(pattern[index + 1]);
      index += 2;
    } else if (pattern.startsWith('**/', index) && (index === 0 || '/{,'.includes(pattern[index - 1]))) {
      out += '(?:.*/)?';
      index += 3;
    } else if (pattern.startsWith('**', index)) {
      out += '.*';
      index += 2;
    } else if (char === '*') {
      out += '[^/]*';
      index += 1;
    } else if (char === '?') {
      out += '[^/]';
      index += 1;
    } else if (char === '[') {
      const end = pattern.indexOf(']', index + 2);
      if (end < 0) {
        out += escapeRegex(char);
        index += 1;
        continue;
      }
      let body = pattern.slice(index + 1, end);
      const negate = body.startsWith('^');
      if (negate) body = body.slice(1);
      const chars = body.replace(/[\\\]^]/g, '\\$&');
      out += negate ? `[^${chars}/]` : `[${chars}]`;
      index = end + 1;
    } else if (char === '{') {
      depth += 1;
      out += '(?:';
      index += 1;
    } else if (char === ',' && depth > 0) {
      out += '|';
      index += 1;
    } else if (char === '}' && depth > 0) {
      depth -= 1;
      out += ')';
      index += 1;
    } else {
      out += escapeRegex(char);
      index += 1;
    }
  }
  if (depth > 0) throw new Error(`unclosed brace in glob ${JSON.stringify(pattern)}`);
  return new RegExp(`^${out}$`, 's');
}

/**
 * Escapes one character for a regular expression.
 *
 * @param {string} char
 * @returns {string}
 */
function escapeRegex(char) {
  return char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Returns a glob value as a list of globs.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function globList(value) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value;
  throw new Error(`expected a glob or a list of globs, got ${JSON.stringify(value)}`);
}

/**
 * Tells if one changed file is included and not excluded by an `if_changed` value.
 *
 * @param {unknown} rule
 * @param {readonly string[]} changed
 * @returns {boolean}
 */
export function changedMatches(rule, changed) {
  let include;
  let exclude = [];
  if (rule !== null && typeof rule === 'object' && !Array.isArray(rule)) {
    const keys = Object.keys(rule);
    if (!keys.includes('include') || keys.some((key) => key !== 'include' && key !== 'exclude')) {
      throw new Error(`if_changed object needs include and can have exclude, got ${keys.sort().join(', ')}`);
    }
    include = globList(Reflect.get(rule, 'include'));
    exclude = globList(Reflect.get(rule, 'exclude'));
  } else {
    include = globList(rule);
  }
  const inc = include.map(globRegex);
  const exc = exclude.map(globRegex);
  return changed.some((file) => inc.some((re) => re.test(file)) && !exc.some((re) => re.test(file)));
}

/**
 * Sets the Buildkite skip reason on each step, also in groups, whose `if_changed` matches no changed file.
 *
 * @param {unknown[]} steps
 * @param {readonly string[]} changed
 */
function applyIfChanged(steps, changed) {
  for (const step of steps) {
    if (step === null || typeof step !== 'object') continue;
    if ('if_changed' in step && !step.skip && !changedMatches(step.if_changed, changed)) {
      step.skip = SKIP_REASON;
    }
    if ('group' in step && Array.isArray(step.steps)) applyIfChanged(step.steps, changed);
  }
}

/**
 * Parses the pipeline text and applies `if_changed`, as the dry-run upload of the agent does.
 * The `yaml` package of the checkout at `root` reads the text.
 *
 * @param {string} text
 * @param {readonly string[]} changed
 * @param {string} root
 * @returns {Record<string, unknown>}
 */
export function parsePipeline(text, changed, root) {
  let yaml;
  try {
    yaml = createRequire(path.join(root, 'package.json'))('yaml');
  } catch {
    throw new Error('the fallback parser needs the yaml package: run npm ci, or install buildkite-agent 3.115 or later');
  }
  const document = yaml.parse(text);
  if (document === null || typeof document !== 'object' || !Array.isArray(document.steps)) {
    throw new Error('the pipeline file has no top-level steps list');
  }
  applyIfChanged(document.steps, changed);
  return document;
}

/**
 * Returns the queue of a step, from an `agents` map or an `agents` list of `queue=` tags.
 *
 * @param {Record<string, unknown>} step
 * @returns {string | null}
 */
function queueOf(step) {
  const agents = step.agents;
  if (Array.isArray(agents)) {
    const tag = agents.find((item) => typeof item === 'string' && item.startsWith('queue='));
    return tag === undefined ? null : tag.slice('queue='.length);
  }
  if (agents !== null && typeof agents === 'object') {
    const queue = Reflect.get(agents, 'queue');
    return typeof queue === 'string' ? queue : null;
  }
  return null;
}

/**
 * Returns the env of a step as a map of strings.
 *
 * @param {Record<string, unknown>} step
 * @returns {Record<string, string>}
 */
function envOf(step) {
  const env = step.env ?? {};
  const pairs = Array.isArray(env)
    ? env.map((item) => {
        const text = String(item);
        const split = text.indexOf('=');
        return [text.slice(0, split), text.slice(split + 1)];
      })
    : Object.entries(env);
  return Object.fromEntries(pairs.map(([key, value]) => [String(key), String(value)]));
}

/**
 * Returns the commands of a step.
 *
 * @param {Record<string, unknown>} step
 * @returns {string[]}
 */
function commandsOf(step) {
  for (const field of ['command', 'commands']) {
    const value = step[field];
    if (typeof value === 'string') return [value];
    if (Array.isArray(value)) return value.map(String);
  }
  return [];
}

/**
 * Returns the command steps in file order, each with what `local.sh` needs to run it.
 * A `--step` key runs that step and ignores its skip. With `all`, no step is skipped.
 *
 * @param {Record<string, unknown>} document
 * @param {{ keys?: readonly string[], all?: boolean }} [options]
 * @returns {Array<{ key: string, label: string, image: string, queue: string | null, timeout: number | null, softFail: boolean, skip: string, commands: string[], env: Record<string, string>, artifactPaths: string[] }>}
 */
export function planSteps(document, { keys = [], all = false } = {}) {
  const topImage = typeof document.image === 'string' ? document.image : '';
  const out = [];
  const visit = (step, groupSkip) => {
    if (step === null || typeof step !== 'object') return;
    const skip = step.skip || groupSkip;
    if ('group' in step) {
      for (const child of Array.isArray(step.steps) ? step.steps : []) visit(child, skip);
      return;
    }
    const commands = commandsOf(step);
    if (commands.length === 0) return;
    const artifacts = typeof step.artifact_paths === 'string'
      ? step.artifact_paths.split(';').filter(Boolean)
      : (step.artifact_paths ?? []).map(String);
    out.push({
      key: step.key ?? '',
      label: step.label ?? step.name ?? step.key ?? commands[0],
      image: step.image ?? topImage,
      queue: queueOf(step),
      timeout: typeof step.timeout_in_minutes === 'number' ? step.timeout_in_minutes : null,
      softFail: Boolean(step.soft_fail),
      skip: skip && !all ? (typeof skip === 'string' ? skip : 'skipped') : '',
      commands,
      env: envOf(step),
      artifactPaths: artifacts,
    });
  };
  for (const step of Array.isArray(document.steps) ? document.steps : []) visit(step, null);
  let selected = out;
  if (keys.length > 0) {
    const known = new Set(out.map((step) => step.key));
    const missing = keys.filter((key) => !known.has(key));
    if (missing.length > 0) {
      throw new Error(`no command step with key ${missing.join(', ')}; known: ${[...known].sort().join(', ')}`);
    }
    selected = out.filter((step) => keys.includes(step.key)).map((step) => ({ ...step, skip: '' }));
  }
  for (const step of selected) {
    if (!step.image) throw new Error(`step \`${step.key}\` has no image and the file has no top-level image`);
  }
  return selected;
}

/**
 * Runs the command line and returns the exit code.
 *
 * @param {readonly string[]} argv
 * @returns {number}
 */
export function main(argv) {
  const [command, file, ...rest] = argv;
  try {
    if (command === 'parse' && file !== undefined) {
      const flag = rest.indexOf('--changed-files-path');
      if (flag < 0 || rest[flag + 1] === undefined) throw new Error(USAGE);
      const changed = readFileSync(rest[flag + 1], 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
      const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
      const result = parsePipeline(readFileSync(file, 'utf8'), changed, root);
      process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
      return 0;
    }
    if (command === 'plan' && file !== undefined) {
      const keys = [];
      let all = false;
      for (let index = 0; index < rest.length; index += 1) {
        if (rest[index] === '--all') all = true;
        else if (rest[index] === '--step' && rest[index + 1] !== undefined) keys.push(rest[++index]);
        else throw new Error(USAGE);
      }
      const result = planSteps(JSON.parse(readFileSync(file, 'utf8')), { keys, all });
      process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
      return 0;
    }
    throw new Error(USAGE);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
