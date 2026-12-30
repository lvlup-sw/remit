# Collect and settle the capsule

### Land each head on the integration ref

Before the settle, land the head of each task on `settlementContract.integration.ref`, one task at a time, in dependency order. The landing is a harness step with git, and it makes no Remit call:

```bash
git -C <integration checkout> merge --no-edit <task branch>
```

Use a fast-forward or a merge commit. Never squash or rebase a head, because the landed commit then holds no claimed head. Before a landing is tried again, `git merge-base --is-ancestor <task head> <integration ref>` exits 0 to skip the task or 1 to land it, and any other exit stops the landing.

Settlement checks that every accepted head is an ancestor of the integration tip. A head that did not land keeps the synthesis boundary open. Record the integration tip after the last landing: `git -C <integration checkout> rev-parse HEAD`. The reviewer reviews that tip.

---

## Step 4: Review

If the capsule includes a critic stage, give an independent reviewer the landed integration tip and the [critic instructions](critic.md). Include the resulting critic claim in the settlement batch. Set its `stageId` from the prepared critic stage and its `reviewedTip` to the commit the reviewer examined.

Read the rules in `settlementContract.invariantPolicy`. The independent critic judges each applicable audit at the reviewed tip. Submit `critic.invariantAudit.results` with the rule ID, `satisfied`, `violated` or `insufficient`, and an exact diff line with its prefix. In `agent` mode, submit the critic's judgments directly. A violation still fails the rule. Missing evidence still blocks settlement.

An explicit `verification.delegableAudits` list limits delegation to those IDs. Human mode requires operator review for every audit. Older capsules keep their pinned delegation rules. For a required operator decision, show the rubric, cited line and judgment. After approval, copy the returned digest to `critic.invariantAudit.approvalDigest`. For `AUDIT_EVIDENCE_REQUIRED`, correct the ID and exact diff line, including the leading space, plus or minus. For `AUDIT_APPROVAL_REQUIRED`, review the returned results and digest. Both stop before checks. Resubmit all claims with the same batch ID. Once settlement records an outcome, use a new batch ID for any correction.

For shared services, set `verification.setupScope` to `integration` with an explicit `verification.setup` before preparing. Setup runs once in the integration checkout and shares exported variables with task checks. Keep the default `worktree` scope for installs that write local files. An optional `verification.teardown` command unwinds started checkouts after an integration refusal. Make cleanup safe after partial setup.

The receipt command accepts `--batch-id` to select an earlier settlement. If several capsules use the same batch ID, add `--capsule-version`.


---

## Step 5: Settle

### Build the batch

From each completion report, build one **claim**. The fields are the fields of the result contract, and nothing else. An undeclared field is a finding:

```json
{
  "taskId": "task-001",
  "fields": {
    "worktreePath": "/project/.worktrees/task-001-email",
    "branch": "task/task-001",
    "files": ["src/email.ts"],
    "implements": ["..."],
    "tests": ["tests/email.test.ts"]
  },
  "evidence": []
}
```

**A task that is not completed gets a status, not a result.** A claim has an optional `status`. The default is `completed`. When the task has no result to verify, send one of the other three values:

| `status` | Send it when |
|----------|--------------|
| `failed` | The worker attempted the task and has no result to verify |
| `blocked` | The task cannot proceed until something outside the task changes |
| `skipped` | The task was not attempted in this run |

A claim with one of these three values needs a `reason` of at most 280 characters. It carries no `fields`, no `evidence` and no `rationale`. A completed claim carries no `reason`. Settlement refuses a claim that breaks one of these rules (`INVALID_INPUT`), and it judges nothing. Settlement runs no gate for such a claim, and the task stays unresolved.

**A choice inside the delegated freedom goes on the claim as a rationale.** A completed claim can record at most 32 choices, each `{ "delegatedDecision": "<id>", "statement": "<the choice>" }`, with a `statement` of at most 280 characters. For a delegated plan point, include its ID in `decision` and use `implementation-approach` in `delegatedDecision`. Write one entry per point. A rationale changes no gate. An id that the capsule does not list gives the finding `rationale-not-delegated`, and the batch is rejected. A choice outside the delegated decisions is a deviation.

**A deviation says what changes, and for which tasks.** A deviation is `{ deviationKind, statement, affectedTasks?, proposedChange?, accepted? }`. The worker supplies `proposedChange`. The coordinator fills `affectedTasks`, because only it holds the plan. A batch carries at most sixteen deviations, and one deviation names at most thirty-two tasks. Settlement rejects a deviation that names a finished task (`deviation-names-finished-task`), a task that this batch claims as completed (`deviation-names-claimed-task`) or an unknown task (`deviation-unknown-task`). A worker whose own task rests on a wrong assumption reports the task as `blocked`, and the deviation names that task.

