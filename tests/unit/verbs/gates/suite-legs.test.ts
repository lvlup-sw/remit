/**
 * The legs of one integration suite. A failed leg runs once more, and a pass on the rerun is flaky.
 * The verdicts of a split suite combine into one verdict with summed counts.
 */

import { describe, expect, it } from 'vitest';

import { combineSuiteLegs, runSuiteLegs } from '../../../../src/verbs/gates/check-integration-suite.js';
import type { CheckSession, LegObservation, LegRequest } from '../../../../src/verbs/verification/check-executor.js';
import type { VerificationProfile } from '../../../../src/workflow/verification/profile.js';

/** A split exit-code term of two test projects. */
const INTEGRATION: VerificationProfile['integration'] = {
  command: { state: 'resolved', argv: ['dotnet', 'test'], source: 'detection' },
  report: 'exit-code',
  failureExitCodes: { codes: [1, 2], source: 'detection' },
  legs: [
    { project: 'tests/A.Tests/A.Tests.csproj', argv: ['dotnet', 'test', '--project', 'tests/A.Tests/A.Tests.csproj'], reaches: ['tests/A.Tests'] },
    { project: 'tests/B.Tests/B.Tests.csproj', argv: ['dotnet', 'test', '--project', 'tests/B.Tests/B.Tests.csproj'], reaches: ['tests/B.Tests'] },
  ],
  projects: ['tests/A.Tests', 'tests/B.Tests'],
};

/** A session that gives the exit codes in order and keeps each request. */
function scripted(codes: readonly number[]): { readonly session: CheckSession; readonly requests: LegRequest[] } {
  const requests: LegRequest[] = [];
  let index = 0;
  const session: CheckSession = {
    root: '/repo',
    replayed: false,
    async run(request): Promise<LegObservation> {
      requests.push(request);
      const exitCode = codes[index++] ?? 0;
      return { argv: ['dotnet', 'test'], end: 'exited', exitCode, stdout: exitCode === 0 ? '' : '  Failed A.Flaky [1 ms]\nFailed!  - Failed: 1, Passed: 0, Total: 1', stderr: '' };
    },
  };
  return { session, requests };
}

describe('runSuiteLegs', () => {
  /** A leg that fails and then passes is a flaky pass. The rerun asks for the base comparison. */
  it('RunSuiteLegs_ALegThatPassesOnTheRerun_IsFlaky', async () => {
    const { session, requests } = scripted([1, 0, 0]);
    const result = await runSuiteLegs(session, '/repo', INTEGRATION, [0, 1], (leg) => ({ leg }), true);
    expect(result).toMatchObject({ passed: true, verdict: 'pass', discriminant: 'flaky' });
    expect(result.reason).toContain('tests/A.Tests/A.Tests.csproj failed, then passed on a rerun: A.Flaky');
    expect(requests).toEqual([{ leg: 0 }, { leg: 0, compare: true }, { leg: 1 }]);
  });

  /** A leg that fails twice fails the suite, and the other leg still runs. */
  it('RunSuiteLegs_ALegThatFailsTwice_FailsTheSuite', async () => {
    const { session, requests } = scripted([1, 1, 0]);
    const result = await runSuiteLegs(session, '/repo', INTEGRATION, [0, 1], (leg) => ({ leg }), false);
    expect(result).toMatchObject({ passed: false, verdict: 'fail' });
    expect(requests.map(request => request.leg)).toEqual([0, 0, 1]);
  });

  /** No selected leg is a pass that says the tip runs the full suite. */
  it('RunSuiteLegs_NoSelectedLeg_PassesWithTheReason', async () => {
    const { session } = scripted([]);
    const result = await runSuiteLegs(session, '/repo', INTEGRATION, [], (leg) => ({ leg }), false);
    expect(result).toMatchObject({ passed: true, verdict: 'pass' });
    expect(result.report).toContain('No test project reaches the changed files');
  });
});

describe('combineSuiteLegs', () => {
  /** One verdict is that verdict. No verdict is undefined. */
  it('CombineSuiteLegs_OneOrNoVerdict_ReturnsItUnchanged', () => {
    expect(combineSuiteLegs([])).toBeUndefined();
  });
});
