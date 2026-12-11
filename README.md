<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/dark-lockup.svg">
  <img src="docs/public/brand/remit/light-lockup.svg" alt="Remit" width="300">
</picture>

# Verify design intent before and after agents build

[![Release](https://img.shields.io/github/v/release/lvlup-sw/remit)](https://github.com/lvlup-sw/remit/releases/latest)
[![Release workflow](https://github.com/lvlup-sw/remit/actions/workflows/release.yml/badge.svg)](https://github.com/lvlup-sw/remit/actions/workflows/release.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

<!-- homepage:intro -->

Coding agents pass CI while silently violating what you meant. Remit surfaces open behavioral choices before code is written, pins your answers into a versioned capsule, and verifies the delivered Git revision — including counterfactual probes that catch tests which cannot fail.

<!-- /homepage:intro -->

[Read the Remit docs](https://remit.lvlup.software/docs/)

## Why green CI still ships the wrong behavior

“Handle duplicate payment webhooks” leaves the key behavior undecided: on retry, return the original success response or a duplicate error? Left unanswered, an agent guesses, writes tests that confirm its guess, and ships a green build.

- **Before build:** Inspects source files, tests, and prior settled decisions to surface only choices that change observable behavior, framed as concrete Option A / Option B trade-offs.
- **After build:** Checks the landed Git revision by requiring each test to fail on base, pass on head, and fail again when the expected output is perturbed — flagging tests that pass either way as `cannot-fail`.

## How it works

Remit compiles approved requirements and decisions into a versioned **capsule** split into independent Merkle task slices. Prior decisions for in-scope files, 1-hop import neighbors, and semantic precedent carry forward automatically.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/design-units-workflow-dark.svg">
  <img src="docs/public/brand/remit/design-units-workflow.svg" alt="Analyze-design surfaces tiered fork and frame cards from sources and precedent. Decompose records the author's decisions and validates the typed plan with validate-plan. Prepare compiles override packets and Merkle task slices. Execute-capsule dispatches fresh builders and can escalate mid-build forks via propose-decision. Test-campaign preflights claims fail-closed with verify-claim. Settle runs counterfactual probes on task slices and records the outcome.">
</picture>

Fresh builders read only their pinned task slice. If a builder hits an unaddressed fork mid-build, it escalates just that slice via `propose-decision` while sibling digests and verdicts stay intact.

## Install

<!-- homepage:install -->

The installer verifies the signed release, installs the Remit CLI, and offers the workflow plugin for Codex, Claude Code, or both (including Local Code in Claude Desktop). Requires Node.js 20+.

**macOS and Linux**

```sh
curl -fsSL https://remit.lvlup.software/get-remit.sh | bash
```

**Windows PowerShell**

```powershell
irm https://remit.lvlup.software/get-remit.ps1 | iex
```

<!-- /homepage:install -->

Pass `--cli-only` / `-CliOnly` for the CLI alone, or `remit plugin install --targets codex|claude-code` to add a host later. Verify with `remit --version` and `remit doctor`; see [upgrade instructions](CHANGELOG.md#upgrade-to-v3) for existing stores.

## Agent-driven workflow

With the plugin installed, your agent runs the skills and CLI — you only make the design calls:

1. **Point your agent at a design** (`.md`, `.html`, or spec). `analyze-design` and `decompose` inspect nearby code and precedent, then ask only the open behavioral forks.
2. **Approve once.** Your agent validates the plan (`validate-plan`), compiles the capsule (`remit prepare`), and runs `execute-capsule` + `test-campaign` with fail-closed `verify-claim` preflight.
3. **Review the Git-pinned receipt.** `remit settle` records each slice verdict (`verified` or `settled-under`). Query decisions or schemas anytime from the CLI:

```sh
remit design --files src/payments/webhooks.ts --json
remit design --history '<featureId>#<decisionId>' --json
remit describe prepare --json
```

## Configure settlement

Settlement works with no `.remit.yml` keys. Remit detects these defaults, and you approve the resolved profile at prepare:

- **Setup.** Each lockfile at the root and two levels below gives its install command, for example `npm ci --prefix contracts`. Settle runs setup in each task worktree and in the integration checkout before the checks.
- **Timeouts.** Each integration leg has 30 minutes. Other checks have 10 minutes. The maximum is 60 minutes.
- **Split .NET suites.** With one `.sln` or `.slnx` at the root and no configured integration command, each test project of the solution is one leg.
- **Affected tests.** A task head runs only the legs whose project its changed files reach through `ProjectReference`. A change outside every project runs each leg. A test project with no `ProjectReference` runs on each task head, because it can read any file. Without a split, a task head runs the full suite, because remit cannot compute the reach of a change. A configured `integration.affected` command or `tests.probe` narrows it. The integration tip always runs the full suite.

Set keys only to replace a default:

```yaml
verification:
  setup: [npm ci, scripts/start-postgres.sh]
  staticAnalysis:
    lint:
      command: npm run lint
      timeout: 120000
  integration:
    command: npm test
    timeout: 1800000
    affected: node scripts/affected.js @baseCommit@ @headCommit@
  delegableAudits: [TEAM-1]
```

Timeouts use milliseconds. A setup command can write `KEY=VALUE` lines to the file that `REMIT_ENV` names. Each later leg of that settle run gets those variables. Setup runs again in each new settle process, so it must be safe to run more than once.

A failed leg runs once more. A leg that passes on the rerun is reported as `flaky` and does not block. Settle then compares the named failures with a cached run of the same leg at the pinned base. A failure that the base shares is `inherited` and does not block. Settle reads Vitest JSON reports, VSTest TRX reports and the .NET console summaries of VSTest and Microsoft.Testing.Platform. Unknown failures still block.

A signal, an out-of-memory kill or a crashed test host is an interruption, not a failure. Settle stops and asks for a retry. The retry continues from that leg, and each finished leg keeps its result. The third crash of the same leg is its result.

When the base branch moves, run `remit prepare` with the intent `{"mode":"rebase"}`. It records the new base with the approvals of the last capsule. It refuses when the design file, the profile or the policy changed, and then you prepare with new approvals.

For scope-only edits, keep the prior design digest. Review the path changes and pass `intent.approval.scopeDigest`.
For audit rules, submit `critic.invariantAudit.results` with exact diff lines including their prefixes.
When every applicable audit is delegable and satisfied, the policy approval covers the review.
Otherwise, a local operator supplies `critic.invariantAudit.approvalDigest` in a new batch.

## Benchmarks

Across 32 held-out builds, **every tree passed public CI (32/32)** — yet blanket approval violated **45.8% of design obligations (27/59)**. Explicit pre-build answers cut violations by **41%** (`16/59`), prior-aware asks reused settled decisions **6/6** times, and 13 of the 16 remaining faults were missed questions — the exact gap `analyze-design` now targets. [Read the experiment results (#2395)](https://github.com/lvlup-sw/remit/issues/2395).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/benchmarks-summary-dark.svg">
  <img src="docs/public/brand/remit/benchmarks-summary.svg" alt="Remit design-fidelity benchmarks from issue #2395: 32 of 32 held-out trees passed public CI while blanket approval violated 27 of 59 obligations (45.8%). Explicit pre-build answers reduced violations by 41% to 16 of 59 (27.1%). Prior-aware asks reused settled decisions in 6 of 6 runs (100%). On the Haiku baseline, recorded decisions and checks reduced violations from 44 of 177 (24.9%) to 1 of 177 (0.6%). Thirteen of 16 remaining capsule violations were missed pre-build questions.">
</picture>

## Build and contribute

Use Node.js 20+ and the [pinned Bun version](.bun-version):

```sh
npm ci && npm run build && npm run typecheck && npm run test:run
```

Native binaries write to `dist/bin/`. See [CONTRIBUTING.md](CONTRIBUTING.md) and [LICENSE](LICENSE).
