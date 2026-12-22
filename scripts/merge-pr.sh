#!/usr/bin/env bash
#
# Guarded merge for pull requests into main.
#
# Usage: scripts/merge-pr.sh <pr-number>
#
# Behaviour:
#   1. Requires a numeric PR number.
#   2. Verifies the PR is open and targets `main`.
#   3. Waits for checks with `gh pr checks <pr> --watch` and aborts if any
#      check is failing or still pending.
#   4. Re-verifies the PR state, base and head commit, then confirms every
#      reported CI check passed.
#   5. Squash-merges the PR through GitHub (`gh pr merge`), deleting the
#      branch, and prints the merged SHA.
#
# This script never pushes to `main` directly; it only asks GitHub to merge an
# open pull request after CI is green.

set -euo pipefail

BASE_BRANCH="main"
USAGE="Usage: scripts/merge-pr.sh <pr-number>"

die() {
  echo "merge-pr: $*" >&2
  exit 1
}

usage() {
  echo "$USAGE"
}

if [[ $# -ne 1 ]]; then
  usage >&2
  exit 2
fi

case "$1" in
  -h | --help)
    usage
    exit 0
    ;;
esac

pr="$1"
if [[ ! "$pr" =~ ^[0-9]+$ ]]; then
  echo "merge-pr: PR number must be numeric, got: '$pr'" >&2
  usage >&2
  exit 2
fi

command -v gh >/dev/null 2>&1 || die "the GitHub CLI ('gh') is required"

# Read state, base branch and head commit of the PR in one API call.
read_pr_info() {
  gh pr view "$pr" --json state,baseRefName,headRefOid \
    --jq '[.state, .baseRefName, .headRefOid] | @tsv'
}

# 1. The PR must exist, be open, and target main.
pr_info="$(read_pr_info)" || die "could not read PR #$pr"
IFS=$'\t' read -r state base head_sha <<<"$pr_info"

[[ "$state" == "OPEN" ]] || die "PR #$pr is not open (state: $state); refusing to merge"
[[ "$base" == "$BASE_BRANCH" ]] || die "PR #$pr targets '$base', not '$BASE_BRANCH'; refusing to merge"

# 2. Wait for CI. `gh pr checks --watch` blocks while checks are pending and
#    exits non-zero if any check fails, is cancelled, or no checks exist.
set +e
gh pr checks "$pr" --watch
checks_rc=$?
set -e
if [[ $checks_rc -ne 0 ]]; then
  die "CI checks for PR #$pr are failing or pending (gh pr checks exit $checks_rc); aborting merge"
fi

# 3. Re-check the PR after waiting: it must still be open, still target main,
#    and its head must not have moved since the checks started.
pr_info="$(read_pr_info)" || die "could not re-read PR #$pr after checks"
IFS=$'\t' read -r state base head_after <<<"$pr_info"

[[ "$state" == "OPEN" ]] || die "PR #$pr is no longer open (state: $state); refusing to merge"
[[ "$base" == "$BASE_BRANCH" ]] || die "PR #$pr no longer targets '$BASE_BRANCH' (base: $base); refusing to merge"
[[ "$head_after" == "$head_sha" ]] || die "PR #$pr head changed while checks were running ($head_sha -> $head_after); aborting merge"

# 4. Confirm every reported check completed successfully: no failing, pending,
#    skipped, cancelled or missing checks. `gh pr checks --watch` exiting 0 is
#    necessary but we also require at least one passing check on the PR head.
rollup="$(gh pr view "$pr" --json statusCheckRollup --jq '
  (.statusCheckRollup // [])[] |
  if .__typename == "CheckRun" then
    "\(.name // "(unnamed check)")\t\(.status // "UNKNOWN")\t\(.conclusion // "PENDING")"
  else
    "\(.context // "(unnamed status)")\t\(if .state == "SUCCESS" then "COMPLETED" else "UNKNOWN" end)\t\(.state // "PENDING")"
  end
')" || die "could not read CI checks for PR #$pr"

if [[ -z "$rollup" ]]; then
  die "PR #$pr has no reported checks; refusing to merge without green CI"
fi

non_passing=""
passed=0
while IFS=$'\t' read -r name status conclusion; do
  [[ -n "$name" ]] || continue
  if [[ "$status" == "COMPLETED" && "$conclusion" == "SUCCESS" ]]; then
    passed=$((passed + 1))
  else
    non_passing+="${name} (${status}/${conclusion})"$'\n'
  fi
done <<<"$rollup"

if [[ -n "$non_passing" ]]; then
  die "PR #$pr has non-passing checks; aborting merge:
$non_passing"
fi
[[ $passed -gt 0 ]] || die "PR #$pr has no passing checks; refusing to merge"

echo "merge-pr: all $passed check(s) passed for PR #$pr (head $head_sha)"

# 5. Squash-merge through GitHub only. Never push to main directly.
set +e
gh pr merge "$pr" --squash --delete-branch --match-head-commit "$head_sha"
merge_rc=$?
set -e
if [[ $merge_rc -ne 0 ]]; then
  state_after="$(gh pr view "$pr" --json state --jq '.state' 2>/dev/null || echo UNKNOWN)"
  if [[ "$state_after" != "MERGED" ]]; then
    die "gh pr merge failed for PR #$pr (exit $merge_rc, state: $state_after)"
  fi
  echo "merge-pr: warning: gh pr merge exited $merge_rc after PR #$pr was merged; continuing" >&2
fi

# 6. Print the merged SHA (the squash merge commit on main).
merged_sha="$(gh pr view "$pr" --json state,mergeCommit --jq '
  select(.state == "MERGED") | .mergeCommit.oid // empty
')" || merged_sha=""

if [[ -z "$merged_sha" ]]; then
  die "PR #$pr merged but the merged SHA could not be read; check the PR on GitHub"
fi

echo "merge-pr: merged PR #$pr into $BASE_BRANCH via squash"
echo "merge-pr: merged SHA: $merged_sha"