**In agent mode, decide the deviation in the same call.** Review each deviation on the user's behalf before you settle. To accept it, add `"accepted": { "actor": "agent:<coordinator>", "rationale": "<why>" }` to the deviation. Settlement then verifies the batch at once, and no decision round follows. Accept each deviation of the batch, or none. If you do not accept a deviation, correct the work and do not submit it. In human mode, omit `accepted`, because only the person decides (`HUMAN_DECISION_REQUIRED`).

### Submit the batch

Write the request to a file and settle it. The batch holds the task claims and the critic claim:

```json
{
  "featureId": "add-email-validation",
  "capsuleVersion": 1,
  "batchId": "add-email-validation:wave-1",
  "claims": [ { "taskId": "task-001", "fields": { "worktreePath": "...", "branch": "task/task-001" }, "evidence": [] } ],
  "critic": { "stageId": "review", "reviewedTip": "<integration tip sha>", "high": 0, "medium": 1, "low": 2 }
}
```

```bash
remit settle --input settle-request.json --json
```

**Incremental slice checkpointing:** when foundational tasks finish while downstream tasks are still running, pass `--tasks <taskId,...>` (or `"taskSlice": ["..."]` in the JSON request) to settle only that slice without marking unstarted downstream tasks as `missing-claim`. All upstream dependencies of the slice must already be satisfied (`SLICE_DEPENDENCIES_UNSATISFIED` otherwise).

For the overhaul track of refactor, the batch also holds the `documents` claim of the `overhaul-update-docs` stage. Without it, the walk stays at `overhaul-update-docs`. If no document needs an update, commit a short documentation review record on the integration branch before critic review. Include that new file in the claim at the documentation commit.

The `batchId` is the settlement key. A retry with the same `batchId` and the identical request returns the recorded verdict. A correction takes a new `batchId`. A submitted batch carries at least one claim or a critic claim. Settlement orders the claimed tasks by the pinned DAG, so you can submit any eligible subset of the graph.

**An interrupt does not stop the call.** The first call can still run to its end. Keep the claimed head available until the receipt arrives. To recover, send the same file again with the same `batchId`.

### Read the receipt

The receipt names one outcome:

| Outcome | What settlement verified | Next call |
|---------|--------------------------|-----------|
| `settled` | Each required task is complete | None |
| `accepted-with-rationale` | Each required task is complete, and a claim records a delegated choice | None |
| `corrective-capsule` | The tasks that passed are complete, and at least one task is unresolved | Settle a new batchId on the same capsule with only the `unresolved` tasks |
| `rejected` | Nothing | Settle the correction under a new batchId |
| `deviation-pending` | Nothing | Settle the same batchId with `decisions` only |
| `recompile-required` | Nothing | Prepare, then settle under the new capsule |

`settle` compiles no capsule under any outcome. Only `prepare` compiles.

**`phaseMove`.** Settlement decides the phase in its commit. Read `phaseMove` of the receipt:

| `phaseMove.kind` | What settlement did | Next step |
|------------------|---------------------|-----------|
| `moved` | Settlement walked the stage path and appended each phase move. The workflow is at `phaseMove.to` | Read `critic` and `boundary` of the receipt (below) |
| `stayed` | No edge admitted, or the walk stopped (`phaseMove.reason`). `phaseMove.edges` gives the verdict of each edge and its `falseFacts` | Correct the false facts, then settle a new batch on the same capsule |
| `not-decided` | Settlement did not decide the phase. `phaseMove.reason` says why | Correct the cause that the reason names, then settle again or prepare again |

Settle records the phase move in the same commit as the receipt. Read `phaseMove.to` for the new phase.

**The critic and the boundary.** The receipt carries `critic` (the verdict at the reviewed tip) and `boundary` (whether the synthesis boundary holds):

