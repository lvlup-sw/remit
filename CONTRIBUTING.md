# Contributing to Remit

For website, documentation and brand artwork changes, follow the [Remit design guide](DESIGN.md).

## Getting Started

```bash
git clone https://github.com/lvlup-sw/remit.git remit
cd remit
npm ci
npm run build
npx vitest run
```

## Building the binary locally

For contributors debugging the bootstrap script (`tools/release/get-remit.sh` /
`tools/release/get-remit.ps1`) or the compiled-binary install path end-to-end,
produce a local binary instead of waiting for a release build in CI:

```bash
npm run build:binary                                # cross-compiles all 5 targets
bun run tools/release/build-binary.ts                     # host-platform binary only
bun run tools/release/build-binary.ts --target linux-x64  # single named target
```

The resulting artifacts land in `dist/bin/` as `remit-<os>-<arch>` (plus
`.exe` on Windows). Verify with:

```bash
dist/bin/remit-<os>-<arch> --version
```

The cross-compile target matrix and Bun `--compile` flags live in
[`tools/release/build-binary.ts`](tools/release/build-binary.ts). This is the same script
the release workflow invokes, so a local `build:binary` reproduces what the
bootstrap script will ultimately download from GitHub Releases — handy when
you need to iterate on bootstrap behavior without pushing tags.

## Branch Naming

Use these prefixes for branch names:

- `feat/` — new features
- `fix/` — bug fixes
- `refactor/` — code restructuring without behavior changes
- `chore/` — maintenance, tooling, CI, dependencies

## PR Process

1. Create a feature branch from `main` using the naming conventions above.
2. Write tests first (TDD) — under the appropriate tier in `tests/`.
3. Implement your changes.
4. Ensure all tests pass: `npx vitest run`
5. Ensure types check: `npm run typecheck`
6. If your change touches skills, run `npm run build:skills` and commit both source and generated tree. Verify with `npm run render:guard`.
7. Open a PR against `main`.

## Editing skills

The three shipped skills live under `content/design/skills/decompose/`,
`content/delivery/skills/execute-capsule/`, and `content/review/skills/test-campaign/`.
Shared references live in `content/_shared/`. Edit the source and regenerate `rendered/`.

To add or change a skill:

1. Edit the `SKILL.md` (or anything under its `references/`).
2. Run `npm run build:skills` to regenerate the per-runtime variants.
3. Commit both the source and the regenerated `rendered/` tree.

The Buildkite pull request check and each push to `main` run `render:guard`. The check fails
if `rendered/` is out of sync with `content/`. That catches forgotten rebuilds and stale direct
edits in one shot.

The placeholder vocabulary, how to add a runtime, and the structural-override
escape hatch are documented in `content/README.md` and in the renderer's own
module headers under `src/install/build-skills/`. The longer authoring guide
moved to the `lvlup-sw/docs` repository (`npm run docs:mount` to read it here).

## Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/) format:

- `feat:` — new feature
- `fix:` — bug fix
- `refactor:` — code restructuring
- `chore:` — maintenance tasks
- `docs:` — documentation changes

Example: `feat: add workflow status command`

## Remit Workflow

Use `decompose` to record decisions and get approval for the typed plan.
Use `execute-capsule` to prepare the capsule, hand each worker its pinned task,
land the work, and settle the claims. When a task has an approved decision
check, follow the approved-check instructions in `test-campaign`.

## Code Style

- **ESM** — `"type": "module"` with NodeNext resolution
- **Strict TypeScript** — `strict: true`, no `any`, use `unknown` with type guards
- **Tests** — `*.test.ts` in the appropriate tier under `tests/`
- **Vitest** — `import { describe, it, expect, vi } from 'vitest'`
- **Node >= 20**
