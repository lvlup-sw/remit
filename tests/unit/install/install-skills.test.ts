import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RuntimeMap } from '../../../src/install/runtimes/types.js';
import {
  installSkills,
  detectLayoutDrift,
  resolveSkillsManifestPath,
  hashSkillDirContent,
  installManifestVouchesForDir,
  type SkillsProvenanceManifest,
} from '../../../src/install/install-skills.js';
import { expandTilde } from '../../../src/install/install-skills.js';
import { rmrf } from '../../../tools/test-helpers/temp-dir.js';

/**
 * Minimal valid runtime map factory for unit-test use. Overrides let each
 * test vary only the field it cares about without repeating boilerplate.
 */
function makeRuntime(overrides: Partial<RuntimeMap> = {}): RuntimeMap {
  return {
    name: 'claude',

    capabilities: {},
    skillsInstallPath: '~/.claude/skills',
    detection: {
      binaries: ['claude'],
      envVars: ['CLAUDE_CODE_SESSION'],
    },

    ...overrides,
  };
}

const CLAUDE = makeRuntime();
const CODEX = makeRuntime({
  name: 'codex',
  skillsInstallPath: '~/.codex/skills',
  detection: { binaries: ['codex'], envVars: [] },
});
const GENERIC = makeRuntime({
  name: 'generic',
  skillsInstallPath: './.skills',
  detection: { binaries: [], envVars: [] },
});

const ALL_RUNTIMES: RuntimeMap[] = [CLAUDE, CODEX, GENERIC];

