/**
 * The split of a .NET suite into one leg for each test project, and the selection of the legs that a task head runs.
 * Each case builds a small solution in a temporary directory and reads it with no process.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { dotnetSuiteSplit } from '../../../src/config/dotnet-suite.js';
import { affectedLegs, resolveVerificationProfile } from '../../../src/config/verification-profile.js';
import { rmrf } from '../../../tools/test-helpers/temp-dir.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmrf(root);
});

/** A new root with the given files. */
function rootWith(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'remit-dotnet-suite-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

/** A project file with the given project references. */
function project(...references: string[]): string {
  return `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${references.map(ref => `<ProjectReference Include="${ref}" />`).join('')}</ItemGroup></Project>`;
}

/** A solution of two libraries and two test projects. The core tests reach only the core library. */
const SOLUTION: Readonly<Record<string, string>> = {
  'app.slnx': '<Solution><Project Path="src/Core/Core.csproj" /><Project Path="src/Web/Web.csproj" />' +
    '<Project Path="tests/Core.Tests/Core.Tests.csproj" /><Project Path="tests/Web.Tests/Web.Tests.csproj" /></Solution>',
  'src/Core/Core.csproj': project(),
  'src/Web/Web.csproj': project('..\\Core\\Core.csproj'),
  'tests/Core.Tests/Core.Tests.csproj': project('..\\..\\src\\Core\\Core.csproj'),
  'tests/Web.Tests/Web.Tests.csproj': project('..\\..\\src\\Web\\Web.csproj'),
};

describe('dotnetSuiteSplit', () => {
  /** Each test project of the solution is one leg, and its reach holds each project that it references through other projects. */
  it('DotnetSuiteSplit_ASolution_GivesOneLegForEachTestProject', () => {
    const split = dotnetSuiteSplit(rootWith(SOLUTION));
    expect(split?.legs.map(leg => leg.project)).toEqual(['tests/Core.Tests/Core.Tests.csproj', 'tests/Web.Tests/Web.Tests.csproj']);
    expect(split?.legs[1]?.reaches).toEqual(['src/Core', 'src/Web', 'tests/Web.Tests']);
    expect(split?.legs[0]?.argv).toEqual(['dotnet', 'test', 'tests/Core.Tests/Core.Tests.csproj', '--logger', 'trx', '--results-directory', '@reportDir@']);
    expect(split?.projects).toEqual(['src/Core', 'src/Web', 'tests/Core.Tests', 'tests/Web.Tests']);
  });

  /** A global.json that selects Microsoft.Testing.Platform gives the project after --project. */
  it('DotnetSuiteSplit_TheTestingPlatform_NamesTheProjectAfterTheProjectFlag', () => {
    const split = dotnetSuiteSplit(rootWith({ ...SOLUTION, 'global.json': '{"test":{"runner":"Microsoft.Testing.Platform"}}' }));
    expect(split?.legs[0]?.argv).toEqual(['dotnet', 'test', '--project', 'tests/Core.Tests/Core.Tests.csproj']);
  });

  /** A .sln file lists its projects on Project lines. */
  it('DotnetSuiteSplit_ASlnFile_ReadsItsProjectLines', () => {
    const split = dotnetSuiteSplit(rootWith({
      'app.sln': 'Project("{FAE04EC0}") = "Core.Tests", "tests\\Core.Tests\\Core.Tests.csproj", "{1}"\nEndProject\n',
      'tests/Core.Tests/Core.Tests.csproj': project(),
    }));
    expect(split?.legs.map(leg => leg.project)).toEqual(['tests/Core.Tests/Core.Tests.csproj']);
  });

  /** Two solutions at the root give no split, because neither one is the suite. */
  it('DotnetSuiteSplit_TwoSolutions_GivesNoSplit', () => {
    expect(dotnetSuiteSplit(rootWith({ ...SOLUTION, 'other.sln': '' }))).toBeUndefined();
  });
});

describe('affectedLegs', () => {
  /** A change in the core library reaches both test projects. A change in the web library reaches only the web tests. */
  it('AffectedLegs_AChangedProject_SelectsTheLegsThatReachIt', () => {
    const split = dotnetSuiteSplit(rootWith(SOLUTION));
    if (split === undefined) throw new Error('no split');
    expect(affectedLegs(split.legs, split.projects, ['src/Core/A.cs']).map(leg => leg.project)).toHaveLength(2);
    expect(affectedLegs(split.legs, split.projects, ['src/Web/B.cs']).map(leg => leg.project)).toEqual(['tests/Web.Tests/Web.Tests.csproj']);
  });

  /** A test project with no project reference can read any file, so each change selects it. */
  it('AffectedLegs_ATestProjectWithNoReference_IsAlwaysSelected', () => {
    const split = dotnetSuiteSplit(rootWith({ ...SOLUTION,
      'app.slnx': (SOLUTION['app.slnx'] ?? '').replace('</Solution>', '<Project Path="tests/Arch.Tests/Arch.Tests.csproj" /></Solution>'),
      'tests/Arch.Tests/Arch.Tests.csproj': project() }));
    if (split === undefined) throw new Error('no split');
    expect(affectedLegs(split.legs, split.projects, ['src/Web/B.cs']).map(leg => leg.project))
      .toEqual(['tests/Arch.Tests/Arch.Tests.csproj', 'tests/Web.Tests/Web.Tests.csproj']);
  });

  /** A file outside every project, such as a shared props file, selects each leg. */
  it('AffectedLegs_AFileOutsideEachProject_SelectsEachLeg', () => {
    const split = dotnetSuiteSplit(rootWith(SOLUTION));
    if (split === undefined) throw new Error('no split');
    expect(affectedLegs(split.legs, split.projects, ['Directory.Build.props'])).toHaveLength(2);
  });
});

describe('resolveVerificationProfile', () => {
  /** With no integration key, a .NET root gets the split term, and each lockfile below the root gives an install command. */
  it('ResolveVerificationProfile_ADotnetRootWithALockfile_DetectsTheSplitAndTheSetup', () => {
    const root = rootWith({ ...SOLUTION, 'contracts/package-lock.json': '{}', 'tests/fixture/package-lock.json': '{}' });
    const profile = resolveVerificationProfile(root);
    expect(profile.integration.legs).toHaveLength(2);
    expect(profile.setup).toEqual([{ state: 'resolved', argv: ['npm', 'ci', '--prefix', 'contracts'], source: 'detection' }]);
  });
});
