# Minimal typed record

Use a `DR-N` heading under `Design & Rationale` for each requirement. Cite its source in the body. Put one JSON object in a top-level `remit-plan-v1` fence under a separate level-two heading after Design & Rationale. The heading ends the last requirement before the fence.

````markdown
## Design & Rationale

### DR-1 Selected invoice export

Source [billing issue #42, Expected behavior](https://github.com/example/billing/issues/42).
Download a PDF with the selected invoice number, line items, and total. The PDF library is delegated.

## Decomposition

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

Use checkout-relative paths scoped to the task. Set `blockedBy` only when a task needs another task's output. Mark work parallel only when its file scopes are disjoint. High-risk tasks require test files. A new test path must fit the repository's test configuration. A task of a child workflow can set `parentTask` to one exact task of another workflow, for example `"parentTask": "<featureId>#T-3@2"`. Prepare refuses a value that names the same workflow, no unit, a unit that is not a task, or a task that is not live.

Each entry of `requirements` is a `"DR-N"` string or an object `{ "id": "DR-N", "supersedes"?: [...], "check"?: { ... } }` attaching a verification check or supersede target directly to the requirement.

Each entry of `decisions` holds an `id` (`D-1`, `D-2`), the `question` to resolve, the `default`, the `status`, the `appliesTo` requirements or tasks, and `round` 1. An `answered` entry also holds the `answer`. For a coordinator decision, identify the coordinator and explain the choice in that field. Optional keys are `tier` (`"recommended"`, `"fork"`, `"delegated"`), `contrast` (`{ "input", "optionA", "optionB", "frame"? }`), `supersedes`, and `check` (`testgen` with `domain`, `cases` and/or `metamorphic`, plus optional `boundaryLengths` up to 4,096 string length and `waiveBoundaryCoverage`; or `test` with `path`). A `tier: "fork"` decision refuses blanket `status: "approved"` and requires `answered` or `delegated`. An `id` is unique among the decisions, the requirements and the tasks. Each `appliesTo` value names a requirement or a task of the plan. Each text holds at most 4,096 UTF-8 bytes. If there were no open points to resolve, the list holds only the points that the source delegates, or `[]` when there are none. The approval digest covers the list.

Supply a `workflow` block only when the selected workflow needs extra facts. A oneshot can set `synthesisPolicy` to `always` for a PR or `never` for a direct commit. A debug plan names the `symptom` and its `track` (`hotfix` or `thorough`). For `thorough`, cite the existing `rcaPath` and `fixDesignPath`. A refactor plan names its `track` (`polish` or `overhaul`). For `polish`, include a brief `scopeAssessment`.
