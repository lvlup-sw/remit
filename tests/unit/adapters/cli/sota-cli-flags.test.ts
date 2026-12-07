/**
 * CLI flag binding tests for SOTA verbs and new options (`--tasks`, `--overlay-of`, `--neighbors`, `--intent`).
 * @oracle-sources: ../../../../src/adapters/cli/cli.ts, ../../../../.remit/invariants.md
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ToolResult } from '../../../../src/format.js';

vi.mock('../../../../src/dispatch/core/dispatch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dispatch/core/dispatch.js')>(),
  dispatch: vi.fn<(tool: string, args: Record<string, unknown>, ctx: unknown) => Promise<ToolResult>>(
    async () => ({
      success: true,
      data: { mocked: true },
    }),
  ),
}));

vi.mock('../../../../src/contract/action-request.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../../src/contract/action-request.js')>();
  const { dispatch } = await import('../../../../src/dispatch/core/dispatch.js');
  const { toEnvelope } = await import('../../../../src/format.js');
  return {
    ...original,
    handleActionRequest: async (
      action: string,
      args: Record<string, unknown>,
      ctx: DispatchContext,
    ) => toEnvelope(await dispatch(action, args, ctx)),
  };
});

vi.mock('../../../../src/adapters/cli/cli-format.js', () => ({
  prettyPrint: vi.fn(),
  printError: vi.fn(),
  toCliResult: vi.fn(),
}));

import { buildCli } from '../../../../src/adapters/cli/cli.js';
import { dispatch, type DispatchContext } from '../../../../src/dispatch/core/dispatch.js';
import type { EventStore } from '../../../../src/events/store.js';

function createTestContext(): DispatchContext {
  return {
    stateDir: '/tmp/remit-sota-cli-test',
    eventStore: {} as unknown as EventStore,
    enableTelemetry: false,
  };
}

describe('SOTA CLI verbs and flags', () => {
  let ctx: DispatchContext;

  beforeEach(() => {
    vi.clearAllMocks();
    ctx = createTestContext();
  });

  it('registers validate_plan, verify_claim, analyze_design, and propose_decision with kebab-case top-level aliases', () => {
    const program = buildCli(ctx);
    const namesAndAliases = program.commands.flatMap((c) => [c.name(), ...c.aliases()]);
    expect(namesAndAliases).toEqual(
      expect.arrayContaining([
        'validate_plan', 'validate-plan',
        'verify_claim', 'verify-claim',
        'analyze_design', 'analyze-design',
        'propose_decision', 'propose-decision',
      ]),
    );
  });

  it('remit settle --tasks parses CSV into taskSlice', async () => {
    const program = buildCli(ctx);
    await program.parseAsync([
      'node', 'remit', 'settle',
      '--feature-id', 'feat-a',
      '--capsule-version', '1',
      '--batch-id', 'b-1',
      '--tasks', 'T-01,T-02',
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      'settle',
      expect.objectContaining({
        featureId: 'feat-a',
        capsuleVersion: 1,
        batchId: 'b-1',
        taskSlice: ['T-01', 'T-02'],
      }),
      expect.anything(),
    );
  });

  it('remit prepare --overlay-of parses JSON into overlayOf', async () => {
    const overlay = { capsuleVersion: '1', baseRootDigest: 'a'.repeat(64), changedTasks: ['T-01'] };
    const program = buildCli(ctx);
    await program.parseAsync([
      'node', 'remit', 'prepare',
      '--feature-id', 'feat-a',
      '--repo-root', '/tmp/repo',
      '--overlay-of', JSON.stringify(overlay),
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      'prepare',
      expect.objectContaining({
        featureId: 'feat-a',
        repoRoot: '/tmp/repo',
        overlayOf: overlay,
      }),
      expect.anything(),
    );
  });

  it('remit design --neighbors --intent maps to includeNeighbors and intentQuery', async () => {
    const program = buildCli(ctx);
    await program.parseAsync([
      'node', 'remit', 'design',
      '--current',
      '--path', 'src/verbs/',
      '--neighbors',
      '--intent', 'input validation',
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      'design',
      expect.objectContaining({
        current: true,
        path: 'src/verbs/',
        includeNeighbors: true,
        intentQuery: 'input validation',
      }),
      expect.anything(),
    );
  });

  it('remit validate-plan, verify-claim, analyze-design, and propose-decision dispatch cleanly', async () => {
    const program = buildCli(ctx);
    await program.parseAsync(['node', 'remit', 'validate-plan', '--text', '# Plan']);
    expect(dispatch).toHaveBeenCalledWith(
      'validate_plan',
      expect.objectContaining({ text: '# Plan' }),
      expect.anything(),
    );

    await program.parseAsync([
      'node', 'remit', 'analyze-design',
      '--artifact-content', '# Spec',
      '--budget-k', '8',
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      'analyze_design',
      expect.objectContaining({ artifactContent: '# Spec', budgetK: 8 }),
      expect.anything(),
    );

    await program.parseAsync([
      'node', 'remit', 'verify-claim',
      '-f', 'feat-a',
      '-t', 'T-01',
      '--claim', '{"fields":{},"evidence":[]}',
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      'verify_claim',
      expect.objectContaining({
        featureId: 'feat-a',
        taskId: 'T-01',
        claim: { fields: {}, evidence: [] },
      }),
      expect.anything(),
    );

    await program.parseAsync([
      'node', 'remit', 'propose-decision',
      '-f', 'feat-a',
      '-t', 'T-01',
      '--question', 'Empty input?',
      '--contrast', '{"input":"","optionA":"reject","optionB":"empty","frame":"validation"}',
    ]);
    expect(dispatch).toHaveBeenCalledWith(
      'propose_decision',
      expect.objectContaining({
        featureId: 'feat-a',
        taskId: 'T-01',
        question: 'Empty input?',
        contrast: { input: '', optionA: 'reject', optionB: 'empty', frame: 'validation' },
      }),
      expect.anything(),
    );
  });
});
