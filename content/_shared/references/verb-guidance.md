# Remit verb guidance

Remit is a local CLI. A normal workflow makes two Remit calls:

1. **`remit prepare`** compiles one immutable capsule for the workflow, from the approved typed plan.
2. **`remit settle`** judges one batch of evidence against that capsule. It verifies each claimed task, judges the critic claim at the integration tip and moves the phase in its commit.

Between the two calls, the work uses the tools of the harness: subagents, git, the project test command and the provider CLI (`gh`, `glab`, `az repos`). A correction is another `remit settle` on the same capsule.

## The commands

| Command | Use it to |
|---------|-----------|
| `remit prepare --input <file>` | Start or continue a workflow with a typed plan and verification profile that the operator approved |
| `remit settle --input <file>` | Submit a batch of task claims, a critic claim or the decisions of a held batch |
| `remit capsule --stream-id <id> --capsule-version <n>` | Read a page of a capsule whose prepare receipt was capped |
| `remit describe -f <featureId>` | Read one workflow: its phase, tasks, artifacts and recent events |
| `remit export -f <featureId>` | Write a diagnostic bundle of one workflow |
| `remit receipt -f <featureId> --file <path>` | Write the signed receipt of the latest settlement |
| `remit verify-receipt <file> [--trusted-key <pem>]` | Check a receipt file with no store access |
| `remit push -f <featureId>` | Write the receipt and bundles of one workflow to its Remit ref and push the ref |
| `remit pull -f <featureId> --trusted-keys <pem>` | Fetch the Remit ref of one workflow, check it, and load it into the local store |
| `remit fleet` | List every workflow, the one that needs a person first. Add `--inbox`, `--conflicts`, `--since <cursor>` or `--receipts <dir>` |
| `remit store pack <dir>` / `remit store unpack <dir>` | Hand the state directory to the next session through a shared folder |
| `remit doctor` | Check the install, the config and the runtime |
| `remit onboard` | Install the skills, rules and hooks for this runtime |
| `remit feedback` | Send feedback to the local event store |

`--input <path>` reads the request as one JSON object from a file, and `--input -` reads it from stdin. An explicit flag wins over the same key of the file. Use a file for every settle batch: a batch with many claims is larger than the argument limit of some shells.

Add `--json` to get the full result envelope. The exit code is `0` for success, `1` for invalid input, `2` for a refusal and `3` for an uncaught failure. A refusal names its code and its recovery in `error.message`.

## Rules

1. **Workflow state.** Only `prepare` and `settle` write it. Never edit a state file by hand, and never write a workflow fact with another tool.
2. **The phase.** Settlement moves the phase in its commit. There is no phase verb.
3. **PRs, CI and reviews.** Remit reads no PR, CI or review state. Its only Git write is `push`, which moves the Remit ref of the workflow and no branch. Each commit of the feature carries the `Remit-Capsule: <digest>` trailer. `capsule`, `prepare` and `push` print it as `trailerFlag`, the flag `--trailer "Remit-Capsule: <digest>"`. Write the trailer and every other Git change with your own tools. To settle on another machine, run `push` after `prepare`. On the other machine, run `pull` with the public key of the author in a checkout at the pinned path, then `settle` and `push` again.
4. **Workers.** A worker prompt holds no Remit call. Only the coordinator calls `remit prepare` and `remit settle`. For agent threads in separate containers, follow the fleet page of `execute-capsule`.
5. **Retries.** A retry of the same settle request with the same `batchId` returns the recorded verdict and appends nothing. A correction takes a new `batchId`.

> Additional tool guidance (Serena, GitHub MCP, Context7) comes from optional companions. Install: `npx create-remit`

## Read the help before you guess

`remit prepare --help` and `remit settle --help` list every flag with its description, `--input` too. Read them before you guess a request shape. One read costs fewer tokens than a failed call and a retry.
