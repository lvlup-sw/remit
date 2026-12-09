#!/usr/bin/env bash
# sync-versions.sh — propagate the `package.json` version to every derived call
# site. `package.json` is the single source of truth. Every other site is a
# mechanical projection of it.
#
# Sinks:
#   JSON:
#     .claude-plugin/plugin.json   .version
#                                  .metadata.compat.minBinaryVersion
#     plugin.json                  .version (Agent Plugins manifest)
#     .claude-plugin/marketplace.json  remit .source.ref and .version
#     .agents/plugins/marketplace.json remit .source.ref
#
# Modes:
#   default            patch every sink
#   --check            verify every sink matches; exit 1 on any drift
#
# Exit codes:
#   0   success (--check pass, or write completed)
#   1   drift detected in --check mode, or a write step failed
#   2   usage / missing-dependency error
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

if ! command -v jq &>/dev/null; then
  echo "Error: jq is required but not installed. Install with: sudo apt install jq (or brew install jq)" >&2
  exit 2
fi

# ─── Defaults ───────────────────────────────────────────────────────────────

PLUGIN_JSON="${REPO_ROOT}/.claude-plugin/plugin.json"
PACKAGE_JSON="${REPO_ROOT}/package.json"
PORTABLE_PLUGIN_JSON="${REPO_ROOT}/plugin.json"
CODEX_PLUGIN_JSON="${REPO_ROOT}/.codex-plugin/plugin.json"
CLAUDE_CATALOG_JSON="${REPO_ROOT}/.claude-plugin/marketplace.json"
CODEX_CATALOG_JSON="${REPO_ROOT}/.agents/plugins/marketplace.json"
CHECK_MODE=false

require_arg() {
  if [[ $# -lt 2 || -z "${2:-}" ]]; then
    echo "Error: $1 requires a value" >&2
    exit 2
  fi
}

# ─── Args ───────────────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plugin-json)   require_arg "$1" "${2:-}"; PLUGIN_JSON="$2"; shift 2 ;;
    --package-json)  require_arg "$1" "${2:-}"; PACKAGE_JSON="$2"; shift 2 ;;
    --codex-plugin-json) require_arg "$1" "${2:-}"; CODEX_PLUGIN_JSON="$2"; shift 2 ;;
    --portable-plugin-json)   require_arg "$1" "${2:-}"; PORTABLE_PLUGIN_JSON="$2"; shift 2 ;;
    --claude-catalog-json) require_arg "$1" "${2:-}"; CLAUDE_CATALOG_JSON="$2"; shift 2 ;;
    --codex-catalog-json)  require_arg "$1" "${2:-}"; CODEX_CATALOG_JSON="$2"; shift 2 ;;
    --check) CHECK_MODE=true; shift ;;
    --help)
      cat <<HELP
Usage: sync-versions.sh [options] [--check]

Propagates the version from package.json (single source of truth) to every
derived manifest.

Options:
  --plugin-json    PATH    Override .claude-plugin/plugin.json
  --package-json   PATH    Override the source-of-truth package.json
  --codex-plugin-json PATH       Override the Codex plugin manifest
  --portable-plugin-json PATH    Override the root Agent Plugins manifest
  --claude-catalog-json PATH     Override the Claude Code plugin catalog
  --codex-catalog-json PATH      Override the Codex plugin catalog
  --check                  Verify all sinks; exit 1 on drift, do not modify.
  --help                   Show this message.

Exit codes:
  0  success    1  drift / write failure    2  usage / missing dependency
HELP
      exit 0 ;;
    *) echo "Error: Unknown argument '$1'" >&2; exit 2 ;;
  esac
done

VERSION=$(node -e "console.log(require(process.argv[1]).version)" "${PACKAGE_JSON}")

# ─── Check mode ─────────────────────────────────────────────────────────────

