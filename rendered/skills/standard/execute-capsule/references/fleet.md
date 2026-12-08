# Run a capsule across a fleet of threads

Use this page when a fleet coordinator runs many agent threads, and each thread runs in its own container. The plane stays as it is: one session prepares and settles, and workers build task packets. The fleet adds two commands: `remit store` moves the store between containers, and `remit fleet` reads every workflow in one call.

## Roles

| Thread shape | Role | Remit calls | Record |
| --- | --- | --- | --- |
| Holds the store and the integration checkout | Record keeper | `store unpack`, `prepare`, `propose-decision`, `verify-claim`, `settle`, `receipt`, `store pack` | The coordinator workflow |
| Builds one task of the coordinator workflow | Worker | None, or `verify-claim` against a read-only copy of the store | The state and result rows of its task unit |
| Owns a design of its own | Child workflow | `prepare` and `settle` in the store of the record keeper | Its own workflow. Each of its tasks names the parent task in `parentTask`. |
| Does an unrelated small task | Root workflow | One `prepare` and one `settle` of a `oneshot` plan in its own container | Its own workflow and its receipt |

Exactly one session is the record keeper at a time. It is the fleet coordinator when the coordinator can run a shell and has a checkout. Otherwise it is one long-lived thread. A thread is not a design unit. Remit records the work, and the harness owns the threads.

## Move records through a shared folder

Use one folder that every thread can read and write, for example `/mnt/project-files/remit/`. Keep it inside the project, because claim files and receipts hold authored design text.

```text
remit/
  state/                     the pack of the record keeper's store
  claims/<featureId>/<taskId>.json
  receipts/<featureId>-receipt.json
  trusted-key.pem            the public key of the first receipt
```

Heads move through Git. Each worker pushes its own branch, and the record keeper fetches it.

Do not point `WORKFLOW_STATE_DIR` of two containers at one shared directory. The store runs SQLite in WAL mode, and WAL needs shared memory on one host. Two writers on a network mount can corrupt the store.

### Hand over the store

The record keeper owns the store between a pack and the next unpack. Run both with no other Remit process on the state directory:

1. At start, restore the store from the shared folder:

   ```bash
   remit store unpack <shared folder>/state
   ```

   The first session has no pack yet, so it skips this step.
2. Run the Remit calls of this turn.
3. Write the store back to the shared folder:

   ```bash
   remit store pack <shared folder>/state
   ```

A pack is a consistent copy of the database with no WAL file, plus the signing key and the bundle store. `unpack` also refuses with `UNPACK_WOULD_CHANGE_KEY` when the pack does not hold the local signing key, because later receipts would not verify against `trusted-key.pem`. `unpack` refuses with `UNPACK_WOULD_DROP_ROWS` when the local store has a row that the pack does not hold with the same row hash. Then another session wrote the store. Pack the local store to a new folder, and ask the operator which history to keep.

## Record keeper loop

1. **Prepare.** Prepare the coordinator workflow from the approved plan, as [prepare](prepare.md) describes. Give each thread-sized slice its own task.
2. **Brief.** For each ready task, read its units and put them into the spawn note of the thread, word for word:

   ```bash
   remit design -f <featureId> -t <taskId> --json
   ```

   Add the task context, the base commit, the branch name, the allowed files and the [worker prompt](implementer-prompt.md). The thread starts with no Remit call.
3. **Escalate.** When a worker returns a fork, record it on its task slice. Siblings keep working:

   ```bash
   remit propose-decision -f <featureId> -t <taskId> --question "<question>" --contrast '<contrast json>' --json
   ```

   The question and the two options of the contrast map onto one decision card of the fleet view. Apply the answer with `remit prepare --overlay-of <json>`, then brief the worker again.
4. **Collect.** Read the claim from `claims/<featureId>/<taskId>.json`. Fetch the branch, and add a local worktree of it. Set `fields.worktreePath` of the claim to that local worktree, because the path of the worker is in another container.
5. **Check.** Run `remit verify-claim -f <featureId> -t <taskId> --claim @<claim file> --worktree-path <local worktree> --json`. Send each issue back to the worker.
6. **Settle.** Land the head on the integration ref, as [settlement](settlement.md) describes. Settle the tasks that are ready with `remit settle --tasks <taskId,...>`, or settle the full batch.
7. **Report.** Write the receipt to the shared folder:

   ```bash
   remit receipt -f <featureId> --file <shared folder>/receipts/<featureId>-receipt.json
   ```

   Pack the store to the shared folder.

## Worker thread

Follow the [worker prompt](implementer-prompt.md), with two changes:

- Push the branch after the last commit, so that the record keeper can fetch the head.
- Write the claim to `claims/<featureId>/<taskId>.json` in the shared folder, and return its path. To run `verify-claim`, set `WORKFLOW_STATE_DIR` to a new local folder and run `remit store unpack <shared folder>/state` into it. Never pack that copy back.

When your task rests on a wrong assumption, return the question and two options. Do not write Remit state. The record keeper records the fork.

## Child workflow

