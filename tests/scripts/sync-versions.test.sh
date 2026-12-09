#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT

printf '%s\n' '{"version":"9.8.7"}' > "$fixture/package.json"
printf '%s\n' '{"version":"0.0.0","metadata":{"compat":{"minBinaryVersion":"0.0.0"}}}' > "$fixture/plugin.json"
printf '%s\n' '{"version":"0.0.0"}' > "$fixture/portable-plugin.json"

cp "$fixture/portable-plugin.json" "$fixture/codex-plugin.json"
printf '%s\n' '{"plugins":[{"name":"other","source":{"ref":"v1.0.0"},"version":"1.0.0"},{"name":"remit","source":{"source":"url","ref":"v0.0.0"},"version":"0.0.0"}]}' > "$fixture/claude-catalog.json"
printf '%s\n' '{"plugins":[{"name":"remit","source":{"source":"url","ref":"v0.0.0"}}]}' > "$fixture/codex-catalog.json"

args=(
  --codex-plugin-json "$fixture/codex-plugin.json"
  --package-json "$fixture/package.json"
  --plugin-json "$fixture/plugin.json"
  --portable-plugin-json "$fixture/portable-plugin.json"
  --claude-catalog-json "$fixture/claude-catalog.json"
  --codex-catalog-json "$fixture/codex-catalog.json"
)

if "$repo_root/tools/release/sync-versions.sh" "${args[@]}" --check; then
  echo "Version check accepted stale manifests" >&2
  exit 1
fi
"$repo_root/tools/release/sync-versions.sh" "${args[@]}"
"$repo_root/tools/release/sync-versions.sh" "${args[@]}" --check
jq -e '.version == "9.8.7" and .metadata.compat.minBinaryVersion == "9.8.7"' "$fixture/plugin.json" > /dev/null
for name in portable-plugin codex-plugin; do
  jq -e '.version == "9.8.7"' "$fixture/$name.json" > /dev/null
done
jq -e '.plugins[1].source == {source:"git-subdir",url:"https://github.com/lvlup-sw/remit.git",path:"./plugin",ref:"v9.8.7"} and .plugins[1].version == "9.8.7" and .plugins[0].source.ref == "v1.0.0"' "$fixture/claude-catalog.json" > /dev/null
jq -e '.plugins[0].source == {source:"git-subdir",url:"https://github.com/lvlup-sw/remit.git",path:"./plugin",ref:"v9.8.7"} and (.plugins[0] | has("version") | not)' "$fixture/codex-catalog.json" > /dev/null
# A git-subdir source that names another directory fails check mode.
jq '.plugins[1].source.path = "./missing"' "$fixture/claude-catalog.json" > "$fixture/drift.json"
cp "$fixture/drift.json" "$fixture/claude-catalog.json"
if "$repo_root/tools/release/sync-versions.sh" "${args[@]}" --check; then
  echo "Version check accepted a git-subdir source with another path" >&2
  exit 1
fi
