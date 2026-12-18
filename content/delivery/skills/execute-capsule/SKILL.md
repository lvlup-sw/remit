---
name: execute-capsule
description: Implement and settle a Remit workflow from an approved typed plan or a prepared capsule. Use when starting execution or resuming a prepared feature in a fresh session.
---

# Execute a capsule

For an existing workflow, [recover state](references/resume.md) and open the pin from the prepare receipt with `remit capsule --stream-id <featureId> --capsule-version <version> --json`. Follow each page through its continuation. If only the feature ID is available, look up the pin with `remit find -f <featureId> -q <taskId> --json` when a task ID is known, or inspect the workflow with `remit describe -f <featureId> --json`. Recover the full [pinned capsule](references/resume.md) for the integration checkout, branch, task base commits, stages, approval terms and probe command. Reuse decisions already present. For a newly approved plan, use the [prepare handoff](references/prepare.md) and the approval for those exact bytes. By default the coordinator approves revisions on the user's behalf within the authorized task. Follow `verification.approvalMode` in the checkout for preparation and `settlementContract.invariantPolicy.approvalMode` for the prepared capsule. In `human` mode, ask the user for decisions. Honor explicit user limits in both modes.

Use `remit skills get _shared references/verification.md` for the verification ladder (@skills/_shared/references/verification.md). Work through the task dependencies. Read the design units for each task before dispatch. Give each worker its packet, base commit, checkout and allowed files. An in-session builder can consume the same packet. Build the bound decisions as written, obeying inlined `[AUTHORITATIVE DECISION OVERRIDE — SUPERSEDES CONFLICTING PROSE]` blocks over any conflicting prose. For delegated choices, include the decision ID in the rationale entry's `decision` field. Use the [worker prompt](references/implementer-prompt.md) for an isolated worker. If the packet binds a decision or requirement check, include the worker procedure from [approved checks](@skills/test-campaign/references/approved-checks.md). Use [testing patterns](references/testing-patterns.md) to identify the approved test probe and its command. When touching shared helper or neighboring files, workers may query `remit design --current --path <file> --neighbors --json` for scoped precedent, and should run `remit verify-claim` locally before returning their committed head, declared results and evidence references to the coordinator. When each worker is an agent thread in its own container, follow [fleet](references/fleet.md).

Land completed heads on the integration ref in dependency order. If the capsule has a critic stage, review the landed tip with the [critic instructions](references/critic.md) and attach the claim for that exact tip. Collect document claims for any required document stages. Submit the [settlement batch](references/settlement.md) and report the receipt, including unresolved tasks and the recorded decision results. Read the accepted tasks, unresolved tasks and findings even when the call succeeds. Look up each decision’s stored level in its history. Name any decision without a result. If a dependent task is refused, inspect its prerequisite’s receipt or submit that claim on its own to identify the first blocker. Report partial acceptance before claiming completion. Follow [recovery](references/troubleshooting.md) for a refusal.

### Task extraction

The capsule pins the terms **and** the context of each task. Copy `graph.tasks[].taskContext` and the referenced result contract into each packet. Do not parse the current plan text again, and do not shorten the acceptance obligations. Use `taskContext.source` as provenance only.

Build the design part of each packet from the design units of the task. Read them one time for each task, before its dispatch:

```bash
remit design -f <featureId> -t <taskId> --json
```

The answer holds the task, the text of each requirement that the task implements and each decision that reaches the task. It holds no other task. Each unit has its reference and its digest. Put the unit texts and the decisions into the packet verbatim, with their references. The packet is the whole context of the worker, so the worker makes no call and reads no design file.

- **`omitted` names a unit.** The budget left it out. Read again with a larger `--budget`, up to 14000 tokens.
- **The answer holds `fileRead`.** The file read is cheaper than the units. Read the record at `fileRead.path`, check its SHA-256 digest against `fileRead.digest`, and copy the requirement sections of the task into the packet.
- **`empty` is true.** The store holds no units for this capsule, for example a capsule from before the unit store. Use the task context alone.

The task context carries the decisions of the design plan. `taskContext.boundKnowledge.decisions` holds the knowledge files of `adrRefs`, then each `approved` and `answered` decision that reaches the task, with its digest. `taskContext.boundKnowledge.rationale` also inlines `[AUTHORITATIVE DECISION OVERRIDE — SUPERSEDES CONFLICTING PROSE]` blocks with `(input -> expected | frame)` contrast tables for each authoritative ruling. `taskContext.boundKnowledge.delegatedChoices` holds each `delegated` point, after the delegated decisions of the authority. Do not copy decisions from the design file. The one exception is a decision that `decisions.unbound` of the receipt names for a task: the capsule holds no room for it, so copy its entry from the `decisions` list of the approved plan into the packet of that task. The worker states each delegated point that it chose in its own rationale entry, with the point ID in `decision`, `implementation-approach` in `delegatedDecision`, and a statement that starts with the point id, for example `D-3: a hash set holds the seen ids`.

Give each task a **worktree of its own**. Create it from the pinned base with `git worktree add -b <task-branch> <task-path> <baseCommit>` before the worker starts. Settle refuses a batch in which two claims, or a claim and an earlier completion, name the same worktree, and it refuses a claim in the integration checkout itself.

File paths in a packet are **relative to the worktree** (for example `src/foo.ts`). Never give an absolute path into the parent repository, and never give a `..` path that escapes the worktree root. Either one writes into the main worktree.


## Corrections

Report a correction before settlement as a deviation, or escalate a mid-build contrastive ambiguity on a single task slice with `remit propose-decision` without aborting unaffected sibling tasks. Mark the affected task `blocked`, give the reason, and omit result fields. Resolve the deviation or apply a Merkle slice overlay with `remit prepare --overlay-of <json>` before submitting a completed claim for that slice. Foundational tasks whose dependencies are satisfied can checkpoint incrementally with `remit settle --tasks <taskId,...>`. A change to a settled decision starts a new workflow whose plan names the earlier unit in its supersedes list. A later reader can recover the result with `remit design --history <featureId>#<decisionId> --json`.

## VCS Provider

Remit reads no PR, CI or review state. Its only Git write moves the Remit ref of a workflow, and no branch. Put the `Remit-Capsule` trailer of the capsule on each commit of the feature. `capsule`, `prepare` and `push` print `trailerFlag` as `--trailer "Remit-Capsule: <digest>"`. Use that flag on the commit. Remit does not write the trailer. To settle on another machine, run `remit push -f <featureId>` after prepare. On the other machine, run `remit pull -f <featureId> --trusted-keys <pem>` in a checkout at the pinned path, then settle and push again. Read the PR with your own tools (`gh` on GitHub). When the user requests a PR, the coordinator creates the PR through its harness, outside governance. When the user requests it, the coordinator enables auto-merge on the PR through its harness, outside governance. See [provider handoff](references/provider.md) for retry and provider checks.

For an existing workflow, follow the [stage and track instructions](references/tracks.md).
