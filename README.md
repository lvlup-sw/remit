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

Set these optional keys in `.remit.yml` and approve the resolved profile at prepare.

```yaml
verification:
  setup: npm ci
  staticAnalysis:
    lint:
      command: npm run lint
      timeout: 120000
  integration:
    command: npm test
    timeout: 840000
    affected: node scripts/affected.js @baseCommit@ @headCommit@
  delegableAudits: [TEAM-1]
```

Timeouts use milliseconds. The default is 600000 and the maximum is 900000.
Setup runs before checks and must leave tracked files clean.
The affected command receives the task fork and head. It uses the suite report format.
Without it, a configured file probe runs the task's declared tests when possible.
Other tasks that require integration use the full command. The integration tip always uses the full command.

Settle compares named failures against a cached run in a copy of the pinned base.
It recognizes complete Vitest JSON reports and a single .NET test summary with named failures.
Unknown failures still block. After interruption, retry the same batch with the local state directory intact.
Settle reuses completed checkout legs. Checks that modify a disposable copy restart in a fresh copy.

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
