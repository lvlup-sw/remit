/** Exercises the approved plan handoff through fresh CLI processes and the durable decision history. */
import { createHash } from 'node:crypto';
import { spawnAsync } from '../../tools/test-helpers/spawn.js';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { implementAndSettleFeature, prepareApprovedFeature, runCli, runGit, withOutcomeWorkspace } from './_helpers/cli-workflow.js';

/** The builder reopens custody by pin and the later reader gets the choice from the settlement. */
it('FreshBuilder_ReopensApprovedDecisionsAndRecordsTheDelegatedChoice', async () => {
  await withOutcomeWorkspace(async (ws) => {
    const runner = path.join(ws.repo, 'checks.cjs');
    fs.appendFileSync(runner, "if (process.argv[2] === 'probe') for (const file of process.argv.slice(3)) require('./' + file);\n");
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
    const chunks: Buffer[] = [];
    let offset: number | undefined = 0;
    let capsuleDigest = '';
    while (offset !== undefined) {
      const result = await runCli(ws, ['capsule', '--stream-id', featureId, '--capsule-version', '1', '--part', 'bytes', '--offset', String(offset), '--json']);
      expect(result.status, result.stdout).toBe(0);
      const bytes = result.json?.data as { nextOffset?: number; offset: number; base64: string; capsuleDigest: string };
      expect(bytes.offset).toBe(offset);
      chunks.push(Buffer.from(bytes.base64, 'base64'));
      capsuleDigest = bytes.capsuleDigest;
      offset = bytes.nextOffset;
    }
    const saved = Buffer.concat(chunks);
    expect(createHash('sha256').update(saved).digest('hex')).toBe(capsuleDigest);
    const capsule = JSON.parse(saved.toString('utf8'));
    const opened = await runCli(ws, ['capsule', '--stream-id', featureId, '--capsule-version', '1', '--json']);
    const page = opened.json?.data as { items: { taskId: string; context: { boundKnowledge: {
      decisions: { text: string }[]; fileChecks: { decisionId: string; path: string }[]; delegatedChoices: unknown[] } } }[] };
    expect(opened.status, opened.stdout).toBe(0);
    const packet = page.items[0]!;
    expect(packet.taskId).toBe('alpha');
    const decision = packet.context.boundKnowledge.decisions.find(entry => entry.text.startsWith('D-answer:'));
    const answer = decision?.text.split('\n')[1];
    expect(answer).toBe('42');
    expect(packet.context.boundKnowledge.fileChecks).toEqual([{ decisionId: 'D-answer', path: 'tests/answer.test.cjs' }]);
    expect(JSON.stringify(packet.context.boundKnowledge.delegatedChoices)).toContain('D-module');
    const check = packet.context.boundKnowledge.fileChecks[0]!;
    const baseCommit = capsule.settlementContract.taskVerification[packet.taskId].baseCommit as string;
    expect(capsule.settlementContract.scope.checkout).toBe(ws.repo);
    const baseTree = path.join(ws.root, 'base');
    await runGit(ws.repo, ['worktree', 'add', '--detach', baseTree, baseCommit]);
    const testPath = path.join(baseTree, check.path);
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.writeFileSync(testPath, "require('node:assert/strict').equal(require('../src/answer.cjs'), 42);\n");
    const argv: string[] = [...capsule.settlementContract.verificationProfile.tests.probe.command.argv, check.path];
    const baseRun = await spawnAsync('node', argv.slice(1), { cwd: baseTree });
    expect(baseRun.status).toBe(1);
    expect(baseRun.stderr).toContain('MODULE_NOT_FOUND');
    const baseRuns = [{ decisionId: check.decisionId, baseCommit, testBlob: await runGit(baseTree, ['hash-object', check.path]),
      argv, exitCode: baseRun.status, output: baseRun.stderr.slice(0, 4096) }];
    const claim = { taskId: packet.taskId, fields: { worktreePath: path.join(ws.root, 'wt-alpha'), branch: 'task/alpha' },
      baseRuns, evidence: [], rationale: [{ delegatedDecision: 'implementation-approach', decision: 'D-module', statement: 'D-module: use CommonJS.' }] };
    const settled = await implementAndSettleFeature(ws, featureId, 1, capsule, `module.exports = ${Number(answer)};\n`, { claims: [claim] });
    expect(settled.result.json, settled.result.stdout).toMatchObject({ success: true, data: { acceptedTasks: ['alpha'], critic: { verdict: 'APPROVED' } } });
    const verified = await runCli(ws, ['design', '--history', featureId + '#D-answer', '--json']);
    expect(verified.json, verified.stdout).toMatchObject({ data: { versions: [{ results: [{ result: {
      kind: 'decision', level: 'verified', baseCommit, finalCommit: settled.tip, baseOutcome: 'failed', finalOutcome: 'passed',
    } }] }] } });
    const history = await runCli(ws, ['design', '--history', featureId + '#D-module', '--json']);
    expect(history.json, history.stdout).toMatchObject({ success: true, data: { versions: [{ results: [
      { result: { kind: 'decision', level: 'chosen', choices: [{ statement: 'D-module: use CommonJS.' }] } },
    ] }] } });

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
