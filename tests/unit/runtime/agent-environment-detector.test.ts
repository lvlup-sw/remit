import { describe, it, expect } from 'vitest';
import {
  detectAgentEnvironments,
  type DetectorDeps,
} from '../../../src/runtime/agent-environment-detector.js';

/** Build an fs probe whose `readFile` and `stat` both throw ENOENT. */
function enoentFs(): NonNullable<DetectorDeps['fs']> {
  return {
    readFile: async (_p: string): Promise<string> => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      throw err;
    },
    stat: async (_p: string): Promise<{ isDirectory(): boolean }> => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      throw err;
    },
  };
}

/** The `mcpRegistered` value that the detector reports for claude-code with this fs, this home and this project. */
async function claudeMcpRegistered(fs: NonNullable<DetectorDeps['fs']>, home: string, cwd: string): Promise<boolean> {
  const result = await detectAgentEnvironments({ fs, home: () => home, cwd: () => cwd });
  const claude = result.find((r) => r.name === 'claude-code');
  if (claude === undefined) throw new Error('the detector reported no claude-code record');
  return claude.mcpRegistered;
}

describe('detectAgentEnvironments — baseline', () => {
  it('DetectAgentEnvironments_EmptyProject_ReturnsAllRuntimesWithConfigAbsent', async () => {
    const deps: DetectorDeps = {
      fs: enoentFs(),
      home: () => '/tmp/home-empty',
      cwd: () => '/tmp/project-empty',
    };

    const result = await detectAgentEnvironments(deps);

    const names = result.map((r) => r.name).sort();
    expect(names).toEqual(
      ['claude-code', 'codex', 'copilot', 'cursor', 'opencode'].sort(),
    );
    for (const env of result) {
      expect(env.configPresent).toBe(false);
      expect(env.configValid).toBe(false);
      expect(env.mcpRegistered).toBe(false);
    }
  });

  it('DetectAgentEnvironments_AbortSignalSignaled_Rejects', async () => {
    const deps: DetectorDeps = {
      fs: enoentFs(),
      home: () => '/tmp/home-abort',
      cwd: () => '/tmp/project-abort',
    };
    const controller = new AbortController();
    controller.abort();

    await expect(
      detectAgentEnvironments(deps, controller.signal),
    ).rejects.toThrow();
  });
});

/**
 * `mapFs` builds an fs probe from a map of absolute path to file content. `readFile` throws ENOENT for a path that is not in the map.
 * `stat` reports each path in `dirs` as a directory, and it throws ENOENT for a path that is in neither.
 */
describe('detectAgentEnvironments — claude-code', () => {
  function mapFs(files: Record<string, string>, dirs: string[] = []): NonNullable<DetectorDeps['fs']> {
    return {
      readFile: async (p: string): Promise<string> => {
        if (p in files) return files[p]!;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      stat: async (p: string): Promise<{ isDirectory(): boolean }> => {
        if (dirs.includes(p)) return { isDirectory: () => true };
        if (p in files) return { isDirectory: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
  }

  it('DetectAgentEnvironments_ClaudeJsonPresentWithRemitMcp_ReturnsMcpRegisteredTrue', async () => {
    const home = '/tmp/home-claude-ok';
    const claudeJson = `${home}/.claude.json`;
    const body = JSON.stringify({
      mcpServers: {
        remit: { command: 'node', args: ['dist/index.js'] },
      },
    });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [claudeJson]: body }),
      home: () => home,
      cwd: () => '/tmp/proj',
    });

    const claude = result.find((r) => r.name === 'claude-code');
    expect(claude).toBeDefined();
    expect(claude!.configPresent).toBe(true);
    expect(claude!.configValid).toBe(true);
    expect(claude!.mcpRegistered).toBe(true);
    expect(claude!.skillsDir).toBe(`${home}/.claude/skills`);
  });

  it('DetectAgentEnvironments_ClaudeJsonPresentWithoutRemitMcp_ReturnsMcpRegisteredFalse', async () => {
    const home = '/tmp/home-claude-no-mcp';
    const claudeJson = `${home}/.claude.json`;
    const body = JSON.stringify({ mcpServers: { other: { command: 'x' } } });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [claudeJson]: body }),
      home: () => home,
      cwd: () => '/tmp/proj',
    });

    const claude = result.find((r) => r.name === 'claude-code')!;
    expect(claude.configPresent).toBe(true);
    expect(claude.configValid).toBe(true);
    expect(claude.mcpRegistered).toBe(false);
  });

  /**
   * An older installer pointed the entry at `~/.claude/mcp-servers/remit-mcp.js`, which starts no server.
   * The detector reports it as not registered, so the doctor check warns and onboard starts the writer.
   */
  it('DetectAgentEnvironments_StaleBundleEntry_ReturnsMcpRegisteredFalse', async () => {
    const home = '/tmp/home-stale-entry';
    const body = JSON.stringify({
      mcpServers: {
        remit: { type: 'stdio', command: 'node', args: [`${home}/.claude/mcp-servers/remit-mcp.js`] },
      },
    });

    expect(await claudeMcpRegistered(mapFs({ [`${home}/.claude.json`]: body }), home, '/tmp/proj')).toBe(false);
  });

  /** The stale rule matches the `node` command only. Another command with the same argument is a hand edit, and it counts as registered. */
  it('DetectAgentEnvironments_NonNodeEntryInTheBundleDir_ReturnsMcpRegisteredTrue', async () => {
    const home = '/tmp/home-bun-entry';
    const body = JSON.stringify({
      mcpServers: {
        remit: { type: 'stdio', command: 'bun', args: [`${home}/.claude/mcp-servers/remit-mcp.js`] },
      },
    });

    expect(await claudeMcpRegistered(mapFs({ [`${home}/.claude.json`]: body }), home, '/tmp/proj')).toBe(true);
  });

  /** The older installer wrote only `remit-mcp.js` in the bundle directory. A `node` entry that starts another file there is a hand edit, and it counts as registered. */
  it('DetectAgentEnvironments_NodeEntryForAnotherFileInTheBundleDir_ReturnsMcpRegisteredTrue', async () => {
    const home = '/tmp/home-node-other-file';
    const body = JSON.stringify({
      mcpServers: {
        remit: { type: 'stdio', command: 'node', args: [`${home}/.claude/mcp-servers/my-remit.js`] },
      },
    });

    expect(await claudeMcpRegistered(mapFs({ [`${home}/.claude.json`]: body }), home, '/tmp/proj')).toBe(true);
  });

  it('DetectAgentEnvironments_ClaudeJsonMalformed_ReturnsConfigValidFalse', async () => {
    const home = '/tmp/home-claude-bad';
    const claudeJson = `${home}/.claude.json`;

    const result = await detectAgentEnvironments({
      fs: mapFs({ [claudeJson]: '{not-json' }),
      home: () => home,
      cwd: () => '/tmp/proj',
    });

    const claude = result.find((r) => r.name === 'claude-code')!;
    expect(claude.configPresent).toBe(true);
    expect(claude.configValid).toBe(false);
    expect(claude.mcpRegistered).toBe(false);
  });
});