A thread that needs its own requirements and forks becomes a child workflow. The record keeper prepares it in its own store. Each task of its plan names the parent task in `parentTask`, with the exact design version, for example `"parentTask": "<featureId>#T-3@2"`. Prepare refuses a parent of the same workflow, a parent that is not a task, and a parent that is not live. The parent task keeps its state and settles as usual. The child stream holds an `implements` link to it, so `remit fleet` names the child in the `children` of the parent row. A decision that applies to the parent task also reaches the child task in `remit design -t`.

Use `supersedes` in place of `parentTask` only for work that the parent hands off whole. A superseded task does not settle.

## Root workflow

An unrelated thread prepares and settles a `oneshot` plan in its own container and its own store. It writes its receipt to `receipts/` in the shared folder. It reads no precedent of other threads, because their workflows are in other stores. A thread that skips Remit is reported as claimed, not verified.

## Fleet coordinator

The fleet coordinator reads facts, not thread reports. One call gives a row for each workflow, the one that needs a person first:

```bash
remit fleet --receipts <shared folder>/receipts --trusted-key <shared folder>/trusted-key.pem --json
```

- Save the public key of the first receipt to `trusted-key.pem`. A receipt that does not verify, or that another key signed, has the attention level `unverified`.
- A row at the level `decision` holds each open deviation with its statement and its affected tasks. Show it as a decision card.
- A row at the level `correction` has an outcome that does not verify or an unresolved task. Send it back to the record keeper.
- A row is `done` only when settle moved the workflow to the phase `completed`. A capsule holds one batch, so a verified batch with work left stays at the level `not-settled`.
- Quote the row: the workflow, the outcome, the accepted tasks and the Git revision of the receipt.
- The record keeper runs `remit fleet` with no folder to read every workflow of its own store.
- A coordinator with no shell reads the receipts as JSON and reports that it did not verify the signatures.

A receipt row is the workflow card of that workflow. Each fact on it comes from the signed receipt, and it names the key id, the chain head, and the capsule and design digests. Pass one receipt file in place of the folder to get one card. Anyone with the receipt and the trusted key gets the same card again.

### Ask a person once

Open deviations of many workflows often ask one question. Read them as an inbox:

```bash
remit fleet --inbox --json
```

- Each item is one question: its kind, its statement and each workflow that asks it. Remit groups statements that differ only in case, spaces or end punctuation.
- An item with `precedent` matches a decision that a person or a policy already made. Show the precedent and ask the person to confirm it. Do not decide for them.
- An item with no precedent comes first. Then the item that blocks more tasks comes first.
- Record the answer in each workflow that asks the question: the record keeper settles the same batchId with `decisions` only, as [settlement](settlement.md) describes.

### Find file conflicts

Before a brief, the record keeper checks that two unfinished workflows do not change one file:

```bash
remit fleet --conflicts --json
```

Each conflict names the file and the task of each workflow. Only the newest design version of each workflow counts, and a task accepted under that design version does not count. Order the tasks with `blockedBy` in one workflow, or settle one workflow first. The check reads the task files of the store, so it refuses with `--receipts`.

### Read only what changed

Each result holds `cursor`, the time of the newest row. Pass it to the next read to get only the workflows with a later row:

```bash
remit fleet --since <cursor> --json
```

Each row then holds `changedSince`, the number of rows after the cursor. Keep the cursor between turns, for example in the shared folder. When `truncated` is true, `--limit` dropped a row and the cursor did not move. The result then gives `nextOffset` and `until`. Read the next page with `--offset <nextOffset> --until <until>`. Keep every other flag of the first call the same, such as `--since`, `--attention`, `--receipts` and `--trusted-key`. A page without them reads a different list. With `until`, a row or a receipt file that arrives between pages does not change the order. A design revision between pages does not change the parents, the children or the conflicts of a page. For a receipt folder, the later of the modification time and the status change time of each file also counts as a change. A copy that keeps the old modification time still counts. A receipts read also gives `inventory`. Pass `--inventory <inventory>` with each later page. When a receipt file was added, removed, written again or given a new change time, the page is refused with `PAGES_CHANGED`. Then read again from the first page. A page over its token budget comes back as a summary with `firstPage` in place of `rows`. It still gives `nextOffset`, `until` and `inventory` for the rows that it shows, so read on with them. When it leaves out inbox or conflict items, `omitted` counts them. A summary keeps one inbox item and one conflict while it has room. When one row alone is over the budget, it shows only the first decisions, tasks, parents and children of that row, and `omitted.rowItems` counts the rest. Each child row names its parent in its own `parents` list. Read the pages again with no `--since` and no `--attention` to see the rest of the family, because those flags leave out some child rows. If it is still over the budget, it cuts each long decision statement, ends it with `[cut]`, and counts it in `omitted.cutStatements`. For the full text of a store row, run `remit export` for that workflow and read its `events.jsonl`. For a receipt row, read the receipt file. Answer the items shown first, and the next read shows the rest. Move the cursor only after the last page. The next read returns the rows that arrived.