if [[ "$CHECK_MODE" == "true" ]]; then
  ERRORS=0

  PLUGIN_VER=$(jq -r '.version' "$PLUGIN_JSON")
  PLUGIN_MIN_VER=$(jq -r '.metadata.compat.minBinaryVersion // empty' "$PLUGIN_JSON")

  if [[ "$PLUGIN_VER" != "$VERSION" ]]; then
    echo "MISMATCH: plugin.json .version=${PLUGIN_VER}, expected=${VERSION}" >&2
    ERRORS=$((ERRORS + 1))
  fi
  # The minBinaryVersion field is optional — only check it if it exists, so
  # plugin manifests that omit it (no compat declaration) don't trip a false
  # drift report.
  if [[ -n "$PLUGIN_MIN_VER" && "$PLUGIN_MIN_VER" != "$VERSION" ]]; then
    echo "MISMATCH: plugin.json .metadata.compat.minBinaryVersion=${PLUGIN_MIN_VER}, expected=${VERSION}" >&2
    ERRORS=$((ERRORS + 1))
  fi
  for file in "$PORTABLE_PLUGIN_JSON" "$CODEX_PLUGIN_JSON"; do
    actual=$(jq -r '.version' "$file")
    if [[ "$actual" != "$VERSION" ]]; then
      echo "MISMATCH: $file version=$actual, expected=$VERSION" >&2
      ERRORS=$((ERRORS + 1))
    fi
  done

  for file in "$CLAUDE_CATALOG_JSON" "$CODEX_CATALOG_JSON"; do
    if ! jq -e --arg v "$VERSION" --arg claude "$CLAUDE_CATALOG_JSON" --arg path "$file" '
      [.plugins[] | select(.name == "remit")] | length == 1 and
        (.[0].source.ref == ("v" + $v)) and
        (.[0].source | .url == "https://github.com/lvlup-sw/remit.git" and
          ((.source == "url" and (keys | sort) == ["ref", "source", "url"]) or
           . == {source: "git-subdir", url: .url, path: (if $path == $claude then "plugin" else "./plugin" end), ref: .ref})) and
        ($path != $claude or .[0].version == $v)
    ' "$file" > /dev/null; then
      echo "MISMATCH: $file does not pin remit v$VERSION" >&2
      ERRORS=$((ERRORS + 1))
    fi
  done

  if [[ $ERRORS -gt 0 ]]; then
    echo "Version check failed: ${ERRORS} mismatch(es)" >&2
    exit 1
  fi
  echo "All versions in sync: ${VERSION}"
  exit 0
fi

# ─── Write mode ─────────────────────────────────────────────────────────────

# plugin.json: update both .version and .metadata.compat.minBinaryVersion in a
# single jq pass so the file is never half-written. The minBinaryVersion arm
# is gated on the field already existing — we don't introduce it where the
# manifest didn't declare a compat block.
jq --arg v "$VERSION" '
  .version = $v
  | if (.metadata? // {}) | has("compat") and (.compat | has("minBinaryVersion"))
    then .metadata.compat.minBinaryVersion = $v
    else .
    end
' "$PLUGIN_JSON" > "${PLUGIN_JSON}.tmp"
mv "${PLUGIN_JSON}.tmp" "$PLUGIN_JSON"

for file in "$PORTABLE_PLUGIN_JSON" "$CODEX_PLUGIN_JSON"; do
  jq --arg v "$VERSION" '.version = $v' "$file" > "${file}.tmp"
  mv "${file}.tmp" "$file"
done

# Each catalog names only the plugin/ package directory at the release tag, so an install
# sparse-checks-out that directory and never clones the repository or reads its package.json.
jq --arg v "$VERSION" '
  (.plugins[] | select(.name == "remit")) |= (.source = {
    source: "git-subdir", url: "https://github.com/lvlup-sw/remit.git", path: "plugin", ref: ("v" + $v)
  } | .version = $v)
' "$CLAUDE_CATALOG_JSON" > "${CLAUDE_CATALOG_JSON}.tmp"
mv "${CLAUDE_CATALOG_JSON}.tmp" "$CLAUDE_CATALOG_JSON"
jq --arg v "$VERSION" '
  (.plugins[] | select(.name == "remit")) |= (.source = {
    source: "git-subdir", url: "https://github.com/lvlup-sw/remit.git", path: "./plugin", ref: ("v" + $v)
  })
' "$CODEX_CATALOG_JSON" > "${CODEX_CATALOG_JSON}.tmp"
mv "${CODEX_CATALOG_JSON}.tmp" "$CODEX_CATALOG_JSON"

echo "Synced version ${VERSION} to:"
echo "  - ${PLUGIN_JSON#${REPO_ROOT}/} (.version, .metadata.compat.minBinaryVersion)"
echo "  - ${PORTABLE_PLUGIN_JSON#${REPO_ROOT}/} (.version)"
echo "  - ${CODEX_PLUGIN_JSON#${REPO_ROOT}/} (.version)"
echo "  - ${CLAUDE_CATALOG_JSON#${REPO_ROOT}/} (remit git-subdir .source at the tag, .version)"
echo "  - ${CODEX_CATALOG_JSON#${REPO_ROOT}/} (remit git-subdir .source at the tag)"
