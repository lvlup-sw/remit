#!/usr/bin/env bash
#
# Builds and publishes the Remit website on the protected remit-deploy
# Buildkite pipeline. lvlup-sw/.github provisions that pipeline
# (ci/workloads/deploy_ops.py). It runs .buildkite/deploy.yml only from a
# verified commit on main, and only that pipeline can read the Cloudflare token.
#
# Usage: scripts/ci/deploy-website.sh <build|publish|verify>
#
#   build    Install from the lockfile, check the public signed CLI install,
#            build docs/dist, check the Worker bundle with `cf deploy --dry-run`,
#            and upload docs/dist as a build artifact.
#   publish  Download that artifact and deploy it with the pinned cf.
#   verify   Check the public pages and the served installer bytes.
#
# cf is pinned in package.json and package-lock.json. The IaC policy in
# lvlup-sw/.github (ci/iac/policy.json) checks that pin.
set -euo pipefail

stage="${1:-}"
artifact=website-dist.tar.gz
site=https://remit.lvlup.software

install() {
  npm ci --ignore-scripts --no-audit --no-fund
}

case "$stage" in
  build)
    install
    target=$(mktemp -d)
    REMIT_INSTALL_DIR="$target" bash tools/release/get-remit.sh --cli-only
    "$target/remit" --version
    ASTRO_TELEMETRY_DISABLED=1 REMIT_SITE_RELEASE=verified npm run docs:build
    (cd docs && ../node_modules/.bin/cf deploy ./dist --mode production --dry-run)
    tar -czf "$artifact" -C docs dist
    buildkite-agent artifact upload "$artifact"
    ;;
  publish)
    install
    buildkite-agent artifact download "$artifact" .
    rm -rf docs/dist
    tar -xzf "$artifact" -C docs
    : "${CLOUDFLARE_API_TOKEN:?the remit-deploy secret REMIT_CLOUDFLARE_API_TOKEN is not readable}"
    (cd docs && ../node_modules/.bin/cf deploy ./dist --mode production --tag "${BUILDKITE_COMMIT:?}")
    ;;
  verify)
    scratch=$(mktemp -d)
    fetch() {
      curl --fail --silent --show-error --retry 4 --retry-all-errors --max-time 15 "$site/$1"
    }
    fetch "" > "$scratch/home.html"
    fetch "docs/" > "$scratch/docs.html"
    grep -Fq "Star on GitHub" "$scratch/home.html"
    grep -Fq "Star on GitHub" "$scratch/docs.html"
    for ext in sh ps1; do
      fetch "get-remit.$ext" | cmp "tools/release/get-remit.$ext" -
    done
    {
      echo '### GitHub repository stars'
      echo '```json'
      node tools/release/report-site-stars.mjs
      echo '```'
    } | buildkite-agent annotate --style info --context website-stars
    ;;
  *)
    echo "usage: scripts/ci/deploy-website.sh <build|publish|verify>" >&2
    exit 2
    ;;
esac
