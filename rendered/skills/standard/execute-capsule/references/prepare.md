# Prepare an approved plan

Inspect `remit describe prepare --json` for the installed contract. Use the absolute integration checkout as `repoRoot` and the checkout-relative typed record as `intent.designRef`. For a new workflow, use `mode: bootstrap`, the workflow type, and the integration branch as `baseRef`. Use `mode: compile` for an approved revision of an existing workflow.

Set `approval.designDigest` to the lowercase SHA-256 of the exact approved file bytes and `approval.decision` to `approved`. If the bytes change, get approval for the revised file. If `prepare` returns a verification profile or applicable invariant policy for approval, review its effective terms with the operator before passing its digest. Use the workflow's applicable depth for checks. Each depth uses the same typed format.


### Compile the capsule

For the first preparation of a new workflow, use the approved handoff from `@skills/decompose/SKILL.md`. The coordinator supplies `approvedFileSha256`, the bare lowercase SHA-256 hex of the entire approved file as raw bytes. Use the checkout-relative `designRef` and the selected depth. Write the request to a file, and pass the file with `--input`:

Review the exact check commands and options with the operator. If you have no approval for this profile, omit `verificationProfileDigest` on the first request. `VERIFICATION_APPROVAL_REQUIRED` returns the resolved profile and its digest without recording a capsule. Submit that digest only after the operator approves the profile. Use the same approval for later requests while the profile is unchanged. If repository or task rules apply, review the effective policy with the operator. Include the approved digest as `intent.approval.invariantPolicyDigest`.

```json
{
  "featureId": "add-email-validation",
  "repoRoot": "/project",
  "intent": {
    "mode": "bootstrap", "workflowType": "feature", "baseRef": "feat/add-email-validation",
    "designDepth": "standard", "designRef": "docs/specs/2026-02-28-add-email-validation.md",
    "approval": { "decision": "approved", "designDigest": "<approvedFileSha256>", "verificationProfileDigest": "<approvedVerificationProfileSha256>" }
  }
}
```

```bash
remit prepare --input prepare-request.json --json
```

For task knowledge, name invariants by catalog id and local decisions by id in the approved plan. For example, `adrRefs: ["ADR-4"]` binds `.remit/knowledge/ADR-4.md`. Each decision must be a UTF-8 file of at most 4,096 bytes. The task packet includes the decision text and the rationale for the requirements that the task implements.

An explicit flag wins over the same key of the file. For a short request, flags alone are correct: `--feature-id`, `--repo-root` and `--intent '<json>'`.

For refactor, supply `"workflowType": "refactor"`. The workflow block of the plan holds the track and the scope assessment. For a user workflow type, supply its registered type.

**Bootstrap retry:** save the original request file. To recover its receipt, or to repair the stream index after `STATE_SYNC_FAILED`, resend the identical saved bootstrap request, with its original approval and depth. The reply is the original receipt, even if the checkout has advanced since.

**Compile continuation:** use `"mode": "compile"` for a later design revision or a newly approved edit on an existing stream. Keep the approved depth and reference. After an edit, get approval for the new bytes of the whole file and use their digest as `approvedCurrentFileSha256`. A stream that has a typed plan takes a typed intent on every later prepare:

```json
{
  "featureId": "add-email-validation",
  "repoRoot": "/project",
  "intent": {
    "mode": "compile", "designDepth": "standard", "designRef": "docs/specs/2026-02-28-add-email-validation.md",
    "approval": { "decision": "approved", "designDigest": "<approvedCurrentFileSha256>", "verificationProfileDigest": "<approvedVerificationProfileSha256>" }
  }
}
```

`repoRoot` is required, and it is an absolute path. Pass the worktree where the integration branch is checked out. `prepare` reads the repository, the config and the invariant catalogs from that checkout. It pins the repository and the checkout in the capsule (`settlementContract.scope`), and the commit of `baseRef` for each task (`baseCommit`).

`prepare` records each new task in the same commit as its prepared record. Keep the receipt: `capsuleVersion` names the terms of every later settlement.

