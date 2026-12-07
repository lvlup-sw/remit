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

## From your design to a capsule

Give your agent an existing design artifact, like an `.md` or `.html` file. Ask it to prepare the design with the plugin’s `decompose` skill.

1. **Review the typed plan.** The skill keeps the source intact and writes a plan in your checkout. It traces requirements to their source and links them to tasks and any approved checks. The agent asks you to resolve ambiguities that affect the work. Before the approval, it asks about at most 12 open points in one message.
2. **Approve and prepare.** Approve the exact plan file and authorize the workflow to start. The agent calls `remit prepare` with the approved file’s digest. If Remit asks for approval of the verification profile or invariant policy, review those terms before the agent retries. The prepared capsule gives the harness its task packets.

3. **Hand off the capsule.** Copy the feature ID and capsule version from the prepare receipt. Open a fresh session in the same repository and give the agent this request, filling in both values:

   > Use `execute-capsule` for feature `<featureId>`, capsule version `<version>`. Recover the pinned task packets, implement the approved decisions, and settle the work.

4. **Read the result.** For an approved decision check, the worker follows `test-campaign` and records the test result on the pinned base. Remit checks the base evidence and runs the same test on the landed commit. A base failure followed by a landed pass earns `verified`. Two passes earn `settled-under` with the note `cannot-fail`. Inspect the recorded decision and its evidence with:

   ```sh
   remit design --history '<featureId>#<decisionId>' --json
   ```

To look up the design decisions for a file before you change it, run this command.

```sh
remit design --files src/payments/webhooks.ts --json
```

For a CLI integration, inspect the request and response schemas for your installed version:

```sh
remit describe prepare --json
remit describe settle --json
```

Pass a request file with `--input`, for example:

```sh
remit prepare --input prepare-request.json --json
```

## Benchmarks

In the held-out handoffs, builders given explicit answers via a capsule violated 16 of 59 design obligations. Builders given blanket approval violated 27 of 59 with a capsule. All 32 trees across the four conditions passed public CI. The comparison between a capsule and plain text with the same answers was inconclusive. In development, all six asks with access to a prior decision reused it. [Read the experiment results](https://github.com/lvlup-sw/remit/issues/2395).

## Build and contribute

Use Node.js 20 or later and the [pinned Bun version](.bun-version). From a source checkout:

```sh
npm ci
npm run build
npm run typecheck
npm run test:run
```

The build writes native binaries to `dist/bin/`. See the [contribution guide](CONTRIBUTING.md) and [Apache 2.0 license](LICENSE).
