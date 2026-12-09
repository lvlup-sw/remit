#!/usr/bin/env bash
# Runs the Buildkite pull request steps of Remit locally. It reads the same
# .buildkite/pipeline.yml, merges onto the same base, and runs each step in
# its own CI image with no secrets, so it checks what the PR build checks.
#
# Usage: tools/local-ci/local.sh [options]
#   --list               print the steps that if_changed selects, and stop
#   --step KEY           run one step by key (repeatable); ignores if_changed
#   --all                run every step; ignores if_changed
#   --trunk              read the pipeline from the base (the gate today), not the branch
#   --base REF           merge onto REF (default: origin/main, fetched first)
#   --no-fetch           do not fetch the base first
#   --worktree           include uncommitted changes to tracked files
#   --no-secret-scan     skip the mandatory trufflehog scan that CI runs first
#   --no-limits          do not cap CPU and memory to the queue of the step
#   --keep               keep the merge worktree after the run
#   --no-pull            use the images that are present; do not pull
#   --docker-cli PATH    a Linux docker client to mount into images that have none
#   -h, --help           show this help
#
# The steps, in the order of PR admission:
#   1. merge HEAD onto the base with --no-ff, so HEAD^1 is the base and HEAD^2
#      the branch. This is the refs/pull/N/merge commit that pr-lane.sh reads;
#   2. write the changed files (base..merge) and parse the pipeline with
#      buildkite-agent pipeline upload --dry-run --changed-files-path when
#      buildkite-agent 3.115 or later is installed, else with
#      tools/local-ci/pipeline.mjs;
#   3. check the parsed pipeline against ci/policy.json of lvlup-sw/.github when
#      the image holds /opt/pilot/ci/workloads/pipeline_policy.py, or when
#      REMIT_CONTROL_CHECKOUT names a lvlup-sw/.github checkout;
#   4. run the secret scan, then each selected step in file order, in the image
#      of the step, with only CI=true, BUILDKITE=true, the commit and refspec of
#      the tested merge, the env of the step, host networking, and the CPU and
#      memory of the queue. The PR number comes from gh, else it is 1.
#
# Soft-fail steps fail the local run too. Artifacts go to ci-out/local/<key>/.
# Needs docker or podman, git, jq and node. The fallback parser needs the
# yaml package from npm ci. Adapted from scripts/ci/local.sh in lvlup-sw/bifrost.
set -euo pipefail
shopt -s inherit_errexit

usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; }
die() { echo "error: $*" >&2; exit 1; }
note() { echo "--- $*" >&2; }

