/**
 * Compile-time proofs that a raw path cannot reach the scope of a capsule.
 * Each `@ts-expect-error` asserts that a shape is a type error. If the shape compiles, the directive is unused, and `tsc` fails with TS2578.
 * `tests/tsconfig.json` checks `core/**`, so `npm run typecheck` checks this file.
 * The positive controls carry no directive, so they must compile.
 * The runtime `it` at the end only lets vitest collect the file.
 */
import { it, expect } from 'vitest';

import { normalizedPath, type RepositoryObservation } from '../../../src/utils/git-tree.js';
import type { PosixPath } from '../../../src/utils/paths.js';
import type { LocatedCheckout, ObservedScope, ScopeGit } from '../../../src/verbs/prepare/prepare-scope.js';

// @ts-expect-error — a plain string is not a POSIX path, so a raw win32 path is a type error.
const _rawPath: PosixPath = 'C:\\work\\repo';
void _rawPath;

// @ts-expect-error — the git reader gives a repository only in POSIX form.
const _rawRepository: RepositoryObservation = { kind: 'repository', toplevel: 'C:\\work\\repo', repository: normalizedPath('C:/work/repo/.git') };
void _rawRepository;

// @ts-expect-error — the observed scope of prepare holds a checkout only in POSIX form.
const _rawScope: ObservedScope = { checkout: 'C:\\work\\repo', repository: normalizedPath('C:/work/repo/.git'), baseCommit: 'a'.repeat(40) };
void _rawScope;

// @ts-expect-error — a located checkout holds a root only in POSIX form.
const _rawLocated: LocatedCheckout = { kind: 'repository', toplevel: 'C:\\work\\repo', repository: normalizedPath('C:/work/repo/.git') };
void _rawLocated;

/** Positive control: the normalizer makes a POSIX path. */
const _normalized: PosixPath = normalizedPath('C:\\work\\repo');
void _normalized;

/** Positive control: a test seam can report raw paths, because the scope reads normalize them. */
const _rawSeam: ScopeGit['observe'] = async () => ({ kind: 'repository', toplevel: 'C:\\work\\repo', repository: 'C:\\work\\repo\\.git' });
void _rawSeam;

/** Lets vitest collect the file. The proofs above run at compile time. */
it('PosixPathProofs_CompileTimeOnly_AreCollected', () => {
  expect(true).toBe(true);
});