describe('detectAgentEnvironments — cursor/codex/copilot/opencode', () => {
  function mapFs(files: Record<string, string>, dirs: string[] = []): NonNullable<DetectorDeps['fs']> {
    return {
      readFile: async (p: string): Promise<string> => {
        if (p in files) return files[p]!;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      stat: async (p: string): Promise<{ isDirectory(): boolean }> => {
        if (dirs.includes(p)) return { isDirectory: () => true };
        if (p in files) return { isDirectory: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
  }

  it('DetectAgentEnvironments_CursorMcpJsonPresent_ReturnsCursorConfigPresent', async () => {
    const cwd = '/tmp/proj-cursor';
    const mcpJson = `${cwd}/.cursor/mcp.json`;
    const body = JSON.stringify({
      mcpServers: { remit: { command: 'node' }, 'remit-readonly': { command: 'node' } },
    });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [mcpJson]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const cursor = result.find((r) => r.name === 'cursor')!;
    expect(cursor.configPresent).toBe(true);
    expect(cursor.configValid).toBe(true);
    expect(cursor.mcpRegistered).toBe(true);
  });

  /**
   * An older onboard wrote an `npx` launch of a registry package as the cursor entry.
   * The detector reports it as not registered, so the doctor check warns and onboard writes the `remit mcp` entry.
   */
  it('DetectAgentEnvironments_CursorRegistryPackageEntry_ReturnsMcpRegisteredFalse', async () => {
    const cwd = '/tmp/proj-cursor-registry';
    const legacy = { command: 'npx', args: ['-y', '@anthropic-ai/claude-code', '--mcp-server-name=remit'], type: 'stdio' };
    const versioned = { command: 'npx', args: ['@anthropic-ai/claude-code@1.0.0'], type: 'stdio' };

    for (const remit of [legacy, versioned]) {
      const result = await detectAgentEnvironments({
        fs: mapFs({ [`${cwd}/.cursor/mcp.json`]: JSON.stringify({ mcpServers: { remit } }) }),
        home: () => '/tmp/home',
        cwd: () => cwd,
      });

      const cursor = result.find((r) => r.name === 'cursor')!;
      expect(cursor.configPresent).toBe(true);
      expect(cursor.configValid).toBe(true);
      expect(cursor.mcpRegistered).toBe(false);
    }
  });

  /** The rule matches only the legacy registry package. An `npx` entry for another package is a hand edit, and it counts as registered. */
  it('DetectAgentEnvironments_CursorNpxEntryForAnotherPackage_ReturnsMcpRegisteredTrue', async () => {
    const cwd = '/tmp/proj-cursor-hand-edit';
    const body = JSON.stringify({
      mcpServers: {
        remit: { command: 'npx', args: ['my-remit-wrapper@2.0.0'] },
        'remit-readonly': { command: 'remit', args: ['mcp'] },
      },
    });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [`${cwd}/.cursor/mcp.json`]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    expect(result.find((r) => r.name === 'cursor')!.mcpRegistered).toBe(true);
  });

  /** A `.vscode/mcp.json` with the legacy registry package entry makes copilot present and not registered, also without an instruction file. */
  it('DetectAgentEnvironments_VscodeMcpJsonRegistryPackageEntry_ReturnsCopilotPresentAndNotRegistered', async () => {
    const cwd = '/tmp/proj-vscode-registry';
    const vscodeMcp = `${cwd}/.vscode/mcp.json`;
    const body = JSON.stringify({
      mcpServers: { remit: { command: 'npx', args: ['-y', '@anthropic-ai/claude-code', '--mcp-server-name=remit'] } },
    });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [vscodeMcp]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const copilot = result.find((r) => r.name === 'copilot')!;
    expect(copilot.configPath).toBe(vscodeMcp);
    expect(copilot.configPresent).toBe(true);
    expect(copilot.configValid).toBe(true);
    expect(copilot.mcpRegistered).toBe(false);
  });

  /** A `.vscode/mcp.json` with both local `remit mcp` entries does not make copilot present. Only the instruction files do. */
  it('DetectAgentEnvironments_VscodeMcpJsonLocalBinaryEntry_LeavesCopilotAbsent', async () => {
    const cwd = '/tmp/proj-vscode-local';
    const body = JSON.stringify({
      mcpServers: {
        remit: { command: 'remit', args: ['mcp', '--operator'], type: 'stdio' },
        'remit-readonly': { command: 'remit', args: ['mcp'], type: 'stdio' },
      },
    });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [`${cwd}/.vscode/mcp.json`]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    expect(result.find((r) => r.name === 'copilot')!.configPresent).toBe(false);
  });

  /**
   * An older onboard wrote only the `remit` entry. The reviewer names `remit-readonly`, so the
   * file needs the writer. Cursor reports not registered, and the doctor check warns.
   */
  it('DetectAgentEnvironments_CursorWithoutReadOnlyEntry_ReturnsMcpRegisteredFalse', async () => {
    const cwd = '/tmp/proj-cursor-no-readonly';
    const body = JSON.stringify({ mcpServers: { remit: { command: 'remit', args: ['mcp', '--operator'], type: 'stdio' } } });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [`${cwd}/.cursor/mcp.json`]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const cursor = result.find((r) => r.name === 'cursor');
    expect(cursor?.configPresent).toBe(true);
    expect(cursor?.mcpRegistered).toBe(false);
  });

  /** A `.vscode/mcp.json` with only the `remit` entry makes copilot present and not registered, also without an instruction file. */
  it('DetectAgentEnvironments_VscodeMcpJsonWithoutReadOnlyEntry_ReturnsCopilotPresentAndNotRegistered', async () => {
    const cwd = '/tmp/proj-vscode-no-readonly';
    const vscodeMcp = `${cwd}/.vscode/mcp.json`;
    const body = JSON.stringify({ mcpServers: { remit: { command: 'remit', args: ['mcp', '--operator'], type: 'stdio' } } });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [vscodeMcp]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const copilot = result.find((r) => r.name === 'copilot');
    expect(copilot?.configPath).toBe(vscodeMcp);
    expect(copilot?.configPresent).toBe(true);
    expect(copilot?.configValid).toBe(true);
    expect(copilot?.mcpRegistered).toBe(false);
  });

  /** The codex probe checks only that `.codex/` exists, so `configValid` equals `configPresent`. */
  it('DetectAgentEnvironments_CodexDirPresent_ReturnsCodexConfigPresent', async () => {
    const cwd = '/tmp/proj-codex';
    const codexDir = `${cwd}/.codex`;

    const result = await detectAgentEnvironments({
      fs: mapFs({}, [codexDir]),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const codex = result.find((r) => r.name === 'codex')!;
    expect(codex.configPresent).toBe(true);
    expect(codex.configValid).toBe(true);
  });

  it('DetectAgentEnvironments_CopilotInstructionsPresent_ReturnsCopilotConfigPresent', async () => {
    const cwd = '/tmp/proj-copilot';
    const githubInstructions = `${cwd}/.github/copilot-instructions.md`;

    const result = await detectAgentEnvironments({
      fs: mapFs({ [githubInstructions]: '# Copilot instructions' }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const copilot = result.find((r) => r.name === 'copilot')!;
    expect(copilot.configPresent).toBe(true);
  });

  it('DetectAgentEnvironments_OpencodeDirPresent_ReturnsOpencodeConfigPresent', async () => {
    const cwd = '/tmp/proj-opencode';
    const mcpJson = `${cwd}/.opencode/mcp.json`;
    const body = JSON.stringify({
      mcpServers: { remit: { command: 'node' } },
    });

    const result = await detectAgentEnvironments({
      fs: mapFs({ [mcpJson]: body }),
      home: () => '/tmp/home',
      cwd: () => cwd,
    });

    const opencode = result.find((r) => r.name === 'opencode')!;
    expect(opencode.configPresent).toBe(true);
    expect(opencode.configValid).toBe(true);
    expect(opencode.mcpRegistered).toBe(true);
  });
});
