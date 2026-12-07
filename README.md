<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/dark-lockup.svg">
  <img src="docs/public/brand/remit/light-lockup.svg" alt="Remit" width="300">
</picture>

# Make design decisions explicit before agents build

<!-- homepage:intro -->

Remit verifies design intent. Its plugin asks about open choices that would change what gets built. Remit records the approved requirements, decisions, and checks in a standard, queryable format. A fresh agent can pick up the approved work. After delivery, you can see which decisions Remit checked and at which Git revision.

<!-- /homepage:intro -->

[Read the Remit docs](https://remit.lvlup.software/docs/)

## What is design intent verification?

Design intent verification makes the intended behavior explicit, then checks the delivered code against it.

“Handle duplicate payment webhooks” leaves a choice open. After a payment succeeds, does a retry get the original success response or a duplicate error? You choose the original success response and one charge. Remit carries that decision from approval to implementation and records the evidence from the delivered Git revision.

<picture>
  <source media="(max-width: 40rem)" srcset="docs/public/brand/remit/verification-verdict-compact.svg">
  <img src="docs/public/brand/remit/verification-verdict.svg" width="800" alt="The author chooses to return the original success response on retry and charge once. Remit records the decision and its expected result. The worker records a duplicate error on the base. On the landed commit, the same check passes and Remit records the decision as verified.">
</picture>

## How Remit carries decisions into the work

The plugin looks up settled decisions for the files in scope before it asks new questions. You can approve a proposed answer, supply your own, or leave the choice to the builder. Remit links the approved requirements and decisions to the tasks in a versioned **capsule**. A fresh agent can resume from that capsule and read the same approved terms.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/design-units-workflow-dark.svg">
  <img src="docs/public/brand/remit/design-units-workflow.svg" alt="Analyze-design surfaces tiered fork and frame cards from sources and precedent. Decompose records the author's decisions and validates the typed plan with validate-plan. Prepare compiles override packets and Merkle task slices. Execute-capsule dispatches fresh builders and can escalate mid-build forks via propose-decision. Test-campaign preflights claims fail-closed with verify-claim. Settle runs counterfactual probes on task slices and records the outcome.">
</picture>

Use `remit design` to look up decisions by file, inspect the requirements for a task, or read a decision’s history as JSON. If a later design replaces a settled decision, name the earlier record so future work can follow the replacement.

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