- **`critic.verdict: "APPROVED"` and the boundary holds.** Every task is accepted, every head is on the integration ref, the suite passed and the critic approved at that tip. The settle walked to `completed`. Use the harness to open the requested PR and include the feature ID in its body. A recovery read for a missing final receipt, or a prepare for new work after completion, is outside the completed workflow.
- **`critic.verdict: "NEEDS_FIXES"`.** The outcome is `corrective-capsule` with an unresolved entry for the critic stage (cause `critic-needs-fixes`). The phase stays at review. Fix the findings (Corrections, below).
- **`critic.verdict: "BLOCKED"`.** The batch is held (`deviation-pending`) with no pending deviation. Report the blocked reason to a person. After the block is removed, settle a new batch with a new critic claim, or prepare again.
- **A stale critic claim.** A claim for another tip than the observed integration tip gets no verdict. Review the current tip, and settle again.

**`unplannedFiles`.** The receipt names each changed file at the integration tip that no task plans. In agent mode, such a file does not block the batch. Settlement applies each pinned invariant that covers it, also one that the planned files did not reach. Settlement refuses these files in three cases:

- `verification.approvalMode` is `human`.
- The file is an invariant catalog that supplied a rule of the capsule.
- The capsule could not hold each catalog rule, so its policy is `scoped`.

Then revert the file, or add it to the plan and run `prepare` to review the scope digest.

**`corrective-capsule`.** The tasks that passed are complete (`acceptedTasks`). Read `unresolved`. It has one entry for each task or stage to correct, with the `taskId` and the `cause`:

| `cause` | What it says | Before the correction |
|---------|--------------|-----------------------|
| `verification-failed` | A gate of the task halted, and the entry has the `failedLeaf`. Or the integration tip lacks the head of the task, or its approved decision checks did not pass at the tip | Dispatch a fixer to the worktree of the task (Corrections, below). For a missing head, land it, then claim the task again |
| `integration-failed` | The integration suite failed at the tip. The entry names the boundary stage, and the verified tasks stay accepted | Land the fix on the integration ref. Then settle a critic-only batch at the new tip. When the capsule has no critic stage, claim one accepted task again |
| `worktree-out-of-scope` | The claimed worktree fails a scope rule of the capsule, so no gate ran. The finding message names the rule and the recovery | Do what the message says: fork a worktree of its own from `baseRef` at `baseCommit`, or commit the listed files of the task and remove each file that a test run left |
| `task-failed` | The claim reported the task as `failed` | Dispatch a fixer, or dispatch the task again |
| `task-blocked` | The claim reported the task as `blocked` | Remove the block. If a deviation named the task, the receipt can carry `designRevision` (below) |
| `task-skipped` | The claim reported the task as `skipped` | Dispatch the task |
| `critic-needs-fixes` | The critic found HIGH findings at the reviewed tip | Fix the findings on the integration ref, then review the new tip |

A capped receipt keeps the round, each pending deviation, each decision, the count of the unresolved tasks and the first page of findings without the messages. To find the cause of a halted gate, run the same check in the worktree of the task with the project tools.

**`rejected`.** The request or a deviation is in error, and settlement verified nothing at its read. Read `findings`:
- A shape finding (`missing-field`, `undeclared-field`, `field-type-mismatch`, `unknown-task`, `undeclared-result-shape`, `duplicate-claim`, `missing-claim`, `inadmissible-evidence`): correct the claim.
- `rationale-not-delegated`: remove the entry, or report the choice as a deviation.
- A deviation finding (`deviation-outside-envelope`, `deviation-unknown-task`, `deviation-names-finished-task`, `deviation-names-claimed-task`): correct the deviation. A kind outside the envelope is an escalation.
- `deviation-rejected`: the decision refused the deviation (`deviation-pending`, below).

Then settle the corrected request under a **new** `batchId` on the same capsule.

**`deviation-pending`.** A deviation with no `accepted` waits for its decision, and settlement verified nothing. `pendingDeviations` names each deviation by its `deviationId`. In agent mode, review each proposal on the user's behalf. Accept or reject each one and record the agent name and rationale. In human mode, ask the person to decide and use `human:<name>` for their decision. Never attribute an agent decision to a person. Then settle the **same** `batchId` with `decisions` only, and no claims:

```json
{
  "featureId": "add-email-validation",
  "capsuleVersion": 1,
  "batchId": "add-email-validation:wave-1",
  "decisions": [ { "deviationId": "<id>", "decision": "accepted", "actor": "agent:<coordinator>", "rationale": "<why>" } ]
}
```

Decide every pending deviation in that one call. Settlement refuses a decision that omits one (`DECISION_INCOMPLETE`). After an `accepted` decision, settlement verifies the held work, and the outcome is `settled`, `accepted-with-rationale` or `corrective-capsule`. After a `rejected` decision, the outcome is `rejected` with a `deviation-rejected` finding.

