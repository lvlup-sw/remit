# Provider handoff after settlement

## Idempotency

The coordinator runs this procedure with its own tools after the user requests a PR. Read open and closed requests for the exact branch pair. On GitHub use `gh pr list --head <head> --base <base> --state all`. A read that returns as many PRs as its `--limit` is a failed read until the coordinator pages through the remaining requests. Reuse an existing open request for the same work. Check CI status with your own tools: `gh pr checks <number>`.

## Follow-up

When the user requests an issue, the coordinator files the issue through its harness, outside governance. Follow-up on review and CI uses the provider. It makes no Remit call, and it records nothing in Remit.
