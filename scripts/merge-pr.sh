#!/usr/bin/env bash
#
# Guarded merge for pull requests into main.
#
# Usage: scripts/merge-pr.sh <pr-number>
#
# Behaviour:
#   1. Requires a numeric PR number.
#   2. Verifies the PR is open and targets `main`.
#   3. Waits for checks on the PR head commit and aborts if any check is
#      failing, cancelled, skipped, or still pending.
#   4. Re-verifies the PR state, base and head commit, then confirms every
#      reported check passed.
#   5. Squash-merges the PR through GitHub (`gh pr merge`), deleting the
#      branch, and prints the merged SHA.
#
# Check source: the `slimlight-agent` token has no `Checks: Read` permission,
# so `gh pr checks` / `statusCheckRollup` return HTTP 403. The token can read
# GitHub Actions workflow runs/jobs and commit statuses, so this script reads
# those directly. Both are "reported checks" for this repo (CI is the only
# check producer). It still fails closed: any non-successful, skipped,
# cancelled, pending or missing check, or a read error, aborts the merge.
#
# Optional environment overrides (seconds):
#   MERGE_PR_POLL_SECONDS     poll interval while checks are pending (default 10)
#   MERGE_PR_TIMEOUT_SECONDS  max wait for checks to appear/pass (default 1800)
#
# This script never pushes to `main` directly; it only asks GitHub to merge an
# open pull request after CI is green.

set -euo pipefail

BASE_BRANCH="main"
USAGE="Usage: scripts/merge-pr.sh <pr-number>"
POLL_SECONDS_RAW="${MERGE_PR_POLL_SECONDS:-10}"
TIMEOUT_SECONDS_RAW="${MERGE_PR_TIMEOUT_SECONDS:-1800}"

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

