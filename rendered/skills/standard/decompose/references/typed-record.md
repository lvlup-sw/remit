# Minimal typed record

Use a `DR-N` heading under `Design & Rationale` for each requirement. Cite its source in the body. Put one JSON object in a top-level `remit-plan-v1` fence.

````markdown
## Design & Rationale

### DR-1 Selected invoice export

Source [billing issue #42, Expected behavior](https://github.com/example/billing/issues/42).
Download a PDF with the selected invoice number, line items, and total. The PDF library is delegated.

```remit-plan-v1
{
  "version": 1,
  "requirements": ["DR-1"],
  "tasks": [
    {
      "id": "invoice-pdf",
      "title": "Export the selected invoice",
      "implements": ["DR-1"],
      "blockedBy": [],
      "files": ["src/invoices/download.ts"],
      "testFiles": ["tests/invoices/download.test.ts"],
      "riskTier": "medium",
      "boundaryTouching": true,
      "testLayer": "acceptance",
      "acceptance": ["The downloaded PDF contains the selected invoice number, every line item, and the total."],
      "instructions": "Exercise the download with a known invoice and compare the parsed PDF with the fixture.",
      "parallelizable": false
    }
  ],
  "decisions": [
    { "id": "D-1", "question": "Invoice PDF: which PDF library?", "default": "The PDF library that the project uses now.", "status": "delegated", "appliesTo": ["DR-1"], "round": 1 }
  ]
}
```
````

Use checkout-relative paths scoped to the task. Set `blockedBy` only when a task needs another task's output. Mark work parallel only when its file scopes are disjoint. High-risk tasks require test files. A new test path must fit the repository's test configuration.

Each entry of `decisions` holds an `id` (`D-1`, `D-2`), the `question` as the user saw it, or as you would ask it, the `default`, the `status`, the `appliesTo` requirements or tasks, and `round` 1. An `answered` entry also holds the `answer`. No other key is allowed, except the optional `supersedes` and `check`. An `id` is unique among the decisions, the requirements and the tasks. Each `appliesTo` value names a requirement or a task of the plan. Each text holds at most 4,096 UTF-8 bytes. With no open point, the list holds only the points that the source delegates, or `[]` when there are none. The approval digest covers the list.

Supply a `workflow` block only when the selected workflow needs extra facts. A oneshot can set `synthesisPolicy` to `always` for a PR or `never` for a direct commit. A debug plan names the `symptom` and its `track` (`hotfix` or `thorough`). For `thorough`, cite the existing `rcaPath` and `fixDesignPath`. A refactor plan names its `track` (`polish` or `overhaul`). For `polish`, include a brief `scopeAssessment`.

## Prepare handoff

Inspect `remit describe prepare --json` for the installed contract. Pass a request with `remit prepare --input <file> --json`. Use the absolute integration checkout as `repoRoot` and the checkout-relative typed record as `intent.designRef`. For a new workflow, use `mode: bootstrap`, the workflow type, and the integration branch as `baseRef`. Use `mode: compile` for an approved revision of an existing workflow.

Set `approval.designDigest` to the lowercase SHA-256 of the exact approved file bytes and `approval.decision` to `approved`. If the bytes change, get approval for the revised file. If `prepare` returns a verification profile or applicable invariant policy for approval, review its effective terms with the operator before passing its digest. Use the workflow's applicable depth for checks. Each depth uses the same typed format.

## Execution handoff

Follow the prepared task packet. Build each decision in `taskContext.boundKnowledge.decisions` as it is written. Make the choice for each delegated point of the plan (the `D-n` ids in `taskContext.boundKnowledge.delegatedChoices`) yourself. Use the repository's native checks by default. When generated cases would materially improve evidence for a pinned property or reviewed model, check the opted-in Testgen helper with `remit testgen describe --json`. If it is available and supports the project's framework, load `@skills/test-campaign/SKILL.md` directly and follow its generation guidance as part of the task. If the helper is absent or unsupported, use native tests without installing anything as part of the task.

Review any generated patch and run the tests with the repository's normal command. Use the capsule's declared result fields and evidence kinds. Record the choice for each delegated point of the plan (the `D-n` ids in `delegatedChoices`) in the claim as a `rationale` entry with the `delegatedDecision` `implementation-approach`. Name the point in `decision`, because settle links the choice to its decision only through that field: `{ "delegatedDecision": "implementation-approach", "decision": "D-1", "statement": "D-1: the existing PDF library renders the invoice" }`. Each statement starts with the point id and holds at most 280 characters. A claim holds at most four entries, so put several points in one statement when necessary, and name the first point in `decision`. Inspect `remit describe settle --json`, then submit the results with `remit settle --input <file> --json` for that capsule version. If the approved intent needs to change, get approval for the revised record and prepare it again.

After settle, report each delegated point with what was chosen, for example `D-1: Which PDF library? Chose: the existing PDF library.` A point with no recorded choice gets its default.

A unit is never edited. Before settle, a correction is a deviation in the loop that exists: change the work, put the deviation in the `deviations` of the settle input, and settle again. After settle, a correction is a new workflow with a new feature ID. Its plan holds a decision entry whose `supersedes` list names the earlier unit: `"supersedes": ["<earlier featureId>#<decision id>"]`.
