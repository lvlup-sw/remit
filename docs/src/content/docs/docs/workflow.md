---
title: Verify a change
description: Run the agent-driven Remit workflow from design analysis to counterfactual settlement.
---

The CLI includes the workflow guides. Ask your agent to run `remit skills get decompose` and follow the instructions. Use `remit skills list` to see all available guides.

## 1. Analyze and approve

Give your agent an issue, mockup, or specification and ask it to prepare the design with Remit.

- `analyze-design` inspects nearby source files, existing tests, and prior settled decisions (in-scope files, 1-hop import neighbors, and semantic precedent).
- `decompose` surfaces only the open behavioral forks as concrete Option A / Option B trade-offs, writes the typed plan, and validates it with `validate-plan`.

Approve defaults, override specific choices, or delegate low-risk decisions to the builder. Your agent then calls `remit prepare` to compile an authoritative **capsule** split into independent Merkle task slices.

## 2. Build, preflight, and settle

Your agent moves directly into `execute-capsule`:

- Fresh builders read only their pinned task slice.
- Workers run `test-campaign` and preflight claims fail-closed with `verify-claim` before handoff.
- If a builder hits an unaddressed fork mid-build, it escalates just that slice via `propose-decision` while sibling task digests and verdicts stay intact.
- `remit settle` verifies each slice at the delivered Git revision — requiring checks to fail on base, pass on head, and fail again under counterfactual perturbation. A check that passes either way is flagged as `cannot-fail`, not `verified`.

## Query decisions and schemas from the CLI

```sh
remit design --files src/payments/webhooks.ts --json
remit design --history '<featureId>#<decisionId>' --json
remit describe prepare --json
remit describe settle --json
```
