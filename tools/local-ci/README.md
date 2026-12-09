# `tools/local-ci/` — the Buildkite PR steps on your machine

`local.sh` merges HEAD onto `origin/main`, as the PR build does. It reads
`.buildkite/pipeline.yml`, applies `if_changed`, and runs the secret scan and
each selected step in the CI image of that step. `pipeline.mjs` parses the
pipeline when `buildkite-agent` 3.115 or later is not installed.

## What belongs here

- The local runner and its parser.

## What does not

- What a suite runs. `tools/ci/pr-lane.mjs` and `tools/ci/pr-lane.json` own that.
- A script that a pipeline step runs. That goes in `scripts/ci/`.

## Why it is not in `tools/ci/`

A change under `tools/ci/` puts the PR lane in full mode. This runner does not
change what CI runs, so a change to it needs only the selected tests.