describe('local skill installation', () => {
  it('refuses an absent source and points to the embedded guides', async () => {
    await expect(installSkills({ agent: 'claude', runtimes: ALL_RUNTIMES }))
      .rejects.toThrow(/No local skills source.*remit skills get <name>/);
  });

  it('InstallSkills_AmbiguousDetection_InteractivePrompt', async () => {
    const prompt = vi.fn(async (_q: string, choices: string[]) => {
      expect(choices).toEqual(expect.arrayContaining(['claude', 'codex']));
      return 'claude';
    });

    await expect(installSkills({
      runtimes: ALL_RUNTIMES,
      log: () => {},
      errLog: () => {},
      homeDir: () => '/home/tester',
      isInteractive: true,
      prompt,

      detectDeps: {
        which: (cmd) =>
          cmd === 'claude' || cmd === 'codex' ? `/fake/bin/${cmd}` : null,
        env: {},
      },
    })).rejects.toThrow(/for runtime "claude"/);

    expect(prompt).toHaveBeenCalledTimes(1);
  });

  /** The error or the `errLog` output must name `--agent` as the remedy. */
  it('InstallSkills_AmbiguousDetection_NonInteractiveExitsNonZero', async () => {
    const errLines: string[] = [];

    let caught: unknown;
    try {
      await installSkills({
        runtimes: ALL_RUNTIMES,
        log: () => {},
        errLog: (msg) => errLines.push(msg),
        homeDir: () => '/home/tester',
        isInteractive: false,
        detectDeps: {
          which: (cmd) =>
            cmd === 'claude' || cmd === 'codex' ? `/fake/bin/${cmd}` : null,
          env: {},
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const combined = `${(caught as Error).message}\n${errLines.join('\n')}`;
    expect(combined).toContain('--agent');
  });

  it('InstallSkills_UnknownRuntimeFlag_PrintsSupportedList', async () => {
    let caught: unknown;
    try {
      await installSkills({
        agent: 'bogus',
        runtimes: ALL_RUNTIMES,
        log: () => {},
        errLog: () => {},
        homeDir: () => '/home/tester',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    for (const r of ALL_RUNTIMES) {
      expect(msg).toContain(r.name);
    }
    expect(msg).toContain('bogus');
  });

  it('InstallSkills_NoDetectedAgent_InstallsGenericWithMessage', async () => {
    const logs: string[] = [];

    await expect(installSkills({
      runtimes: ALL_RUNTIMES,
      log: (msg) => logs.push(msg),
      errLog: () => {},
      homeDir: () => '/home/tester',
      isInteractive: false,
      detectDeps: { which: () => null, env: {} },
    })).rejects.toThrow(/for runtime "generic"/);
    const joined = logs.join('\n');
    expect(joined.toLowerCase()).toContain('no agent detected');
    expect(joined.toLowerCase()).toContain('generic');
  });
});

/**
 * When a runtime declares `commandsInstallPath` and a `command-aliases/<runtime>/`
 * source tree exists, the install copies the alias files into the expanded
 * commands directory. Then it prints the skills destination, the commands
 * destination and a restart hint. The gate is those two conditions, never a
 * runtime name.
 *
 * `OPENCODE` declares `commandsInstallPath`, as `content/harness/runtimes/opencode.yaml`
 * does. `makeAliasFixture` builds a skills tree with one skill and an alias tree
 * with two files.
 */
describe('installSkills command aliases (T3, #1471/#1472)', () => {
  const OPENCODE = makeRuntime({
    name: 'opencode',

    capabilities: {
      canonicalCommandAliases: true,
    },
    skillsInstallPath: '~/.config/opencode/skills',
    commandsInstallPath: '~/.config/opencode/commands',
    detection: { binaries: ['opencode'], envVars: [] },
  });

  function makeAliasFixture(runtimeName: string): {
    skillsSource: string;
    aliasesSource: string;
    aliasFiles: string[];
    dispose: () => void;
  } {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-aliases-'));
    const skillsSource = path.join(tmp, 'skills');
    const aliasesSource = path.join(tmp, 'command-aliases');

    const skillDir = path.join(skillsSource, 'standard', 'sample-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# sample\n', 'utf8');

    const aliasDir = path.join(aliasesSource, runtimeName);
    fs.mkdirSync(aliasDir, { recursive: true });
    const aliasFiles = ['ideate.md', 'plan.md'];
    for (const f of aliasFiles) {
      fs.writeFileSync(path.join(aliasDir, f), `---\ndescription: ${f}\n---\n`, 'utf8');
    }

    return {
      skillsSource,
      aliasesSource,
      aliasFiles,
      dispose: () => rmrf(tmp),
    };
  }

  it('InstallSkills_OpencodeWithCommandsPath_CopiesAliasFiles', async () => {
    const fx = makeAliasFixture('opencode');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-home-'));
    try {
      await installSkills({
        agent: 'opencode',
        runtimes: [OPENCODE],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: fx.skillsSource,
        aliasesSource: fx.aliasesSource,

      });

      const destDir = expandTilde('~/.config/opencode/commands', home);
      for (const f of fx.aliasFiles) {
        expect(fs.existsSync(path.join(destDir, f))).toBe(true);
      }
    } finally {
      fx.dispose();
      rmrf(home);
    }
  });

  /** The runtime has no `commandsInstallPath`, so the install must not copy the alias tree for `generic`. */
  it('InstallSkills_RuntimeWithoutCommandsPath_WritesNoAliasFiles', async () => {
    const fx = makeAliasFixture('generic');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-home-'));
    const GENERIC_NO_CMDS = makeRuntime({
      name: 'generic',
      skillsInstallPath: '~/.agents/skills',
      detection: { binaries: [], envVars: [] },
    });
    try {
      await installSkills({
        agent: 'generic',
        runtimes: [GENERIC_NO_CMDS],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: fx.skillsSource,
        aliasesSource: fx.aliasesSource,

      });

      const commandsRoot = path.join(home, '.config', 'opencode', 'commands');
      expect(fs.existsSync(commandsRoot)).toBe(false);
      const genericCmds = expandTilde('~/.agents/commands', home);
      expect(fs.existsSync(genericCmds)).toBe(false);
    } finally {
      fx.dispose();
      rmrf(home);
    }
  });

  it('InstallSkills_Opencode_PrintsDestinationsAndRestartHint', async () => {
    const fx = makeAliasFixture('opencode');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-home-'));
    const logs: string[] = [];
    try {
      await installSkills({
        agent: 'opencode',
        runtimes: [OPENCODE],
        log: (msg) => logs.push(msg),
        errLog: () => {},
        homeDir: () => home,
        skillsSource: fx.skillsSource,
        aliasesSource: fx.aliasesSource,

      });

      const joined = logs.join('\n');
      const skillsDest = expandTilde('~/.config/opencode/skills', home);
      const cmdsDest = expandTilde('~/.config/opencode/commands', home);
      expect(joined).toContain(skillsDest);
      expect(joined).toContain(cmdsDest);
      expect(joined.toLowerCase()).toContain('restart');
    } finally {
      fx.dispose();
      rmrf(home);
    }
  });
});

/**
 * The canonical skill set comes from the shared `skills/standard/` tree. The install places
 * the set at the cross-client path (`~/.agents/skills` for user scope) and in
 * the native dir of the harness. On `win32` the cross-client entry is a file
 * copy, never a symlink. Each install updates the provenance manifest of the
 * scope, and `detectLayoutDrift` reports a changed copy and writes nothing.
 *
 * `makeSkillsTree` writes a real source tree, so placement and hashing use the
 * filesystem.
 */
describe('installSkills canonical layout + provenance (Task 010, DR-4/DR-8)', () => {
  const IS_WIN = process.platform === 'win32';

  function makeSkillsTree(spec: {
    standard: string[];
  }): { skillsSource: string; dispose: () => void } {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remit-canon-src-'));
    const skillsSource = path.join(tmp, 'skills');
    const writeSkill = (parent: string, name: string): void => {
      const dir = path.join(skillsSource, parent, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `# ${name}\n`, 'utf8');
    };
    for (const p of spec.standard) writeSkill('standard', p);
    return { skillsSource, dispose: () => rmrf(tmp) };
  }

  function makeTmpHome(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'remit-canon-home-'));
  }

  /** On POSIX each canonical entry is a symlink to the native copy. The win32 copy has its own test. */
  it('installSkills_CanonicalLayout_PlacesAgentsSkillsDir', async () => {
    const src = makeSkillsTree({ standard: ['plan', 'ideate'] });
    const home = makeTmpHome();
    try {
      await installSkills({
        agent: 'claude',
        runtimes: [CLAUDE],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: src.skillsSource,

        version: 'test-1.0.0',
      });

      const nativeDir = expandTilde('~/.claude/skills', home);
      expect(fs.existsSync(path.join(nativeDir, 'plan', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(nativeDir, 'ideate', 'SKILL.md'))).toBe(true);

      const canonicalDir = expandTilde('~/.agents/skills', home);
      expect(fs.existsSync(path.join(canonicalDir, 'plan', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(canonicalDir, 'ideate', 'SKILL.md'))).toBe(true);

      if (!IS_WIN) {
        expect(fs.lstatSync(path.join(canonicalDir, 'plan')).isSymbolicLink()).toBe(true);
        expect(fs.lstatSync(path.join(canonicalDir, 'ideate')).isSymbolicLink()).toBe(true);
      }
    } finally {
      src.dispose();
      rmrf(home);
    }
  });

  /**
   * The test injects `platform: 'win32'`. Recorders for `copyDir` and `symlink`
   * show which one ran for each placement.
   */
  it('installSkills_Win32_UsesCopyNotSymlink', async () => {
    const src = makeSkillsTree({ standard: ['plan', 'ideate'] });
    const home = makeTmpHome();
    const copyCalls: Array<{ src: string; dest: string }> = [];
    const symlinkCalls: Array<{ target: string; link: string }> = [];
    try {
      await installSkills({
        agent: 'claude',
        runtimes: [CLAUDE],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: src.skillsSource,

        version: 'test-1.0.0',
        platform: 'win32',
        copyDir: (s, d) => copyCalls.push({ src: s, dest: d }),
        symlink: (t, l) => symlinkCalls.push({ target: t, link: l }),
      });

      expect(symlinkCalls).toHaveLength(0);
      const canonicalDir = expandTilde('~/.agents/skills', home);
      const copiedIntoCanonical = copyCalls.some((c) => c.dest.startsWith(canonicalDir));
      expect(copiedIntoCanonical).toBe(true);
      const nativeDir = expandTilde('~/.claude/skills', home);
      const copiedIntoNative = copyCalls.some((c) => c.dest.startsWith(nativeDir));
      expect(copiedIntoNative).toBe(true);
    } finally {
      src.dispose();
      rmrf(home);
    }
  });

  /**
   * The manifest lists the canonical and native placements of the harness, with
   * a content hash for each skill. A second install into the same scope merges
   * into the manifest, so the native placements of both harnesses stay.
   */
  it('installSkills_EveryInstall_WritesScopedProvenanceManifest', async () => {
    const src = makeSkillsTree({
      standard: ['plan', 'ideate', 'refactor'],
    });
    const home = makeTmpHome();
    try {
      await installSkills({
        agent: 'claude',
        runtimes: [CLAUDE, CODEX],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: src.skillsSource,

        version: 'test-9.9.9',
      });

      const manifestPath = resolveSkillsManifestPath('user', home, home);
      expect(fs.existsSync(manifestPath)).toBe(true);
      const m1 = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SkillsProvenanceManifest;

      expect(m1.schema).toBe('remit-skills-provenance/v1');
      expect(m1.version).toBe('test-9.9.9');
      expect(m1.scope).toBe('user');
      expect(m1.skills).toEqual(expect.arrayContaining(['ideate', 'plan']));

      const claudeNative = m1.placements.find(
        (p) => p.harness === 'claude' && p.kind === 'native',
      );
      expect(claudeNative).toBeDefined();
      expect(Object.keys(claudeNative!.hashes).sort()).toEqual(['ideate', 'plan', 'refactor']);
      expect(m1.placements.some((p) => p.harness === 'claude' && p.kind === 'canonical')).toBe(
        true,
      );

      await installSkills({
        agent: 'codex',
        runtimes: [CLAUDE, CODEX],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: src.skillsSource,

        version: 'test-9.9.9',
      });

      const m2 = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SkillsProvenanceManifest;
      const nativeHarnesses = m2.placements
        .filter((p) => p.kind === 'native')
        .map((p) => p.harness);
      expect(nativeHarnesses).toEqual(expect.arrayContaining(['claude', 'codex']));
      expect(m2.skills).toEqual(expect.arrayContaining(['ideate', 'plan', 'refactor']));
    } finally {
      src.dispose();
      rmrf(home);
    }
  });

  /**
   * A new install reports no drift. Then the test appends to a skill file at the
   * canonical path. On POSIX that write goes through the symlink to the native
   * copy.
   */
  it('doctor_CanonicalCopyStale_ReportsDrift', async () => {
    const src = makeSkillsTree({ standard: ['plan', 'ideate'] });
    const home = makeTmpHome();
    try {
      await installSkills({
        agent: 'claude',
        runtimes: [CLAUDE],
        log: () => {},
        errLog: () => {},
        homeDir: () => home,
        skillsSource: src.skillsSource,

        version: 'test-1.0.0',
      });

      expect(detectLayoutDrift({ scope: 'user', home, projectRoot: home })).toEqual([]);

      const canonicalSkill = path.join(expandTilde('~/.agents/skills', home), 'plan', 'SKILL.md');
      fs.appendFileSync(canonicalSkill, '\nlocally edited\n', 'utf8');

      const findings = detectLayoutDrift({ scope: 'user', home, projectRoot: home });
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some((f) => f.skill === 'plan' && f.drift === 'modified')).toBe(true);
    } finally {
      src.dispose();
      rmrf(home);
    }
  });
});

describe('legacy-render + install-manifest provenance helpers', () => {
  /** A different hash for the skill, or a skill that the manifest does not record, gives `false`. */
  it('installManifestVouchesForDir_MatchesRecordedWholeDirHash', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provdir-'));
    try {
      fs.mkdirSync(path.join(dir, 'synthesis'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'synthesis', 'SKILL.md'), '# synthesis\n', 'utf8');
      const dirHash = hashSkillDirContent(path.join(dir, 'synthesis'));

      const manifest: SkillsProvenanceManifest = {
        schema: 'remit-skills-provenance/v1',
        version: '2.11.0',
        scope: 'user',
        generatedAt: new Date().toISOString(),
        skills: ['synthesis'],
        placements: [
          { harness: 'claude', kind: 'native', path: dir, hashes: { synthesis: dirHash } },
        ],
      };

      expect(installManifestVouchesForDir([manifest], 'synthesis', dirHash)).toBe(true);
      expect(installManifestVouchesForDir([manifest], 'synthesis', 'deadbeef')).toBe(false);
      expect(installManifestVouchesForDir([manifest], 'discovery', dirHash)).toBe(false);
    } finally {
      rmrf(dir);
    }
  });
});
