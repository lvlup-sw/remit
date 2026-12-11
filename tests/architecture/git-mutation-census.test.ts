/**
 * Remit stores capsules in its own state directory and searches envelope fields only.
 * Only the delivery ref module writes Git: objects, the Remit ref namespace and a push of that ref. No module writes a hook, a trailer or a branch.
 *
 * One print-only module names the trailer flag that the operator passes to `git commit`. It runs no Git command.
 * The census scans `src/` for a Git hook installer, a Remit ref, a trailer writer and a Git write command outside those owners.
 * It also checks that the capsule search reads no body field.
 * Each rule is proven non-vacuous on a planted line.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = path.resolve(__dirname, '../../src');

/** The search module. It must read no task instructions, bound knowledge or design-record text. */
const SEARCH_MODULE = 'projections/views/lifecycle/find.ts';

/** The one module that can name the Remit ref namespace and run a Git write. The semantic plane records the decision. */
const GIT_REF_OWNER = 'verbs/delivery/git-ref.ts';

/** The rules that the owner module is exempt from. It still installs no hook. */
const OWNER_EXEMPT_RULES: ReadonlySet<string> = new Set(['remit-ref', 'git-write']);

/** The one module that prints the trailer flag. It is exempt from the trailer rule only, so it cannot run a Git write. */
const TRAILER_FLAG_OWNER = 'workflow/capsule/capsule-trailer.ts';

/** The rules that each module skips. A module that no entry names skips no rule. */
const EXEMPT_RULES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [GIT_REF_OWNER, OWNER_EXEMPT_RULES],
  [TRAILER_FLAG_OWNER, new Set(['trailer'])],
]);

/** One forbidden pattern and its reason. */
interface CensusRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly reason: string;
}

const GIT_RULES: readonly CensusRule[] = [
  { id: 'hook-installer', pattern: /\.git[\\/]+hooks\b|['"`]hooks[\\/]+(?:pre|post)-[a-z-]+['"`]/u, reason: 'installs a Git hook' },
  { id: 'remit-ref', pattern: /refs\/remit\//u, reason: 'names a Remit ref in the product repository' },
  { id: 'trailer', pattern: /interpret-trailers|--trailer\b/u, reason: 'writes a commit trailer' },
  {
    id: 'git-write',
    pattern: /\[\s*['"](?:commit|update-ref|push|notes|tag|merge|rebase|cherry-pick|am|apply)['"]\s*,/u,
    reason: 'runs a Git command that writes',
  },
];

const BODY_FIELDS: readonly CensusRule[] = [
  { id: 'instructions', pattern: /\binstructions\b/u, reason: 'reads task instructions' },
  { id: 'bound-knowledge', pattern: /\bboundKnowledge\b|\bknowledgeSlice\b|\bknowledge\.(?:rationale|patterns|glossary)\b/u, reason: 'reads bound knowledge text' },
  { id: 'design-record', pattern: /\bdesignRecord\b|\brawBytes\b/u, reason: 'reads design-record text' },
];

/** Every TypeScript module under `dir`, as repository-relative paths below `src/`. */
function modules(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...modules(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(path.relative(SRC, full).split(path.sep).join('/'));
  }
  return out.sort();
}

/** A line that is only comment text. A comment cannot read a field or run a command. */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*\*?|\*)/u;

/** The violations of `rules` in one source text, as `file:line rule`. Comment lines do not count. */
function violations(file: string, text: string, rules: readonly CensusRule[]): string[] {
  const found: string[] = [];
  text.split('\n').forEach((line, index) => {
    if (COMMENT_LINE.test(line)) return;
    for (const rule of rules) if (rule.pattern.test(line)) found.push(`${file}:${index + 1} ${rule.id}`);
  });
  return found;
}

describe('Git and discovery census', () => {
  const files = modules(SRC);

  /** The scan reads a real population, so an empty walk cannot pass. */
  it('Census_ScansTheSourceTree', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain(SEARCH_MODULE);
  });

  /** No module installs a hook or writes a trailer. Only the owner names a Remit ref or runs a Git write command. */
  it('Source_HasNoGitMutation_OutsideTheRefOwner', () => {
    const found = files.flatMap((file) => violations(file, fs.readFileSync(path.join(SRC, file), 'utf8'),
      GIT_RULES.filter((rule) => !(EXEMPT_RULES.get(file)?.has(rule.id) ?? false))));
    expect(found).toEqual([]);
  });

  /** The owner exists and still holds both exempt patterns, so a stale exemption fails. */
  it('RefOwner_HoldsTheExemptPatterns', () => {
    expect(files).toContain(GIT_REF_OWNER);
    const text = fs.readFileSync(path.join(SRC, GIT_REF_OWNER), 'utf8');
    for (const rule of GIT_RULES.filter((entry) => OWNER_EXEMPT_RULES.has(entry.id))) {
      expect(violations(GIT_REF_OWNER, text, [rule]).length, rule.id).toBeGreaterThan(0);
    }
  });

  /** The trailer flag owner exists, still names the flag, and imports no process or Git module. */
  it('TrailerFlagOwner_PrintsTheFlagAndRunsNothing', () => {
    expect(files).toContain(TRAILER_FLAG_OWNER);
    const text = fs.readFileSync(path.join(SRC, TRAILER_FLAG_OWNER), 'utf8');
    expect(violations(TRAILER_FLAG_OWNER, text, GIT_RULES.filter((rule) => rule.id === 'trailer')).length).toBeGreaterThan(0);
    expect(text).not.toMatch(/^import\b/mu);
  });

  /** The capsule search reads envelope fields only. */
  it('Search_ReadsNoBodyField', () => {
    expect(violations(SEARCH_MODULE, fs.readFileSync(path.join(SRC, SEARCH_MODULE), 'utf8'), BODY_FIELDS)).toEqual([]);
  });

  /** Each rule fires on a planted line, so a broken pattern cannot pass the census. */
  it('EachRule_FiresOnAPlantedLine', () => {
    const planted: Record<string, string> = {
      'hook-installer': "fs.writeFileSync(path.join(root, '.git/hooks/post-commit'), script);",
      'remit-ref': "git(['update-ref', 'refs/remit/capsules/1', sha]);",
      trailer: "git(['interpret-trailers', '--trailer', 'Remit-Capsule: x']);",
      'git-write': "run(['commit', '-m', 'capsule']);",
      instructions: 'const text = task.taskContext.instructions;',
      'bound-knowledge': 'const text = task.taskContext.boundKnowledge;',
      'design-record': 'const text = bundle.designRecord.text;',
    };
    for (const rule of [...GIT_RULES, ...BODY_FIELDS]) {
      expect(violations('planted.ts', planted[rule.id] ?? '', [rule]), rule.id).toHaveLength(1);
    }
  });
});
