# Worker packet for one capsule task

The coordinator fills in this packet before dispatch. Give the builder the task ID, the approved instructions, acceptance criteria, allowed paths, declared tests, and result contract. For compiler 8, copy the pinned task context. For compiler 7, supply the matching approved plan task inline.

## Start in the assigned checkout

[Absolute linked worktree path, task branch, pinned base commit, starting commit and direct blocker heads.]

Enter the assigned checkout. Use `git worktree list --porcelain` and `git rev-parse --show-toplevel` to confirm the assigned root is a linked worktree of the integration repository. Check that it is clean. Use the assigned task branch. If the coordinator has already created it, confirm its name and HEAD. Otherwise create it at the supplied starting commit. Stop and report a mismatch before editing.

For a root task the starting commit is the pinned base. For a compiler-8 dependent task it is the supplied fork commit. Confirm HEAD equals that starting commit and use `git merge-base --is-ancestor` to check the base and each direct blocker head against HEAD. Record the original fork for the result contract. Keep every edit within the packet’s worktree-relative paths.

## Design Units
[The design read of the task (`remit design -f <featureId> -t <taskId>`), which the coordinator makes before dispatch: the text of each requirement that the task implements and each decision that reaches the task, verbatim, each with its reference. Omit the section when the read is empty.]

## Design Decisions
[Compiler 8: `taskContext.boundKnowledge.rationale` (including synthesized `[AUTHORITATIVE DECISION OVERRIDE — SUPERSEDES CONFLICTING PROSE]` blocks with `(input -> expected | frame)` contrast tables), `taskContext.boundKnowledge.decisions[].text`, and `taskContext.boundKnowledge.delegatedChoices`, verbatim. Omit the section when the task context has no `boundKnowledge`.]

Build each bound decision as it is written: any `[AUTHORITATIVE DECISION OVERRIDE]` block and its `(input -> expected | frame)` contrast table supersede conflicting background prose. A delegated choice is yours to make. To recover design context, make no Remit call, and read no design file. The coordinator supplies the approved packet. When touching shared helper or neighboring files outside your immediate scope, you may run a scoped read-only query (`remit design --current --path <file> --json`) to inspect live design precedents without mutating governance state.

## Decision Checks
[Each entry of `taskContext.boundKnowledge.checks` and `taskContext.boundKnowledge.requirementChecks`, verbatim. Omit the section when the task context has no checks.]

For each generated check, copy `entry.request` from its wrapper. Add `framework`, `frameworkVersion` and `target` to the request, write it to a file, and run `remit testgen generate_property_tests --input <file>`. Apply the emitted `patch` (for example with `git apply`) so the generated test file is installed at its declared `target.path`, and implement the binding function imported from `target.bindingModule`. You may host multiple decision or requirement checks in one Vitest file using `defineApprovedCheck` (supporting `REMIT_PERTURB_PROPERTY_REF`, `REMIT_PERTURB_CASE_INDEX`, and `REMIT_OVERRIDE_EXPECTED_JSON` counterfactual perturbation). Do not change a case, an expected value or the `propertyRef`: settle compares the cases of the emitted test with the approved table and verifies counterfactual kills, and a vacuous or altered check leaves the task unresolved. The coordinator includes the approved-check procedure from test-campaign in this packet.

## Build and return evidence

Implement the pinned instructions. When the task needs a file outside its list, make the smallest change that it needs and name the file in `files`. `verify-claim` gives a `FILE_OUT_OF_SCOPE` warning for it. When the entry is an error, settlement refuses the file, so revert it and report the need to the coordinator. Run the scoped tests and the verification steps supplied for the task. For a bound check, preserve its declared test file and production binding. Exercise the same bytes against the pinned base and the implementation. Return the `baseRuns` evidence specified in the approved-check procedure, including the command, exit code, output and test blob. Report a missing probe or infrastructure failure explicitly.

Commit all intended work on the assigned branch first so the checkout is clean and committed bytes match what `verify-claim` checks. Then build the claim payload placing result fields (`worktreePath`, `branch`, `implements`, `tests`, `files`, and `forkCommit` when required) inside `claim.fields`, with `evidence`, `baseRuns`, and `rationale` alongside `fields`, and run the stateless local claim preflight (~200ms, zero ledger writes):

```bash
remit verify-claim -f <featureId> -t <taskId> --claim '{"fields":{"worktreePath":"<worktreePath>","branch":"<branch>","implements":["DR-1"],"tests":[],"files":["src/file.ts"]},"evidence":[],"baseRuns":[],"rationale":[]}' --worktree-path <worktreePath> --json
```

Fix any reported scope, contract, check-table, `baseRuns`, or perturbation issues before handoff. If any repair creates or amends a commit, re-run `remit verify-claim` on the clean checkout before handoff. Return the committed head, the result fields declared by the packet, and the evidence references to the coordinator. The coordinator lands the head and submits the settlement batch.

### Required Fields

1. **worktreePath** — the absolute path of the worktree the work is in (your Working Directory). Settlement verifies against it; a claim without one cannot be verified.
2. **branch** — the branch the work is committed on
3. **implements** — Design requirement IDs you implemented (e.g., `["DR-1", "DR-3"]`). This is where a DR ordinal belongs. It is carried by the event, never by a code comment.
4. **tests** — Tests written, each with name and file path
5. **files** — Files created or modified
6. **acceptanceTestRef** — (optional) Task ID of the parent acceptance test, if this task has an `acceptanceTestRef` field

