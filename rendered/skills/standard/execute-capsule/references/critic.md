# Review the integration tip

## Intent grounding (intended-vs-delivered)

`reviewContext.acceptance` and the design record state the **intended** change. Verify the delivered diff against them:

- **Intended-but-missing**: a surface or outcome that the intent calls for and the diff does not deliver. Report it as a `spec` issue.
- **Delivered-but-unintended (scope creep)**: changes outside the intended surfaces with no spec justification. Report it as a `spec` issue.

## What the pass covers

Review the **combined** diff of all tasks in one view. This catches interface mismatches between tasks, bugs that are not visible in one task, and inconsistent patterns. Cover all three lenses in the single pass:

1. **Spec-compliance**: functional completeness, specification alignment, intended-vs-delivered.
2. **Test adequacy**: outcome-based and scaled to the tier. For each medium or high task, read the tests that the task added or changed. Each one must assert the changed behavior and go red against a stubbed-out implementation. A test that cannot fail is a finding against that task. A low-tier task needs no test unless its behavior is not obvious.
3. **Code quality**: correctness, SOLID, error handling, security, performance, maintainability and test quality (behavioral, structure-insensitive, deterministic, specific).

### The review checklist

Read the diff for security patterns (D1), the static-analysis result (D2), context economy (D3), operational resilience (D4) and workflow determinism (D5). Record one entry for each dimension in `dimensionResults`. Set `passed` to `false` only when the dimension has a HIGH finding. A dimension with only MEDIUM or LOW findings gets `passed: true` and its `findingCount`.

Settlement runs the static analysis of each task, the integration suite and the optional pull-request validation at the tip, a security pattern scan and the check-mode invariants itself. The reviewer does not run them as gates, and it does not repeat their verdicts. It reports what it reads in the diff.

### Invariants: audit-mode judgment is YOURS

`reviewContext.invariantIds` lists all pinned invariants. `reviewContext.auditInvariantIds` lists the subset that requires your judgment. Settlement evaluates the check-mode invariants. If the capsule omits `auditInvariantIds`, treat the list as empty.

`invariantPolicy.unplannedRules` in the settlement contract lists the invariants that no planned file reaches. When the diff changes a file that the `paths` of one of them cover, that invariant applies. If it is an audit, answer it too. Settlement returns `AUDIT_EVIDENCE_REQUIRED` with the rubric when a blocking answer is missing.

**Answer every ID in `reviewContext.auditInvariantIds`.** For each one, read its statement, judge the diff against it, and:

- **Violated**: report a finding with `category` set to the invariant id, and `severity` from the severity of the invariant (`blocking` gives `HIGH`, `advisory` gives `MEDIUM`). For a `blocking` invariant, record `{ "passed": false, "findingCount": <n> }` under the invariant id in `dimensionResults`. For an `advisory` invariant, record `{ "passed": true, "findingCount": <n> }`, so the MEDIUM finding is counted but does not block.
- **Satisfied**: record `{ "passed": true, "findingCount": 0 }` under the invariant id, so the id is visibly accounted for.

These answers go in the `dimensionResults` of the `critic` claim that you give to `settle`. Settlement gives `NEEDS_FIXES` for a claim that marks a dimension as failed, whatever its counts.

Supply both dimension results and the exact evidence for each applicable blocking audit. Missing audit evidence stops settlement before verification.
