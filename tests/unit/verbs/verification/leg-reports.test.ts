/**
 * The readers of one leg run. They read the environment file of a setup leg and the TRX reports of a .NET leg.
 * They also find the crash of a test host and the named failures of the .NET console reports.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  hostCrashOf, namedFailuresOf, parseExportedEnv, trxFailures, type LegObservation,
} from '../../../../src/verbs/verification/check-executor.js';
import { rmrf } from '../../../../tools/test-helpers/temp-dir.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmrf(root);
});

/** A leg that exited with the given code and output. */
function exited(exitCode: number, stdout: string, stderr = ''): LegObservation {
  return { argv: ['dotnet', 'test'], end: 'exited', exitCode, stdout, stderr };
}

/** A TRX report with the given results and failed count. */
function trx(failed: number, results: readonly { name: string; outcome: string }[]): string {
  return `<?xml version="1.0"?><TestRun><Results>${results.map(result =>
    `<UnitTestResult testId="1" testName="${result.name}" outcome="${result.outcome}" />`).join('')}</Results>` +
    `<ResultSummary outcome="Failed"><Counters total="${results.length}" failed="${failed}" passed="0" /></ResultSummary></TestRun>`;
}

describe('parseExportedEnv', () => {
  /** Blank lines and comments are skipped, and each other line gives one pair. */
  it('ParseExportedEnv_PlainLines_GivesThePairs', () => {
    expect(parseExportedEnv('# servers\nPG_CONN=Host=127.0.0.1;Port=5433\n\nOTHER=\n')).toEqual({ pairs: { PG_CONN: 'Host=127.0.0.1;Port=5433', OTHER: '' } });
  });

  /** A line with no plain key, and a line that sets PATH, refuse with the line number. */
  it('ParseExportedEnv_ABadLineOrAReservedKey_NamesTheLine', () => {
    expect(parseExportedEnv('A=1\nnot a pair')).toEqual({ problem: 'REMIT_ENV line 2 is not KEY=VALUE with a plain key.' });
    expect(parseExportedEnv('PATH=/tmp')).toEqual({ problem: 'REMIT_ENV line 1 sets the reserved key PATH.' });
  });
});

describe('trxFailures', () => {
  /** The failed results of each report give the names, when each report count matches. */
  it('TrxFailures_CompleteReports_GiveTheFailedNames', () => {
    const directory = mkdtempSync(join(tmpdir(), 'remit-trx-'));
    roots.push(directory);
    mkdirSync(join(directory, 'nested'));
    writeFileSync(join(directory, 'a.trx'), trx(1, [{ name: 'A.Fails', outcome: 'Failed' }, { name: 'A.Passes', outcome: 'Passed' }]));
    writeFileSync(join(directory, 'nested', 'b.trx'), trx(1, [{ name: 'B.Fails &amp; logs', outcome: 'Failed' }]));
    expect(trxFailures(directory)).toEqual(['A.Fails', 'B.Fails & logs']);
  });

  /** A report whose failed results differ from its count gives no names. */
  it('TrxFailures_ACountThatDiffers_GivesNoNames', () => {
    const directory = mkdtempSync(join(tmpdir(), 'remit-trx-'));
    roots.push(directory);
    writeFileSync(join(directory, 'a.trx'), trx(2, [{ name: 'A.Fails', outcome: 'Failed' }]));
    expect(trxFailures(directory)).toBeUndefined();
  });
});

describe('hostCrashOf', () => {
  /** A signal, the exit code of a kill and the crash text of a test host are interruptions. A test failure is not. */
  it('HostCrashOf_ASignalAKillOrACrashedHost_IsAnInterruption', () => {
    expect(hostCrashOf({ argv: ['dotnet'], end: 'signal', exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '' })).toContain('SIGKILL');
    expect(hostCrashOf(exited(137, ''))).toContain('exit 137');
    expect(hostCrashOf(exited(1, 'Test host process crashed : Fatal error'))).toContain('Test host process crashed');
    expect(hostCrashOf(exited(1, '  Failed A.B [1 ms]'))).toBeUndefined();
    expect(hostCrashOf({ argv: ['dotnet'], end: 'timeout', exitCode: null, stdout: '', stderr: '' })).toBeUndefined();
  });
});

describe('namedFailuresOf', () => {
  /** Each VSTest assembly prints its own summary. The names must equal the summed count, and stderr does not matter. */
  it('NamedFailuresOf_TwoVsTestSummaries_SumTheCounts', () => {
    const stdout = '  Failed A.One [1 ms]\nFailed!  - Failed:     1, Passed:     3, Skipped:     0, Total:     4, Duration: 1 s - A.dll (net10.0)\n' +
      '  Failed B.Two [2 ms]\nFailed!  - Failed:     1, Passed:     1, Skipped:     0, Total:     2, Duration: 1 s - B.dll (net10.0)\n';
    expect(namedFailuresOf(exited(1, stdout, 'warning NU1903: a package has a known vulnerability'), '/repo')).toEqual(['A.One', 'B.Two']);
  });

  /** Microsoft.Testing.Platform prints lowercase failed lines and a failed count, with terminal colors. */
  it('NamedFailuresOf_TheTestingPlatform_ReadsItsFailedLines', () => {
    const stdout = '\u001b[31mfailed\u001b[m Bifrost.Tests.Churn (12ms)\nTest run summary: Failed!\n  total: 4\n  failed: 1\n  succeeded: 3\n';
    expect(namedFailuresOf(exited(2, stdout), '/repo')).toEqual(['Bifrost.Tests.Churn']);
  });

  /** Microsoft.Testing.Platform prints only the method name. Two failures with one name identify no test, so the run names nothing. */
  it('NamedFailuresOf_TwoFailuresWithOneName_NamesNothing', () => {
    expect(namedFailuresOf(exited(2, 'failed Churn (1ms)\nfailed Churn (2ms)\n  failed: 2\n'), '/repo')).toBeUndefined();
  });

  /** A TRX report wins over the console. A crashed run names nothing. */
  it('NamedFailuresOf_ANamedReportOrACrash_ReadsTheReportOrNothing', () => {
    expect(namedFailuresOf({ ...exited(1, ''), named: ['X.Y'] }, '/repo')).toEqual(['X.Y']);
    expect(namedFailuresOf(exited(1, '  Failed A [1 ms]\nFailed!  - Failed: 1, Passed: 0, Total: 1\nTest host process crashed'), '/repo')).toBeUndefined();
  });
});
