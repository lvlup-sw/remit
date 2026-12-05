---
name: execute-capsule
description: Implement and settle a Remit workflow from an approved typed plan or a prepared capsule. Use when starting execution or resuming a prepared feature in a fresh session.
---

# Execute a capsule

For an existing workflow, [recover state](references/resume.md) and open the pin from the prepare receipt with `remit capsule --stream-id <featureId> --capsule-version <version> --json`. Follow each page through its continuation. If only the feature ID is available, look up the pin with `remit find -f <featureId> -q <taskId> --json` when a task ID is known, or inspect the workflow with `remit describe -f <featureId> --json`. Recover the pinned version, integration checkout, outstanding stages and task packets. Reuse decisions already present. For a newly approved plan, use the [prepare handoff](references/prepare.md) and the approval for those exact bytes. If the prepare receipt requests a policy decision, present the terms to the operator.

Use `remit skills get _shared references/verification.md` for the verification ladder (@skills/_shared/references/verification.md). Work through the task dependencies. Read the applicable design units with `remit design -f <featureId> -t <taskId> --json` and include them in the packet. Give each worker its packet, base commit, checkout and allowed files. An in-session builder can consume the same packet. Build the bound decisions as written. For delegated choices, include the decision ID in the rationale entry's `decision` field. Use the [worker prompt](references/implementer-prompt.md) for an isolated worker. If the packet binds a decision check, follow [approved checks](@skills/test-campaign/references/approved-checks.md). Use [testing patterns](references/testing-patterns.md) to identify the approved test probe and its command. Return the committed head, declared results and evidence references to the coordinator.

Land completed heads on the integration ref in dependency order. If the capsule has a critic stage, review the landed tip with the [critic instructions](references/critic.md) and attach the claim for that exact tip. Collect document claims for any required document stages. Submit the [settlement batch](references/settlement.md) and report the receipt, including unresolved tasks and the recorded decision results. Follow [recovery](references/troubleshooting.md) for a refusal.

A correction before settlement goes in the deviations of the batch. A change to a settled decision starts a new workflow whose plan names the earlier unit in its supersedes list. A later reader can recover the result with `remit design --history <featureId>#<decisionId> --json`.