**`designRevision` on the receipt.** The round accepted a deviation of a material kind and recorded one design revision (`design.revised`). Revise the plan, get approval for the new bytes from the coordinator in agent mode or the person in human mode, and prepare a compile continuation (Step 1). Then settle under the new capsule.

**Mid-build contrastive escalation (`propose-decision`) and Merkle slice overlays:** when an implementation-time unknown-unknown affects one task slice without invalidating sibling tasks, record a structured escalation with `remit propose-decision -f <featureId> -t <taskId> --question <q> --contrast <json> --json`. After the coordinator or human resolves the contrast under the configured mode, pass `overlayOf` (`remit prepare --overlay-of <json> ...`) to compile an append-only Merkle slice overlay linking back to `baseRootDigest`. Sibling tasks whose `taskSliceDigests` and `authorityDigest` did not change preserve their accepted standing across versions.

**`recompile-required`.** The capsule was stale when the batch arrived: a design revision after the capsule names a task that the batch claims, or a required task that is not complete (`claim-superseded-by-revision`). Prepare a compile continuation, then settle under the new capsule.

**Errors** (nothing adjudicated):

- `CAPSULE_INVALID`, `CAPSULE_NOT_PREPARED`, `CAPSULE_DIGEST_MISMATCH`: the capsule version or the submitted capsule is not the recorded one. Use the `capsuleVersion` of the prepare receipt.
- `CAPSULE_UNRESOLVED`: settlement cannot apply the recorded capsule. Prepare a compile continuation, then claim the tasks in a new batch.
- `OPERATION_DIGEST_MISMATCH`: the `batchId` has a verdict for a different request. Use a new `batchId`. A batch with no verdict whose segments an earlier build ran gets this code too, because the request of each segment now holds `capsuleVersion`. Settle the claims of such a batch under a new batch id.
- `CONCURRENCY_CONFLICT`: the reads that decide the verdict changed before each of three commits. Settle the same `batchId` again.
- `BATCH_NOT_HELD`, `DECISION_INCOMPLETE`: the decisions name a batch that is not held, or answer fewer deviations than the batch waits on.
- `INTENT_SEGMENT_FAILED`, `INTENT_EMISSION_CONTRACT_VIOLATED`: the segment of a task halted, and the halt is not a gate verdict. The completion leaf halts so when `task_complete` refuses the task, or after eight sequence conflicts in a row. Read the message, correct the cause, and settle the claims once under a new batch id.
- `INVALID_INPUT`: a claim breaks a rule of its `status`, `reason` or `rationale`, a claim has no `worktreePath`, or the batch is empty. Correct the request.


## Context Compaction Recovery

If context compaction occurs during delegation:
1. Read the workflow with `remit describe -f <featureId> --json`. It gives the phase, the tasks and the recent events, the `execution.settled` rows among them.
2. Check the worktrees with `git worktree list --porcelain`, and check the branch of each.
3. Do NOT create branches again or dispatch agents again until you confirm that they are lost.
4. Send the saved request file of an interrupted settle again with the same `batchId`. The reply is its recorded verdict.


For a bootstrap retry after STATE_SYNC_FAILED, resend the identical saved bootstrap request with its original approval and depth to recover the original receipt.

### The final report

When the batch settles, report to the person. The report lists each delegated point of the plan, with what the workers chose. Take the choices from the `rationale` entries of the settled claims. A point with no recorded choice gets its default.

```markdown
## Delegated choices

- D-3: Which order? Chose: the reverse source order.
- D-5: Which cache? No choice recorded. Default: no cache.
```

The person can correct a choice in plain words.

### A correction from the person

A unit is never edited. A new decision supersedes it. Where the correction goes depends on the settle of the batch:

| When the person corrects | What records it |
|---|---|
| Before settle | A deviation, in the loop that exists. Put it on the batch with the tasks that it changes, and settle. The person decides it with `decisions` (`deviation-pending`, above) |
| After settle | A new workflow with a new feature ID. Its plan holds a decision with a `supersedes` that names the earlier unit, as `<earlier featureId>#<decision id>`. Prepare of the new workflow marks that unit `superseded` |

Do not prepare the settled workflow again: prepare refuses a workflow whose phase moved on (`PHASE_NOT_PREPARABLE`). Do not write a design revision for the correction: only settle records one. After the prepare of the new workflow, this read shows the state `superseded`, the row that set it and the decision that replaced it:

```bash
remit design --history <earlier featureId>#<decision id> --json
```

---
