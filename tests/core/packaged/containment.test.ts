/**
 * Compare the CLI build's library with the rendered skill tree. Mutations of
 * the materialized library must not change the inventory of expected files.
 * @oracle-sources: committed rendered skill tree, resources serialized for the native CLI
 */
import { readSkillLibrary } from '../../../src/install/build-skills/library.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { digestText } from '../../../tools/conformance/src/install/artifact-agreement.js';
import {
  PackedContainmentError,
  assertPackedContainment,
  classifyProjectionPath,
  enumerateProjections,
  skillSpecs,
  readPackedProjectionLayer,
  verifyContainment,
  verifyPackedContainment,
  type ContainmentResult,
  type ProjectionKind,
  type RequiredProjection,
} from '../../../tools/conformance/src/install/projection-containment.js';
import { rmrf } from '../../../tools/test-helpers/temp-dir.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(startDir: string): string {
  let cursor = path.resolve(startDir);
  for (let i = 0; i < 10; i += 1) {
    if (
      fs.existsSync(path.join(cursor, 'package.json')) &&
      fs.existsSync(path.join(cursor, 'tools', 'release', 'build-binary.ts'))
    ) {
      return cursor;
    }
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  throw new Error(`unable to locate repo root from ${startDir}`);
}

const REPO_ROOT = findRepoRoot(HERE);

let workDir = '';
let pristinePackageDir = '';
const PACKED_KINDS: readonly ProjectionKind[] = skillSpecs().map((s) => s.kind);
/** The required inventory. The setup hook reads it one time from the source tree. */
let sourceProjections: readonly RequiredProjection[] = [];

function firstOfKind(kind: ProjectionKind): RequiredProjection {
  const found = sourceProjections.find((p) => p.kind === kind);
  if (found === undefined) throw new Error(`no source projection enumerated for kind '${kind}'`);
  return found;
}

/** Copies the unpacked package into a fresh scratch tree. */
function scratchCopy(label: string): string {
  const dest = path.join(workDir, `scratch-${label}`, 'package');
  rmrf(path.dirname(dest));
  fs.cpSync(pristinePackageDir, dest, { recursive: true });
  return dest;
}

/**
 * Reads the packed tree from disk and checks it against the source inventory from the setup hook.
 * It makes the comparison of `verifyPackedContainment` without a new walk of the source tree in
 * each loop pass. The two reads stay independent. The helper reads the packed side after each
 * mutation. The setup hook read the source side before any mutation. Each test that uses this
 * helper also calls `assertPackedContainment`, which reads both sides itself.
 */
function verifyPackedAgainstSource(packageDir: string): ContainmentResult {
  const packed = readPackedProjectionLayer(packageDir);
  return verifyContainment({ required: sourceProjections, layers: [packed.layer] });
}

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-embedded-'));
  pristinePackageDir = path.join(workDir, 'pristine');
  const library = readSkillLibrary(REPO_ROOT);
  for (const [skill, resources] of Object.entries(library)) {
    if (skill === '_shared') continue;
    for (const [file, contents] of Object.entries(resources)) {
      const dest = path.join(pristinePackageDir, 'rendered/skills/standard', skill, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, contents);
    }
  }
  sourceProjections = enumerateProjections(REPO_ROOT, skillSpecs()).projections;
});

afterAll(() => {
  if (workDir !== '') rmrf(workDir);
});

describe('projection containment against packed bytes', () => {
  it('contains the rendered skills and references', () => {
    const packed = readPackedProjectionLayer(pristinePackageDir);
    expect(packed.paths.length).toBe(sourceProjections.length);
    for (const kind of PACKED_KINDS) {
      const anyOfKind = packed.paths.some((p) => classifyProjectionPath(p, skillSpecs()) === kind);
      expect(anyOfKind, `packed library carries no ${kind} projection`).toBe(true);
    }
  });

  it('every authored projection is present in the library byte-for-byte', () => {
    const result = assertPackedContainment({ repoRoot: REPO_ROOT, packageDir: pristinePackageDir });
    expect(result.ok).toBe(true);
    expect(result.violations).toHaveLength(0);
    expect(result.unexpected).toHaveLength(0);
    expect(result.checked).toBe(sourceProjections.length);
    expect(result.packedCount).toBe(result.checked);
  });

  /**
   * The source inventory does not depend on the artifact. The test deletes one packed skill, so
   * the packed side shrinks by one. A new read of the source tree keeps its length and still holds
   * the deleted path. This independence lets each assertion in the suite fail.
   */
  it('the inventory authority is independent of the packed artifact', () => {
    const scratch = scratchCopy('independence');
    const before = readPackedProjectionLayer(scratch);
    const victim = firstOfKind('skill');

    fs.rmSync(path.join(scratch, victim.path));

    const after = readPackedProjectionLayer(scratch);
    expect(after.paths.length).toBe(before.paths.length - 1);
    expect(after.paths).not.toContain(victim.path);
    const reread = enumerateProjections(REPO_ROOT, skillSpecs()).projections;
    expect(reread.length).toBe(sourceProjections.length);
    expect(reread.some((p) => p.path === victim.path)).toBe(true);
  });
});

