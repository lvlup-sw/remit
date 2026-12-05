/** A deterministic fixture builder. It starts with the CLI, feature ID and version in a new process. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const run = promisify(execFile);
const [cli, feature, version] = process.argv.slice(2);
const read = async (...args) => JSON.parse((await run(cli, [
  'capsule', '--stream-id', feature, '--capsule-version', version, '--json', ...args,
])).stdout).data;
const git = async (cwd, ...args) => (await run('git', args, { cwd })).stdout.trim();

const chunks = [];
let offset = 0;
let digest;
do {
  const page = await read('--part', 'bytes', '--offset', String(offset));
  assert.equal(page.offset, offset);
  digest ??= page.capsuleDigest;
  assert.equal(page.capsuleDigest, digest);
  chunks.push(Buffer.from(page.base64, 'base64'));
  offset = page.nextOffset;
} while (offset !== undefined);
const bytes = Buffer.concat(chunks);
assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
const capsule = JSON.parse(bytes.toString('utf8'));
const { items: [packet] } = await read();
const { scope, taskVerification, verificationProfile } = capsule.settlementContract;
const { files: [sourcePath], boundKnowledge } = packet.context;
const [check] = boundKnowledge.fileChecks;
const decision = boundKnowledge.decisions.find(entry => entry.text.startsWith(check.decisionId + ':'));
const answer = Number(decision.text.split('\n')[1]);
assert.ok(Number.isSafeInteger(answer));
const baseCommit = taskVerification[packet.taskId].baseCommit;
const branch = 'task/' + packet.taskId;
const root = dirname(scope.checkout);
const baseTree = join(root, 'base');
const worktreePath = join(root, 'wt-' + packet.taskId);
await git(scope.checkout, 'worktree', 'add', '--detach', baseTree, baseCommit);
await git(scope.checkout, 'worktree', 'add', '-b', branch, worktreePath, baseCommit);
const test = `require('node:assert/strict').equal(require('../${sourcePath}'), ${answer});\n`;
for (const tree of [baseTree, worktreePath]) {
  const testPath = join(tree, check.path);
  await mkdir(dirname(testPath), { recursive: true });
  await writeFile(testPath, test);
}
const probe = verificationProfile.tests.probe;
const argv = [...probe.command.argv, ...(probe.files === 'after-separator' ? ['--'] : []), check.path];
let exitCode = 0;
let output;
try {
  output = (await run(argv[0], argv.slice(1), { cwd: baseTree })).stdout;
} catch (error) {
  if (!Number.isInteger(error.code)) throw error;
  exitCode = error.code;
  output = error.stderr;
}
const baseRuns = [{ decisionId: check.decisionId, baseCommit, testBlob: await git(baseTree, 'hash-object', check.path),
  argv, exitCode, output: output.slice(0, 4096) }];
await mkdir(dirname(join(worktreePath, sourcePath)), { recursive: true });
await writeFile(join(worktreePath, sourcePath), `module.exports = ${answer};\n`);
await git(worktreePath, 'add', '--', sourcePath, check.path);
await git(worktreePath, 'commit', '-qm', 'Implement the approved answer');
const delegated = boundKnowledge.delegatedChoices.find(choice => choice.id === 'D-module');
assert.ok(delegated);
const claim = { taskId: packet.taskId, fields: { worktreePath, branch }, baseRuns, evidence: [],
  rationale: [{ delegatedDecision: 'implementation-approach', decision: delegated.id, statement: delegated.id + ': use CommonJS.' }] };
const critic = capsule.graph.stages.find(stage => stage.kind === 'critic');
process.stdout.write(JSON.stringify({ claim, critic, baseCommit, answer, head: await git(worktreePath, 'rev-parse', 'HEAD') }));
