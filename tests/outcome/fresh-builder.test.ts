/** Exercises the approved plan handoff through fresh CLI processes and the durable decision history. */
import { createHash } from 'node:crypto';
import { spawnAsync } from '../../tools/test-helpers/spawn.js';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { implementAndSettleFeature, prepareApprovedFeature, platformBinaryPath, writeInputJson, runCli, runGit, withOutcomeWorkspace } from './_helpers/cli-workflow.js';

/** The builder reopens custody by pin and the later reader gets the choice from the settlement. */
it.each([false, true])('Fresh builder recovers the approved decision (already passes on base: %s)', async (alreadyPassed) => {
  await withOutcomeWorkspace(async (ws) => {
    const runner = path.join(ws.repo, 'checks.cjs');
    fs.appendFileSync(runner, "if (process.argv[2] === 'probe') for (const file of process.argv.slice(3)) require('./' + file);\n");
    if (alreadyPassed) {
      fs.mkdirSync(path.join(ws.repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws.repo, 'src/answer.cjs'), 'module.exports = 42;\n');
      await runGit(ws.repo, ['add', 'src/answer.cjs']);
    }
    const decisions = [
      { id: 'D-answer', question: 'Which answer?', default: '41', answer: '42', check: { kind: 'test', path: 'tests/answer.test.cjs' }, status: 'answered', appliesTo: ['alpha'], round: 1 },
      { id: 'D-module', question: 'How is the answer exported?', default: 'Choose a module form.', status: 'delegated', appliesTo: ['alpha'], round: 1 },
    ];
    const planText = ws.planText.replace('"version": 1,', '"version": 1, "decisions": ' + JSON.stringify(decisions) + ',');
    fs.writeFileSync(path.join(ws.repo, 'design.md'), planText);
    await runGit(ws.repo, ['commit', '-qam', 'approve decisions']);
    const featureId = 'fresh-builder';
    const prepared = await prepareApprovedFeature({ ...ws, planText, planDigest: createHash('sha256').update(planText).digest('hex') }, featureId);
    expect(prepared.result.status, prepared.result.stdout).toBe(0);
    const fixture = path.join(import.meta.dirname, '_helpers/fresh-builder.mjs');
    const built = await spawnAsync(process.execPath, [fixture, platformBinaryPath(), featureId, '1'], { cwd: ws.repo, env: {
      ...process.env, HOME: ws.home, USERPROFILE: ws.home, WORKFLOW_STATE_DIR: ws.stateDir,
      REMIT_TELEMETRY: 'false', NON_INTERACTIVE: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
    } });
    expect(built.status, built.stderr).toBe(0);
    const { claim, critic, baseCommit, answer, head } = JSON.parse(built.stdout);
    expect(answer).toBe(42);
    expect(claim.baseRuns[0].exitCode).toBe(alreadyPassed ? 0 : 1);
    if (!alreadyPassed) expect(claim.baseRuns[0].output).toContain('MODULE_NOT_FOUND');
    await runGit(ws.repo, ['merge', '--no-edit', head]);
    const tip = await runGit(ws.repo, ['rev-parse', 'HEAD']);
    const settleFile = writeInputJson(ws, 'handoff-settle.json', { featureId, capsuleVersion: 1, batchId: 'handoff',
      claims: [claim], critic: { stageId: critic.stepId, reviewedTip: tip, high: 0, medium: 0, low: 0, dimensionResults: {} } });
    const receipt = await runCli(ws, ['settle', '--input', settleFile, '--json']);
    expect(receipt.json, receipt.stdout).toMatchObject({ success: true, data: { acceptedTasks: ['alpha'], critic: { verdict: 'APPROVED' } } });
    const verified = await runCli(ws, ['design', '--history', featureId + '#D-answer', '--json']);
    const expected = alreadyPassed ? { level: 'settled-under', checkNote: 'cannot-fail' }
      : { level: 'verified', baseCommit, finalCommit: tip, baseOutcome: 'failed', finalOutcome: 'passed' };
    expect(verified.json, verified.stdout).toMatchObject({ data: { versions: [{ results: [{ result: expected }] }] } });
    const history = await runCli(ws, ['design', '--history', featureId + '#D-module', '--json']);
    expect(history.json, history.stdout).toMatchObject({ success: true, data: { versions: [{ results: [
      { result: { kind: 'decision', level: 'chosen', choices: [{ statement: 'D-module: use CommonJS.' }] } },
    ] }] } });

    if (alreadyPassed) return;
    fs.writeFileSync(runner, fs.readFileSync(runner, 'utf8').replace("assert.equal(require('./src/answer.cjs'), 42)",
      "assert.equal(typeof require('./src/answer.cjs'), 'number')"));
    for (const supersedes of [false, true]) {
      const laterId = supersedes ? 'replace-answer' : 'preserve-answer';
      const replacement = [{ id: 'D-replacement', question: 'Which check applies?', default: 'Use the revised check.',
        status: 'approved', appliesTo: ['alpha'], round: 1, ...(supersedes ? { supersedes: [featureId + '#D-answer'] } : {}) }];
      const laterPlan = ws.planText.replaceAll('tests/answer.test.cjs', 'tests/numeric.test.cjs').replace('"version": 1,', '"version": 1, "decisions": ' + JSON.stringify(replacement) + ',');
      fs.writeFileSync(path.join(ws.repo, 'design.md'), laterPlan);
      await runGit(ws.repo, ['commit', '-qam', laterId]);
      const preparedLater = await prepareApprovedFeature({ ...ws, planText: laterPlan,
        planDigest: createHash('sha256').update(laterPlan).digest('hex') }, laterId);
      expect(preparedLater.result.status, preparedLater.result.stdout).toBe(0);
      const oldTree = path.join(ws.root, 'wt-alpha');
      await runGit(oldTree, ['branch', '-m', 'completed-' + laterId]);
      await runGit(ws.repo, ['worktree', 'move', oldTree, path.join(ws.root, 'old-' + laterId)]);
      const later = await implementAndSettleFeature(ws, laterId, 1, {}, 'module.exports = 43; // ' + laterId + '\n', {},
        "require('node:assert/strict').equal(typeof require('../src/answer.cjs'), 'number');\n", 'tests/numeric.test.cjs');
      const data = later.result.json?.data as { findings?: { message?: string }[]; acceptedTasks?: string[] };
      if (supersedes) {
        expect(data, later.result.stdout).toMatchObject({ acceptedTasks: ['alpha'], findings: [] });
        const previous = await runCli(ws, ['design', '--history', featureId + '#D-answer', '--json']);
        expect(JSON.stringify(previous.json)).toContain('superseded');
      } else {
        expect(data.findings, later.result.stdout).toEqual(expect.arrayContaining([
          expect.objectContaining({ message: expect.stringContaining('Decision ' + featureId + '#D-answer@1 failed') }),
        ]));
      }
    }
  });
});
