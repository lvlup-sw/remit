<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/public/brand/remit/dark-lockup.svg">
  <img src="docs/public/brand/remit/light-lockup.svg" alt="Remit" width="300">
</picture>

# Verify an agent's work against the design you planned

<!-- homepage:intro -->

Remit verifies **semantic design intent** by checking whether an implementation delivers the behavior you planned. Its receipt ties each finding to a requirement and the evidence from the Git revision under review.

<!-- /homepage:intro -->

[Read the Remit docs](https://remit.lvlup.software/docs/)

## What is design verification?

We define design verification as determining whether a specific implementation satisfies the observable requirements of an approved design. The design specifies what must be true under given conditions. Each verdict applies to the revision and conditions covered by the evidence.

<picture>
  <source media="(max-width: 40rem)" srcset="docs/public/brand/remit/verification-verdict-compact.svg">
  <img src="docs/public/brand/remit/verification-verdict.svg" width="800" alt="Settlement finds that replaying a webhook charges twice. After the deduplication fix, the replay test passes on the landed revision.">
</picture>

## How does Remit check the work?

Remit stores the tasks and approved checks in a local artifact called a **capsule**. The agent uses it to guide the work, and Remit uses it to verify the result.

<!-- homepage:workflow -->

| Step | What happens |
| --- | --- |
| **Prepare** | Pin requirements and checks in a capsule. |
| **Execute** | Your agent implements the tasks and returns evidence. |
| **Settle** | Check the revision against the capsule and record a receipt. |

<!-- /homepage:workflow -->

![Decompose records the author’s decisions. Execute-capsule passes pinned tasks to a fresh builder. Test-campaign supplies base evidence for approved checks, and settle records the landed outcome.](docs/public/brand/remit/design-units-workflow.svg)

If the design changes during implementation, review and approve the revised requirements. Remit prepares a new capsule when the revision affects the work being settled.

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

1. **Review the typed plan.** The skill keeps the source intact and writes a plan in your checkout. It traces each requirement to its source, a task, and an observable check. The agent asks you to resolve ambiguities that affect the work. Before the approval, it asks about at most 12 open points in one message.
2. **Approve and prepare.** Approve the exact plan file and authorize the workflow to start. The agent calls `remit prepare` with the approved file’s digest. If Remit asks for approval of the verification profile or invariant policy, review those terms before the agent retries. The prepared capsule gives the harness its task packets.

3. **Hand off the capsule.** Copy the feature ID and capsule version from the prepare receipt. Open a fresh session in the same repository and give the agent this request, filling in both values:

   > Use `execute-capsule` for feature `<featureId>`, capsule version `<version>`. Recover the pinned task packets, implement the approved decisions, and settle the work.

4. **Read the result.** For an approved decision check, the worker follows `test-campaign` and records the test result on the pinned base. Settlement runs the check again on the landed commit. A base failure followed by a landed pass earns `verified`. Two passes earn `settled-under` with the note `cannot-fail`. Inspect the recorded decision and its evidence with:

   ```sh
   remit design --history '<featureId>#<decisionId>' --json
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

## Build and contribute

Use Node.js 20 or later and the [pinned Bun version](.bun-version). From a source checkout:

```sh
npm ci
npm run build
npm run typecheck
npm run test:run
```

The build writes native binaries to `dist/bin/`. See the [contribution guide](CONTRIBUTING.md) and [Apache 2.0 license](LICENSE).
