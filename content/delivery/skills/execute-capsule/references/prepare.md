# Prepare an approved plan

Inspect `remit describe prepare --json` for the installed contract. Pass a request with `remit prepare --input <file> --json`. Use the absolute integration checkout as `repoRoot` and the checkout-relative typed record as `intent.designRef`. For a new workflow, use `mode: bootstrap`, the workflow type, and the integration branch as `baseRef`. Use `mode: compile` for an approved revision of an existing workflow.

Set `approval.designDigest` to the lowercase SHA-256 of the exact approved file bytes and `approval.decision` to `approved`. If the bytes change, get approval for the revised file. If `prepare` returns a verification profile or applicable invariant policy for approval, review its effective terms with the operator before passing its digest. Use the workflow's applicable depth for checks. Each depth uses the same typed format.