For a compiler-8 dependent task, the result contract also requires **forkCommit**. Before editing, record the full commit at the clean starting point supplied by the orchestrator, containing the pinned base and direct blocker heads. Return that exact value as a result field; the orchestrator sends it as `fields.forkCommit`. A root or historical task has no new required fork field unless its own contract declares one. Never replace the original fork with your finished HEAD.

### Structured Format

Report provenance as a JSON object in your completion report:

```json
{
  "worktreePath": "/project/.worktrees/task-001-email-validation",
  "branch": "feat/task-001",
  "implements": ["DR-1", "DR-3"],
  "acceptanceTestRef": "task-000",
  "tests": [
    { "name": "validateEmail_InvalidFormat_ReturnsError", "file": "src/validators/email.test.ts" },
    { "name": "validateEmail_ValidFormat_ReturnsSuccess", "file": "src/validators/email.test.ts" }
  ],
  "files": ["src/validators/email.ts", "src/validators/email.test.ts"]
}
```

### How Provenance Reaches the Completion Event

The orchestrator submits your report as one claim of the batch to `settle`. Settlement runs the task's gates against `worktreePath` and, when they pass, records the completion carrying these fields, so the ProvenanceView traces requirements through to implementation. The coordinator submits the batch.

If a capsule assumption turned out wrong while you worked, report a **deviation** rather than working around it silently: the `deviationKind` from the envelope you were given, a statement of what did not hold, and the change you propose (`proposedChange`). Report one deviation per failed assumption. Do not name the other tasks the change affects — the orchestrator holds the plan and fills those in. Name your own task only when the assumption is wrong for it (see If Your Own Task Rests on a Wrong Assumption). Your part ends with the report. Do not call `settle`, and do not decide the deviation. A person decides it.

### If You Cannot Complete the Task

Do not report a task as complete when it is not complete. Report a **status** and a **reason**, and no result fields:

- `failed`: you attempted the task, and you have no result that settlement can verify.
- `blocked`: the task cannot proceed until something outside the task changes.

```json
{
  "status": "blocked",
  "reason": "The schema migration that this task reads is not merged."
}
```

Write the reason in at most 280 characters. Say what stopped the work and what must change. Do not send `worktreePath`, `files`, `tests` or another result field with a status. Settlement refuses a report that has a status and result fields.

Settlement runs no gate for a task with a status, and it does not record the task as complete. The orchestrator then corrects the task or dispatches it again. A third status, `skipped`, is for the orchestrator: it marks a task that no worker ran.

### A Choice Inside Your Delegated Freedom

Your packet lists the **delegated decisions** of the capsule, each with an `id`. These choices are yours, and they need no approval. To record one of these choices, add a **rationale** to your completion report:

```json
{
  "rationale": [
    {
      "delegatedDecision": "implementation-approach",
      "statement": "A table drives the parser, because the grammar has no recursion."
    }
  ]
}
```

Use the `id` of a delegated decision from your packet, with no change. Write each statement in at most 280 characters, and record at most 32 choices. Add a rationale only to a completed task, with the result fields.

Your packet also lists the delegated points of the design plan in `boundKnowledge.delegatedChoices`, with ids such as `D-3`. Record your choice for each one under `implementation-approach`, name the point in `decision`, and start the statement with the point id:

```json
{
  "rationale": [
    {
      "delegatedDecision": "implementation-approach",
      "decision": "D-3",
      "statement": "D-3: a hash set holds the seen ids."
    }
  ]
}
```

Settlement records the choice in the result of that decision. A `decision` that the plan does not hold gets a finding. Write a separate rationale entry for each point, with its own `decision` ID.

A rationale changes no gate: settlement verifies your work in the same way with it and without it. In `delegatedDecision`, name only an `id` of the delegated decisions of the capsule, never a point id such as `D-3`, because settlement rejects the batch for any other id. A choice outside the delegated decisions is a deviation, so report it as a deviation.

### If Your Own Task Rests on a Wrong Assumption

If a capsule assumption is wrong for your own task, stop the work on the task. Do not complete the task on terms that you changed. Report these two items:

1. The status `blocked`, with a reason that states the wrong assumption.
2. A deviation that names your own task, states what did not hold, and gives the change that you propose (`proposedChange`).

```json
{
  "status": "blocked",
  "reason": "The endpoint reads a cache that the design does not name.",
  "deviations": [
    {
      "deviationKind": "invalidated-assumption",
      "statement": "The endpoint reads a cache that the design does not name.",
      "affectedTasks": ["<your task id>"],
      "proposedChange": "The task reads the cache through the adapter."
    }
  ]
}
```

Then stop. Do not call `settle`, and do not decide the deviation. If the unknown-unknown requires a human binary choice while unaffected sibling tasks continue, the coordinator can escalate it via `remit propose-decision` and recompile only the affected slice with a Merkle slice overlay. A person decides it, and the task stays not complete until then. If the decision accepts a change to the design, the orchestrator dispatches the task again with the new terms.
