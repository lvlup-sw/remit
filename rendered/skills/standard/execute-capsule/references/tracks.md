# Built-in workflow stages

A fresh builder reads the track in its prepared capsule. The following rules apply when authoring or recovering an individual workflow.

## Debug

| Urgency | Known root cause | Track |
|---|---|---|
| `critical` or `high` | yes | hotfix |
| `critical` or `high` | no | thorough |
| `medium` or `low` | either | thorough |

Note the start time of the investigation. At 15 minutes, stop a hotfix investigation and switch to the thorough track if the root cause is still unclear. Create the task worktree with the pinned base, for example

```bash
git worktree add -b <task-branch> <task-path> <baseCommit>
```

Hotfix passes through `hotfix-implement`. Thorough passes through `debug-implement` and requires independent review of the integration tip.

## Refactor

| Scope | Polish | Overhaul |
|---|---|---|
| Files affected | 5 or fewer | More than 5 |
| Top-level modules affected | 1 | More than 1 |

A polish starts at `polish-implement`. An overhaul starts at `overhaul-delegate` and includes a documentation claim.

## Oneshot and discovery

Choose `workflowType` of `oneshot` for one bounded task. Do not use it for a task graph. The lifecycle is plan, implementing, synthesize when required, and completed. Pick `synthesisPolicy` before approval, either `always` or `never`. Prepare refuses `on-request`. Start with a failing test when the packet calls for test-first work. A discovery capsule carries the gathering and synthesizing document stages.

For all tracks the coordinator submits `remit settle` with the required claims. The settle that judges the boundary moves the workflow to `completed`.

### Single-task plan example

```json
{
  "version": 1,
  "workflow": { "synthesisPolicy": "never" },
  "requirements": ["DR-1"],
  "tasks": [ { "id": "T-01", "title": "Fix the README typo", "implements": ["DR-1"], "blockedBy": [], "files": ["README.md"], "testFiles": [], "riskTier": "low", "boundaryTouching": false, "testLayer": "unit", "acceptance": ["README.md holds no occurrence of 'recieve'."], "instructions": "Replace the misspelled word.", "parallelizable": false } ],
  "decisions": []
}
```
