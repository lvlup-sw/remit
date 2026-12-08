# Run a capsule across a fleet of threads

Use this page when a fleet coordinator runs many agent threads, and each thread runs in its own container. Remit adds no verb, file or store for the fleet. The plane stays as it is: one session prepares and settles, and workers build task packets.

## Roles

| Thread shape | Role | Remit calls | Record |
| --- | --- | --- | --- |
| Holds the store and the integration checkout | Record keeper | `store unpack`, `prepare`, `propose-decision`, `verify-claim`, `settle`, `receipt`, `store pack` | The coordinator workflow |
| Builds one task of the coordinator workflow | Worker | None, or `verify-claim` against a read-only copy of the store | The state and result rows of its task unit |
| Owns a design of its own | Child workflow | `prepare` and `settle` in the store of the record keeper | Its own workflow. Its plan names the parent task unit in `supersedes`. |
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

A pack is a consistent copy of the database with no WAL file, plus the signing key and the bundle store. `unpack` refuses with `UNPACK_WOULD_DROP_ROWS` when the local store has a row that the pack does not hold with the same row hash. Then another session wrote the store. Pack the local store to a new folder, and ask the operator which history to keep.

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

A thread that needs its own requirements and forks becomes a child workflow. The record keeper prepares it in its own store. Its plan names the parent task in `supersedes`, for example `"supersedes": ["<featureId>#T-3@2"]`. The prepare marks the parent task `superseded`, and `remit design --history <featureId>#T-3 --json` names the child unit in `supersededBy`. Use this only for work that the parent hands off whole, because a superseded task does not settle.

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
- Quote the row: the workflow, the outcome, the accepted tasks and the Git revision of the receipt.
- The record keeper runs `remit fleet` with no folder to read every workflow of its own store.
- A coordinator with no shell reads the receipts as JSON and reports that it did not verify the signatures.