describe('seeded packed-artifact defects', () => {
  /**
   * BLOCKING CLAIM: a projection that is absent from the shipped library must fail verification,
   * for each embedded projection kind on its own.
   *
   * @kill-seam: the packed bytes read off disk by readPackedProjectionLayer — delete one projection file from the unpacked library and the source-tree inventory still requires it, so verification must report `missing`
   *
   * NEGATIVE TWIN: the same scratch tree passes again after the test restores the file. That
   * attributes the failure to the deletion, not to the fixture setup. Last,
   * `assertPackedContainment` must throw a `PackedContainmentError` that names the path and
   * `missing`.
   */
  it('PackedContainment_DeletedProjectionFile_FailsVerification', () => {
    const scratch = scratchCopy('deleted');

    for (const kind of PACKED_KINDS) {
      const victim = firstOfKind(kind);
      const abs = path.join(scratch, victim.path);
      const saved = fs.readFileSync(abs, 'utf8');

      fs.rmSync(abs);
      expect(fs.existsSync(abs)).toBe(false);

      const result = verifyPackedAgainstSource(scratch);
      expect(result.ok, `deleting packed ${kind} '${victim.path}' did not fail verification`).toBe(false);

      const violation = result.violations.find((v) => v.id === victim.id);
      expect(violation, `no violation raised for deleted ${kind} '${victim.path}'`).toBeDefined();
      expect(violation?.kind).toBe('missing');
      expect(violation?.projection).toBe(kind);
      expect(violation?.detail).toContain(victim.path);

      fs.writeFileSync(abs, saved, 'utf8');
      const restored = verifyPackedAgainstSource(scratch);
      expect(restored.ok, `restoring packed ${kind} '${victim.path}' did not return to green`).toBe(true);
    }

    const skill = firstOfKind('skill');
    fs.rmSync(path.join(scratch, skill.path));
    let thrown: unknown;
    try {
      assertPackedContainment({ repoRoot: REPO_ROOT, packageDir: scratch });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PackedContainmentError);
    expect((thrown as PackedContainmentError).message).toContain(skill.path);
    expect((thrown as PackedContainmentError).message).toContain('missing');
  });

  /**
   * BLOCKING CLAIM: a projection with rewritten bytes in the shipped library must fail
   * verification. The path is the same and the content differs, so only a content digest finds it.
   * The test first checks that the tampered text has a different digest.
   *
   * @kill-seam: the content digest of the packed bytes versus the authored source digest — rewrite one packed projection file in place and verification must report `content-mismatch`, not merely `missing`
   *
   * NEGATIVE TWIN: a rewrite of the same content with CRLF line endings must pass, because the
   * digest changes CRLF to LF first. A failure there means that the fixture detects any write, not
   * a content change. Last, `assertPackedContainment` must throw a `PackedContainmentError` that
   * names the path and `content-mismatch`.
   */
  it('PackedContainment_RewrittenProjectionBytes_FailsVerification', () => {
    const scratch = scratchCopy('rewritten');

    for (const kind of PACKED_KINDS) {
      const victim = firstOfKind(kind);
      const abs = path.join(scratch, victim.path);
      const saved = fs.readFileSync(abs, 'utf8');

      const tampered = `${saved}\nT29-TAMPERED-PROJECTION-BYTES\n`;
      expect(digestText(tampered)).not.toBe(digestText(saved));

      fs.writeFileSync(abs, tampered, 'utf8');
      expect(fs.existsSync(abs), 'the rewritten file must still exist at the same path').toBe(true);

      const result = verifyPackedAgainstSource(scratch);
      expect(result.ok, `rewriting packed ${kind} '${victim.path}' did not fail verification`).toBe(false);

      const violation = result.violations.find((v) => v.id === victim.id);
      expect(violation, `no violation raised for rewritten ${kind} '${victim.path}'`).toBeDefined();
      expect(violation?.kind).toBe('content-mismatch');
      expect(violation?.projection).toBe(kind);
      expect(violation?.detail).toContain(victim.digest);

      fs.writeFileSync(abs, saved.replace(/\r?\n/g, '\r\n'), 'utf8');
      const crlf = verifyPackedAgainstSource(scratch);
      expect(crlf.ok, `a CRLF-only rewrite of ${kind} '${victim.path}' must not fail containment`).toBe(true);

      fs.writeFileSync(abs, saved, 'utf8');
    }

    const skill = firstOfKind('skill');
    const abs = path.join(scratch, skill.path);
    fs.writeFileSync(abs, `${fs.readFileSync(abs, 'utf8')}\nT29-TAMPERED-PROJECTION-BYTES\n`, 'utf8');
    let thrown: unknown;
    try {
      assertPackedContainment({ repoRoot: REPO_ROOT, packageDir: scratch });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PackedContainmentError);
    expect((thrown as PackedContainmentError).message).toContain('content-mismatch');
    expect((thrown as PackedContainmentError).message).toContain(skill.path);
  });

  /**
   * A library that holds a projection the source tree does not require must fail. A proof from one
   * shared map cannot find this case, because the extra file becomes an extra inventory entry.
   */
  it('an unauthored projection added to the library fails verification', () => {
    const scratch = scratchCopy('smuggled');
    const smuggled = 'rendered/skills/standard/execute-capsule/extra.md';
    fs.writeFileSync(path.join(scratch, smuggled), '# smuggled skill\n', 'utf8');

    const result = verifyPackedContainment({ repoRoot: REPO_ROOT, packageDir: scratch });
    expect(result.ok).toBe(false);
    expect(result.unexpected).toContain(smuggled);
  });

  /**
   * An empty packed tree and an absent directory must throw. A result of zero required projections
   * and zero violations proves nothing.
   */
  it('an empty packed tree fails loudly instead of proving nothing', () => {
    const empty = path.join(workDir, 'empty-package');
    rmrf(empty);
    fs.mkdirSync(empty, { recursive: true });
    expect(() => readPackedProjectionLayer(empty)).toThrow(/ZERO projection files/);
    expect(() =>
      verifyPackedContainment({ repoRoot: REPO_ROOT, packageDir: path.join(workDir, 'never-unpacked') }),
    ).toThrow(/missing or not a directory/);
  });
});