[[ "$POLL_SECONDS_RAW" =~ ^[0-9]+$ ]] || die "MERGE_PR_POLL_SECONDS must be a non-negative integer, got: '$POLL_SECONDS_RAW'"
[[ "$TIMEOUT_SECONDS_RAW" =~ ^[0-9]+$ ]] || die "MERGE_PR_TIMEOUT_SECONDS must be a non-negative integer, got: '$TIMEOUT_SECONDS_RAW'"
poll_seconds=$((10#$POLL_SECONDS_RAW))
timeout_seconds=$((10#$TIMEOUT_SECONDS_RAW))

command -v gh >/dev/null 2>&1 || die "the GitHub CLI ('gh') is required"

# Read state, base branch and head commit of the PR in one API call.
read_pr_info() {
  gh pr view "$pr" --json state,baseRefName,headRefOid \
    --jq '[.state, .baseRefName, .headRefOid] | @tsv'
}

repo="$(gh repo view --json nameWithOwner --jq '.nameWithOwner')" || die "could not resolve the GitHub repository"
[[ -n "$repo" ]] || die "could not resolve the GitHub repository"

# Evaluate every reported check on a commit. Sets:
#   CHECKS_STATE   green | pending | failing
#   CHECKS_PASSED  number of completed, successful jobs/statuses
#   CHECKS_DETAIL  human-readable reason(s), newline separated
# Returns 0 when evaluation completed (even if red/pending); returns 2 when
# GitHub could not be read (caller must abort — fail closed).
evaluate_checks() {
  local sha="$1"
  CHECKS_STATE="pending"
  CHECKS_PASSED=0
  CHECKS_DETAIL=""

  local fail_lines="" pending_lines=""
  local runs
  runs="$(gh api --paginate "repos/$repo/actions/runs?head_sha=$sha&per_page=100" --jq '
    .workflow_runs[]? | [.id, .name, .event, .status, (.conclusion // ""), (.head_sha // ""), ((.run_attempt // 0) | tostring)] | @tsv
  ')" || { CHECKS_DETAIL="could not read GitHub Actions runs for $sha"; return 2; }

  local run_id run_name run_event run_status run_conclusion run_sha run_attempt
  local saw_run=0
  while IFS=$'\t' read -r run_id run_name run_event run_status run_conclusion run_sha run_attempt; do
    [[ -n "${run_id:-}" ]] || continue
    [[ "$run_sha" == "$sha" ]] || continue
    saw_run=1
    local run_label="run '$run_name' (#$run_id, event=$run_event, attempt=$run_attempt)"

    if [[ "$run_status" != "completed" ]]; then
      pending_lines+="$run_label is $run_status"$'\n'
    elif [[ "$run_conclusion" != "success" ]]; then
      fail_lines+="$run_label concluded ${run_conclusion:-none}"$'\n'
    fi

    local jobs
    jobs="$(gh api --paginate "repos/$repo/actions/runs/$run_id/jobs?per_page=100" --jq '
      .jobs[]? | [.id, .name, .status, (.conclusion // "")] | @tsv
    ')" || { CHECKS_DETAIL="could not read jobs for GitHub Actions run $run_id"; return 2; }

    local job_id job_name job_status job_conclusion
    local job_count=0
    while IFS=$'\t' read -r job_id job_name job_status job_conclusion; do
      [[ -n "${job_id:-}" ]] || continue
      job_count=$((job_count + 1))
      if [[ "$job_status" != "completed" ]]; then
        pending_lines+="  job '$job_name' in $run_label is $job_status"$'\n'
      elif [[ "$job_conclusion" != "success" ]]; then
        fail_lines+="  job '$job_name' in $run_label concluded ${job_conclusion:-none}"$'\n'
      else
        CHECKS_PASSED=$((CHECKS_PASSED + 1))
      fi
    done <<<"$jobs"

    if [[ "$run_status" == "completed" && "$job_count" -eq 0 ]]; then
      fail_lines+="$run_label completed with no jobs reported"$'\n'
    fi
  done <<<"$runs"

  local statuses
  statuses="$(gh api --paginate "repos/$repo/commits/$sha/status?per_page=100" --jq '
    .statuses[]? | [.context, .state] | @tsv
  ')" || { CHECKS_DETAIL="could not read commit statuses for $sha"; return 2; }

  local status_context status_state
  local saw_status=0
  while IFS=$'\t' read -r status_context status_state; do
    [[ -n "${status_context:-}" ]] || continue
    saw_status=1
    case "$status_state" in
      success)
        CHECKS_PASSED=$((CHECKS_PASSED + 1))
        ;;
      pending | expected)
        pending_lines+="commit status '$status_context' is $status_state"$'\n'
        ;;
      *)
        fail_lines+="commit status '$status_context' is ${status_state:-unknown}"$'\n'
        ;;
    esac
  done <<<"$statuses"

  if [[ $saw_run -eq 0 && $saw_status -eq 0 ]]; then
    pending_lines+="no workflow runs or commit statuses reported yet for $sha"$'\n'
  fi

  if [[ -n "$fail_lines" ]]; then
    CHECKS_STATE="failing"
    CHECKS_DETAIL="$fail_lines"
    return 0
  fi
  if [[ -n "$pending_lines" ]]; then
    CHECKS_STATE="pending"
    CHECKS_DETAIL="$pending_lines"
    return 0
  fi
  if [[ "$CHECKS_PASSED" -eq 0 ]]; then
    CHECKS_STATE="failing"
    CHECKS_DETAIL="no passing checks reported"$'\n'
    return 0
  fi

  CHECKS_STATE="green"
  CHECKS_DETAIL=""
  return 0
}

# 1. The PR must exist, be open, and target main.
pr_info="$(read_pr_info)" || die "could not read PR #$pr"
IFS=$'\t' read -r state base head_sha <<<"$pr_info"

[[ "$state" == "OPEN" ]] || die "PR #$pr is not open (state: $state); refusing to merge"
[[ "$base" == "$BASE_BRANCH" ]] || die "PR #$pr targets '$base', not '$BASE_BRANCH'; refusing to merge"
[[ -n "$head_sha" ]] || die "PR #$pr has no head commit; refusing to merge"

# 2. Wait for every reported check on the PR head commit. Any failing check
#    aborts immediately; pending checks are polled until the timeout.
SECONDS=0
while :; do
  evaluate_checks "$head_sha" || die "could not evaluate CI checks for PR #$pr: $CHECKS_DETAIL"
  case "$CHECKS_STATE" in
    green)
      break
      ;;
    failing)
      die "CI checks for PR #$pr are not green (head $head_sha); aborting merge:"$'\n'"$CHECKS_DETAIL"
      ;;
    pending)
      if (( SECONDS >= timeout_seconds )); then
        die "timed out after ${timeout_seconds}s waiting for CI checks for PR #$pr (head $head_sha); aborting merge:"$'\n'"$CHECKS_DETAIL"
      fi
      echo "merge-pr: waiting ${poll_seconds}s for CI on PR #$pr (head $head_sha):" >&2
      printf '%s' "$CHECKS_DETAIL" >&2
      sleep "$poll_seconds"
      ;;
    *)
      die "unexpected check evaluation state '$CHECKS_STATE' for PR #$pr; aborting merge"
      ;;
  esac
done

# 3. Re-check the PR after waiting: it must still be open, still target main,
#    and its head must not have moved since the checks started.
pr_info="$(read_pr_info)" || die "could not re-read PR #$pr after checks"
IFS=$'\t' read -r state base head_after <<<"$pr_info"

[[ "$state" == "OPEN" ]] || die "PR #$pr is no longer open (state: $state); refusing to merge"
[[ "$base" == "$BASE_BRANCH" ]] || die "PR #$pr no longer targets '$BASE_BRANCH' (base: $base); refusing to merge"
[[ "$head_after" == "$head_sha" ]] || die "PR #$pr head changed while checks were running ($head_sha -> $head_after); aborting merge"

# 4. Confirm every reported check completed successfully immediately before
#    merging (catches a check that changed or appeared while we re-read the PR).
evaluate_checks "$head_sha" || die "could not re-read CI checks for PR #$pr: $CHECKS_DETAIL"
if [[ "$CHECKS_STATE" == "failing" ]]; then
  die "CI checks for PR #$pr are not green (head $head_sha); aborting merge:"$'\n'"$CHECKS_DETAIL"
fi
[[ "$CHECKS_STATE" == "green" ]] || die "CI checks for PR #$pr became pending before merge; aborting merge:"$'\n'"$CHECKS_DETAIL"
[[ "$CHECKS_PASSED" -gt 0 ]] || die "PR #$pr has no passing checks; refusing to merge"

echo "merge-pr: all $CHECKS_PASSED check(s) passed for PR #$pr (head $head_sha)"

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