list=false run_all=false trunk=false fetch=true worktree=false secret_scan=true limits=true keep=false pull=true
base_ref=origin/main docker_cli=${REMIT_LOCAL_DOCKER_CLI:-}
keys=()
while (( $# )); do
  case "$1" in
    --list) list=true ;;
    --step) [[ $# -ge 2 ]] || die '--step needs a key'; keys+=("$2"); shift ;;
    --all) run_all=true ;;
    --trunk) trunk=true ;;
    --base) [[ $# -ge 2 ]] || die '--base needs a ref'; base_ref=$2; shift ;;
    --no-fetch) fetch=false ;;
    --worktree) worktree=true ;;
    --no-secret-scan) secret_scan=false ;;
    --no-limits) limits=false ;;
    --keep) keep=true ;;
    --no-pull) pull=false ;;
    --docker-cli) [[ $# -ge 2 ]] || die '--docker-cli needs a path'; docker_cli=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option $1" ;;
  esac
  shift
done

for tool in git jq node; do
  command -v "$tool" >/dev/null || die "$tool is required"
done
engine=${LOCAL_CI_ENGINE:-docker}
command -v "$engine" >/dev/null || die "$engine is required (set LOCAL_CI_ENGINE=podman to use podman)"
rootless=false
if [[ $("$engine" info --format '{{.Host.Security.Rootless}}' 2>/dev/null) == true ]]; then rootless=true; fi

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
common=$(cd "$(git -C "$root" rev-parse --git-common-dir)" && pwd)
cd "$root"

if [[ $fetch == true && $base_ref == origin/* ]]; then
  note "Fetching ${base_ref#origin/}"
  git fetch --quiet origin "${base_ref#origin/}"
fi
base=$(git rev-parse --verify "${base_ref}^{commit}")
head=$(git rev-parse HEAD)
table() { awk -F '\t' '{ for (i = 1; i <= NF; i++) { cell[NR, i] = $i; if (length($i) > w[i]) w[i] = length($i) } if (NF > nf) nf = NF }
  END { for (r = 1; r <= NR; r++) { line = ""; for (i = 1; i <= nf; i++) line = line sprintf(i < nf ? "%-" w[i] + 2 "s" : "%s", cell[r, i]); print line } }'; }
if [[ $worktree == true ]]; then
  stashed=$(git stash create 'local.sh: uncommitted changes')
  if [[ -n $stashed ]]; then head=$stashed; fi
elif [[ -n $(git status --porcelain --untracked-files=no) ]]; then
  note 'Uncommitted changes are not included; commit them or pass --worktree'
fi

state=${XDG_CACHE_HOME:-$HOME/.cache}/remit-ci/$(printf '%s' "$root" | cksum | cut -d ' ' -f1)
mkdir -p "$state"
merge="$state/merge"
out="$root/ci-out/local"
dry_run="$state/dry-run.json"
changed="$state/changed-files.txt"
plan="$state/plan.json"

if git merge-base --is-ancestor "$head" "$base"; then
  die "HEAD is already in ${base_ref}: nothing to test"
fi
git worktree remove --force "$merge" >/dev/null 2>&1 || rm -rf -- "$merge"
git worktree prune
git worktree add --quiet --detach "$merge" "$base"
current= watchdog=
cleanup() {
  local status=$?
  if [[ -n $watchdog ]]; then
    kill "$watchdog" 2>/dev/null || true
  fi
  rm -f "$state"/*.expired
  if [[ -n $current ]]; then
    "$engine" rm -f "$current" >/dev/null 2>&1 || true
  fi
  if [[ -d $merge && $list == false && $rootless == false ]]; then
    "$engine" run --rm --security-opt label=disable --entrypoint chown -v "$merge:$merge" -v "$common:$common" \
      "$image_for_chown" -R "$(id -u):$(id -g)" "$merge" "$common" >/dev/null 2>&1 || true
  fi
  if [[ $keep == false ]]; then
    git -C "$root" worktree remove --force "$merge" >/dev/null 2>&1 || rm -rf -- "$merge"
  fi
  exit "$status"
}
image_for_chown=
trap cleanup EXIT
trap 'exit 130' INT TERM
git -C "$merge" -c user.name=local-ci -c user.email=local-ci@localhost \
  merge --quiet --no-ff --no-edit -m 'Local tested merge' "$head" \
  || die "HEAD does not merge cleanly onto ${base_ref}; the PR build would fail the same way"
merge_sha=$(git -C "$merge" rev-parse HEAD)
pr_number=$(gh pr view --json number --jq .number 2>/dev/null || true)
[[ $pr_number =~ ^[1-9][0-9]*$ ]] || pr_number=1
git -C "$merge" diff --name-only "$base" "$merge_sha" >"$changed"
note "Tested merge $merge_sha: $(wc -l <"$changed" | tr -d ' ') changed files against $base_ref"

pipeline="$merge/.buildkite/pipeline.yml"
if [[ $trunk == true ]]; then
  pipeline="$state/trunk-pipeline.yml"
  git show "$base:.buildkite/pipeline.yml" >"$pipeline"
fi
agent_ok() {
  local version
  command -v buildkite-agent >/dev/null || return 1
  version=$(buildkite-agent --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1)
  [[ -n $version ]] || return 1
  [[ $(printf '%s\n3.115.0\n' "$version" | sort -V | head -n1) == 3.115.0 ]]
}
if agent_ok; then
  parser='buildkite-agent'
  (cd "$merge" && buildkite-agent pipeline upload --dry-run --format json --no-interpolation \
    --changed-files-path "$changed" "$pipeline") >"$dry_run"
else
  parser='pipeline.mjs (install buildkite-agent 3.115+ for the exact parser)'
  node "$here/pipeline.mjs" parse "$pipeline" --changed-files-path "$changed" >"$dry_run"
fi
plan_args=()
[[ $run_all == true ]] && plan_args+=(--all)
for key in "${keys[@]}"; do plan_args+=(--step "$key"); done
node "$here/pipeline.mjs" plan "$dry_run" "${plan_args[@]}" >"$plan"
note "Parsed $( [[ $trunk == true ]] && echo "the base's" || echo "the branch's" ) pipeline with $parser"

count=$(jq length "$plan")
if [[ $list == true ]]; then
  jq -r '.[] | [.key, (if .skip == "" then "run" else "skip" end), (.queue // "-"), .image] | @tsv' "$plan" | table
  exit 0
fi
image_for_chown=$(jq -r '.[0].image' "$plan")

policy_image=$image_for_chown
if [[ -n ${REMIT_CONTROL_CHECKOUT:-} ]]; then
  note "Checking the pipeline against $REMIT_CONTROL_CHECKOUT/ci/policy.json"
  (cd "$REMIT_CONTROL_CHECKOUT" && python3 -m ci.workloads.pipeline_policy "$dry_run" --source "$pipeline") \
    || die 'the pipeline breaks ci/policy.json; PR admission would refuse it'
elif "$engine" run --rm --entrypoint test "$policy_image" -f /opt/pilot/ci/workloads/pipeline_policy.py 2>/dev/null; then
  note 'Checking the pipeline against the policy baked into the image'
  "$engine" run --rm --security-opt label=disable -v "$state:$state:ro" -v "$merge:$merge:ro" --entrypoint python3 "$policy_image" \
    -m ci.workloads.pipeline_policy "$dry_run" --source "$pipeline" \
    || die 'the pipeline breaks ci/policy.json; PR admission would refuse it'
else
  note 'Policy check skipped: no /opt/pilot/ci/workloads/pipeline_policy.py in the image and no REMIT_CONTROL_CHECKOUT'
fi

socket=/var/run/docker.sock
if [[ $rootless == true && -S ${XDG_RUNTIME_DIR:-/nonexistent}/podman/podman.sock ]]; then
  socket=$XDG_RUNTIME_DIR/podman/podman.sock
fi
if [[ ${DOCKER_HOST:-} == unix://* ]]; then socket=${DOCKER_HOST#unix://}; fi
host_cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
declare -A has_cli=()
results=()
failed=0

run_in_image() {
  local name=$1 image=$2 minutes=$3 queue=$4 env_json=$5 script=$6 args=() cpus memory status
  if [[ -z ${has_cli[$image]+set} ]]; then
    if "$engine" run --rm --entrypoint sh "$image" -c 'command -v docker' >/dev/null 2>&1; then
      has_cli[$image]=yes
    else
      has_cli[$image]=no
    fi
  fi
  args=(--rm --name "$name" --network host --workdir "$merge" --security-opt label=disable
        -v "$merge:$merge" -v "$common:$common"
        -e CI=true -e BUILDKITE=true -e BUILDKITE_COMMIT="$merge_sha"
        -e BUILDKITE_REFSPEC="refs/pull/$pr_number/merge" -e BUILDKITE_PULL_REQUEST="$pr_number"
        -e GIT_CONFIG_COUNT=2
        -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*'
        -e GIT_CONFIG_KEY_1=url.https://github.com/.insteadOf -e GIT_CONFIG_VALUE_1=git@github.com:)
  if [[ -S $socket ]]; then
    args+=(-v "$socket:/var/run/docker.sock")
  fi
  if [[ -S $socket && ${has_cli[$image]} == no ]]; then
    local cli=${docker_cli:-$(command -v docker || true)}
    if [[ -n $cli ]] && head -c 4 "$cli" 2>/dev/null | grep -q $'\x7fELF'; then
      args+=(-v "$cli:/usr/local/bin/docker:ro")
    else
      note "$image has no docker client; steps that start containers need --docker-cli <linux docker binary>"
    fi
  fi
  if [[ $limits == true ]]; then
    case "$queue" in
      pr-large) cpus=4 memory=16g ;;
      *) cpus=2 memory=4g ;;
    esac
    (( cpus > host_cpus )) && cpus=$host_cpus
    args+=(--cpus "$cpus" --memory "$memory")
  fi
  while IFS= read -r pair; do
    args+=(-e "$pair")
  done < <(jq -r 'to_entries[] | "\(.key)=\(.value)"' <<<"$env_json")
  local expired="$state/$name.expired"
  watchdog=
  rm -f "$expired"
  current=$name
  "$engine" run "${args[@]}" --entrypoint bash "$image" -e -c "$script" &
  local job=$!
  if [[ -n $minutes && $minutes != null ]]; then
    (
      exec </dev/null >/dev/null 2>&1
      trap 'kill "$nap" 2>/dev/null; exit 0' TERM
      sleep "$(( minutes * 60 ))" &
      nap=$!
      wait "$nap" && touch "$expired" && "$engine" kill "$name"
    ) &
    watchdog=$!
  fi
  set +e
  wait "$job"
  status=$?
  set -e
  if [[ -n $watchdog ]]; then
    kill "$watchdog" 2>/dev/null || true
    wait "$watchdog" 2>/dev/null || true
    watchdog=
  fi
  current=
  if [[ -f $expired ]]; then
    rm -f "$expired"
    note "timed out after ${minutes} minutes"
    status=124
  fi
  return "$status"
}

digest_of() {
  "$engine" image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$1" 2>/dev/null || true
}

if [[ $secret_scan == true ]]; then
  note 'Secret scan (the mandatory lvlup-secret-scan suite)'
  if run_in_image "local-ci-secret-scan-$$" ghcr.io/lvlup-sw/ci-worker-validation:stable 10 pr-small '{}' \
       "trufflehog git file://. --since-commit $base --branch $merge_sha --results=verified --fail --no-update"; then
    results+=("passed	lvlup-secret-scan	$(digest_of ghcr.io/lvlup-sw/ci-worker-validation:stable)")
  else
    results+=("failed	lvlup-secret-scan	$(digest_of ghcr.io/lvlup-sw/ci-worker-validation:stable)")
    failed=1
  fi
fi

shopt -s globstar nullglob
for (( i = 0; i < count; i++ )); do
  step=$(jq -c ".[$i]" "$plan")
  key=$(jq -r .key <<<"$step")
  label=$(jq -r .label <<<"$step")
  skip=$(jq -r .skip <<<"$step")
  if [[ -n $skip ]]; then
    results+=("skipped	$key	$skip")
    continue
  fi
  image=$(jq -r .image <<<"$step")
  note "$label ($key) in $image"
  if [[ $pull == true ]]; then
    "$engine" pull --quiet "$image" >/dev/null || die "cannot pull $image"
  fi
  script=$(jq -r '.commands | join("\n")' <<<"$step")
  rm -rf -- "${out:?}/$key"
  if run_in_image "local-ci-$key-$$" "$image" "$(jq -r '.timeout // empty' <<<"$step")" \
       "$(jq -r '.queue // "pr-small"' <<<"$step")" "$(jq -c .env <<<"$step")" "$script"; then
    outcome=passed
  else
    outcome=failed
    failed=1
  fi
  results+=("$outcome	$key	$(digest_of "$image")")
  while IFS= read -r pattern; do
    for match in "$merge"/$pattern; do
      [[ -e $match ]] || continue
      relative=${match#"$merge"/}
      mkdir -p "$out/$key/$(dirname "$relative")"
      cp -R "$match" "$out/$key/$relative"
    done
  done < <(jq -r '.artifactPaths[]' <<<"$step")
done

echo
note "Results (tested merge $merge_sha)"
printf '%s\n' "${results[@]}" | table
exit "$failed"
