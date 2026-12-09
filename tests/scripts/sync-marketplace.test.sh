#!/usr/bin/env bash
# The marketplace sync writes one remit source to both organization catalogs.
# The source names the plugin directory, the release tag and the commit of that tag.
# Check mode refuses a catalog with another path, and the sync refuses when the tag is absent.
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT

export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.invalid
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

release="$fixture/remit"
mkdir -p "$release/tools/release"
cp "$repo_root/tools/release/sync-marketplace.sh" "$release/tools/release/"
printf '%s\n' '{"version":"9.8.7"}' > "$release/package.json"
git -C "$release" init -q
git -C "$release" add -A
git -C "$release" commit -q -m release
sha=$(git -C "$release" rev-parse HEAD)

marketplace="$fixture/home/.claude/plugins/marketplaces/lvlup-sw"
mkdir -p "$marketplace/.claude-plugin" "$marketplace/.agents/plugins"
printf '%s\n' '{"plugins":[{"name":"other","source":{"source":"url","url":"https://example.invalid/o.git","ref":"v1.0.0"},"version":"1.0.0"},{"name":"remit","source":{"source":"url","url":"https://github.com/lvlup-sw/remit.git","ref":"v0.0.0"},"version":"0.0.0"}]}' > "$marketplace/.claude-plugin/marketplace.json"
printf '%s\n' '{"plugins":[{"name":"remit","source":{"source":"url","url":"https://github.com/lvlup-sw/remit.git","ref":"v0.0.0"}}]}' > "$marketplace/.agents/plugins/marketplace.json"
git -C "$marketplace" init -q
git -C "$marketplace" add -A
git -C "$marketplace" commit -q -m catalog

sync() { HOME="$fixture/home" bash "$release/tools/release/sync-marketplace.sh" "$@"; }
claude="$marketplace/.claude-plugin/marketplace.json"
codex="$marketplace/.agents/plugins/marketplace.json"

if sync --no-push 2> "$fixture/err"; then
  echo "The sync ran with no release tag" >&2
  exit 1
fi
grep -q 'tag v9.8.7 not found' "$fixture/err"

git -C "$release" tag -a v9.8.7 -m v9.8.7
cp "$codex" "$fixture/codex.json"
echo '{"plugins":[]}' > "$codex"
if sync --no-push 2> /dev/null; then
  echo "The sync accepted a catalog with no remit entry" >&2
  exit 1
fi
git -C "$marketplace" diff --exit-code -- .claude-plugin/marketplace.json > /dev/null
cp "$fixture/codex.json" "$codex"
if sync --check 2> /dev/null; then
  echo "Check mode accepted a stale catalog" >&2
  exit 1
fi
sync --no-push > /dev/null
sync --check > /dev/null

for catalog in .claude-plugin/marketplace.json .agents/plugins/marketplace.json; do
  jq -e --arg sha "$sha" '[.plugins[] | select(.name == "remit")][0].source ==
    {source: "git-subdir", url: "https://github.com/lvlup-sw/remit.git", path: "./plugin", ref: "v9.8.7", sha: $sha}' \
    "$marketplace/$catalog" > /dev/null
done
jq -e '.plugins[1].version == "9.8.7" and .plugins[0].source.ref == "v1.0.0"' "$marketplace/.claude-plugin/marketplace.json" > /dev/null
[[ "$(git -C "$marketplace" log -1 --format=%s)" == "chore: bump remit to 9.8.7 in marketplaces" ]]
sync --no-push > /dev/null
[[ "$(git -C "$marketplace" rev-list --count HEAD)" -eq 2 ]]

drift() {
  jq "$1" "$codex" > "$fixture/drift.json"
  cp "$fixture/drift.json" "$codex"
  if sync --check 2> /dev/null; then
    echo "Check mode accepted a Codex catalog after $1" >&2
    exit 1
  fi
  git -C "$marketplace" checkout -q -- .agents/plugins/marketplace.json
}
drift '.plugins[0].source.ref = "v0"'
drift '.plugins[0].source.sha = "0000000000000000000000000000000000000000"'
drift '.plugins[0].source.extra = "x"'
sync --check > /dev/null

jq '.plugins[1].source.path = "plugin"' "$claude" > "$fixture/drift.json"
cp "$fixture/drift.json" "$claude"
if sync --check 2> /dev/null; then
  echo "Check mode accepted a catalog with another plugin path" >&2
  exit 1
fi
echo "sync-marketplace: ok"
