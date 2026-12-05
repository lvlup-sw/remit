/** Exercises the approved plan handoff through fresh CLI processes and the durable decision history. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { implementAndSettleFeature, prepareApprovedFeature, runCli, runGit, withOutcomeWorkspace } from './_helpers/cli-workflow.js';

/** The builder reopens custody by pin and the later reader gets the choice from the settlement. */
it('FreshBuilder_ReopensApprovedDecisionsAndRecordsTheDelegatedChoice', async () => {
  await withOutcomeWorkspace(async (ws) => {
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
    const claim = { taskId: packet.taskId, fields: { worktreePath: path.join(ws.root, 'wt-alpha'), branch: 'task/alpha' },
      evidence: [], rationale: [{ delegatedDecision: 'implementation-approach', decision: 'D-module', statement: 'D-module: use CommonJS.' }] };
    const settled = await implementAndSettleFeature(ws, featureId, 1, {}, `module.exports = ${Number(answer)};\n`, { claims: [claim] });
    expect(settled.result.json, settled.result.stdout).toMatchObject({ success: true, data: { acceptedTasks: ['alpha'], critic: { verdict: 'APPROVED' } } });
    const history = await runCli(ws, ['design', '--history', featureId + '#D-module', '--json']);
    expect(history.json, history.stdout).toMatchObject({ success: true, data: { versions: [{ results: [
      { result: { kind: 'decision', level: 'chosen', choices: [{ statement: 'D-module: use CommonJS.' }] } },
    ] }] } });
  });
});
