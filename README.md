<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/dark-lockup.svg">
  <img src="docs/public/brand/remit/light-lockup.svg" alt="Remit" width="300">
</picture>

# Verify design intent before and after agents build

<!-- homepage:intro -->

Coding agents routinely pass CI while violating what you meant. Remit surfaces the open behavioral choices in a design before anyone writes code, pins your answers as executable checks in a versioned capsule, and verifies the delivered Git revision against them — including counterfactual probes that catch tests which cannot fail.

<!-- /homepage:intro -->

[Read the Remit docs](https://remit.lvlup.software/docs/)

## Why green CI still ships the wrong behavior

A spec that says “handle duplicate payment webhooks” leaves the critical behavior undecided: after a payment succeeds, should a retry return the original success response or a duplicate error? Without an explicit answer, a coding agent picks one, writes tests that confirm its guess, and delivers a green build.

Remit closes both halves of that gap:

- **Before build:** It inspects the design, nearby source files, and prior settled decisions to surface only the choices that change observable behavior, framed as concrete trade-offs (Option A vs. Option B) with a default you can approve, override, or delegate.
- **After build:** It checks the landed Git revision against the approved expectations — requiring the check to fail on the base commit, pass on the landed commit, and fail again when Remit perturbs the expected output. A test that passes either way is flagged as `cannot-fail`, not `verified`.

## How Remit carries decisions into verified code

Remit turns an approved design into a versioned **capsule** split into independent task slices. Before asking a new question, the plugin checks settled decisions for the files in scope, their 1-hop import neighbors, and semantically related precedent so prior choices carry forward automatically.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/design-units-workflow-dark.svg">
  <img src="docs/public/brand/remit/design-units-workflow.svg" alt="Analyze-design surfaces tiered fork and frame cards from sources and precedent. Decompose records the author's decisions and validates the typed plan with validate-plan. Prepare compiles override packets and Merkle task slices. Execute-capsule dispatches fresh builders and can escalate mid-build forks via propose-decision. Test-campaign preflights claims fail-closed with verify-claim. Settle runs counterfactual probes on task slices and records the outcome.">
</picture>

- **Scoped handoffs:** Fresh agent sessions read only the pinned packet for their task slice, with approved decisions and constraints already bound.
- **Mid-build escalations without rework:** If a builder hits an unaddressed fork, it escalates that slice with `propose-decision`. Remit compiles an overlay for the affected task while sibling task digests and verdicts stay intact.
- **Queryable decision history:** Use `remit design` to look up settled decisions by file, inspect requirements for a task, or trace a decision’s history and superseding revisions as JSON.

## Install

<!-- homepage:install -->

The installer verifies the signed release, installs the Remit CLI, and offers the workflow plugin for the coding apps it detects. Choose Codex, Claude Code, or both. Local Code sessions in Claude Desktop use the Claude Code registration. The installer requires Node.js 20 or later.

**macOS and Linux**

```sh
curl -fsSL https://remit.lvlup.software/get-remit.sh | bash
```

**Windows PowerShell**

```powershell
irm https://remit.lvlup.software/get-remit.ps1 | iex
```

<!-- /homepage:install -->

For a CLI-only install, pass `--cli-only` to the shell script or `-CliOnly` to the PowerShell script. In unattended installs, the default registers the plugin for all detected hosts. To add a host later, run `remit plugin install --targets codex` or `remit plugin install --targets claude-code`.

Run `remit --version` and `remit doctor` to check the installation. For an existing workflow store, follow the [upgrade instructions](CHANGELOG.md#remit-candidate-upgrade).

To try **3.0.0-rc.3** on macOS or Linux with Codex, select the candidate explicitly:

```sh
curl -fsSL https://remit.lvlup.software/get-remit.sh | bash -s -- --version v3.0.0-rc.3 --targets codex
```

Upgrade the CLI and plugin together. If your prompts or scripts invoke a retired skill such as `plan`, `delegate`, or `review`, see the [RC3 migration notes](CHANGELOG.md#300-rc3).

## From design to verified code

Once the plugin is installed in Codex or Claude Code, your agent drives the skills and Remit CLI for you. Your role is making the design calls, not wiring up commands:

1. **Point your agent at a design.** Give it an `.md`, `.html`, or spec file and ask it to prepare the design with Remit. The plugin runs `analyze-design` and `decompose` — reading nearby source files, tests, and prior settled decisions first — and presents only the open behavioral forks as concrete trade-offs.
2. **Answer the forks and approve.** Approve defaults, override specific choices, or delegate low-risk decisions to the builder. Your agent validates the plan (`validate-plan`), pins it into a versioned capsule (`remit prepare`), and moves straight into `execute-capsule`.
3. **Let the agent build and settle.** `execute-capsule` dispatches scoped builders per Merkle task slice, runs `test-campaign` with fail-closed `verify-claim` preflight, and submits evidence to `remit settle`. If a builder hits an unexpected fork mid-build, it escalates just that slice via `propose-decision` without stalling sibling tasks.
4. **Inspect the receipt or query history anytime.** Each settled decision records its verdict (`verified` when the check fails on base, passes on head, and kills counterfactual perturbations; `settled-under` with `cannot-fail` when a check passes either way) tied to the landed Git revision.

To query settled decisions or CLI schemas directly from your terminal:

```sh
remit design --files src/payments/webhooks.ts --json
remit design --history '<featureId>#<decisionId>' --json
remit describe prepare --json
remit describe settle --json
```

## Benchmarks

Across 32 held-out agent builds, **every tree passed public CI (32/32)** — yet builders given blanket approval silently violated **45.8% of design obligations (27/59)**. Public CI even passed on runs with an omitted prerequisite and rejected check tables.

| Condition | Result | Takeaway |
| --- | --- | --- |
| **Public CI alone (blanket approval)** | **27 / 59** obligations violated (`45.8%`) | Green tests do not catch silent design assumptions. |
| **Explicit pre-build answers in a capsule** | **16 / 59** obligations violated (`27.1%`) | **41% fewer violations** (`-18.6` percentage points) from answering open choices up front. |
| **Prior settled decisions in scope** | **6 / 6** development runs (`100%`) | Every prior-aware ask cited and reused the settled decision instead of re-asking. |
| **Recorded decisions + checks (Haiku baseline)** | **1 / 177** vs. **44 / 177** violations | Carrying explicit decisions and checks forward eliminated **98%** of faults on a smaller model. |

Two findings from [the experiment (#2395)](https://github.com/lvlup-sw/remit/issues/2395) directly shaped Remit’s current pipeline:

- **13 of the 16 remaining capsule violations were missed questions**, not builder mistakes — which is why `analyze-design` now inspects source files, tests, mockups, and precedent before `decompose` asks a single question.
- **Equivalence between a capsule and plain text with identical answers was inconclusive** (`16/59` vs. `14/59`, `0.0` to `+7.3` points). The capsule’s advantage is operational: deterministic Merkle task slices, fail-closed `verify-claim` preflight, and counterfactual settlement receipts tied to the landed Git revision.

## Build and contribute

Use Node.js 20 or later and the [pinned Bun version](.bun-version). From a source checkout:

```sh
npm ci
npm run build
npm run typecheck
npm run test:run
```

The build writes native binaries to `dist/bin/`. See the [contribution guide](CONTRIBUTING.md) and [Apache 2.0 license](LICENSE).
