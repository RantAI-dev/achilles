#!/usr/bin/env bash
# The verdict of ci-required for a description-edit run (.github/workflows/ci.yml): a pull request
# edit with no base change reuses the verdict of the newest full run on the same head instead of
# re-running every part. This passes only when this run's plan job succeeded (so the guards on the
# edited body ran) AND that full run completed with its ci-required job concluding success. Every
# other state fails closed, so an edit after a red run can never turn ci-required green.
#
#   env PLAN=<plan result> REPO=<owner/repo> HEAD_SHA=<sha> HEAD_BRANCH=<PR head ref> \
#       PR_NUMBER=<this PR's number> RUN_ID=<this run's id> scripts/ci-reuse-verdict.sh
#
# CI_REUSE_POLL_SECONDS (default 30) and CI_REUSE_TIMEOUT_SECONDS (default 2700, 45 minutes) bound
# the wait for a full run that is still queued or in progress. CI_REUSE_EDIT_TITLE overrides the
# run-name that marks a description-edit run (ci.yml sets it; keep the two in step).
#
# API fields used (docs.github.com/rest/actions/workflow-runs and .../workflow-jobs): a run's
# id, display_title, head_sha, head_branch, pull_requests, event, status, conclusion and created_at, from
# GET repos/{repo}/actions/workflows/ci.yml/runs; a job's name, status and conclusion, from
# GET repos/{repo}/actions/runs/{run_id}/jobs. gh reads its token from GH_TOKEN or GITHUB_TOKEN.
set -uo pipefail

edit_title="${CI_REUSE_EDIT_TITLE:-ci (description edit)}"
poll_seconds="${CI_REUSE_POLL_SECONDS:-30}"
timeout_seconds="${CI_REUSE_TIMEOUT_SECONDS:-2700}"
guidance="push a commit, or close and reopen the PR, to run the full CI, or re-run this job after the full run is green"

fail() {
  echo "ci-reuse-verdict: $*"
  echo "ci-reuse-verdict: FAIL - $guidance"
  exit 1
}

case "$poll_seconds" in
  ''|*[!0-9]*) echo "ci-reuse-verdict: CI_REUSE_POLL_SECONDS is not a number: $poll_seconds" >&2; exit 2 ;;
esac
case "$timeout_seconds" in
  ''|*[!0-9]*) echo "ci-reuse-verdict: CI_REUSE_TIMEOUT_SECONDS is not a number: $timeout_seconds" >&2; exit 2 ;;
esac
plan_result="${PLAN:-}"; repo="${REPO:-}"; head_sha="${HEAD_SHA:-}"; head_branch="${HEAD_BRANCH:-}"; pr_number="${PR_NUMBER:-}"; this_run_id="${RUN_ID:-}"
for var in PLAN REPO HEAD_SHA HEAD_BRANCH PR_NUMBER RUN_ID; do
  if [ -z "${!var:-}" ]; then
    echo "ci-reuse-verdict: $var is not set" >&2
    exit 2
  fi
done
case "$this_run_id" in
  ''|*[!0-9]*) echo "ci-reuse-verdict: RUN_ID is not a number: $this_run_id" >&2; exit 2 ;;
esac
case "$pr_number" in
  ''|*[!0-9]*) echo "ci-reuse-verdict: PR_NUMBER is not a number: $pr_number" >&2; exit 2 ;;
esac

[ "$plan_result" = success ] \
  || fail "the plan job of this run did not succeed (result: $plan_result), so the edited body was not guarded"

deadline=$(( $(date +%s) + timeout_seconds ))
while :; do
  runs_json="$(gh api "repos/$repo/actions/workflows/ci.yml/runs?event=pull_request&head_sha=$head_sha&per_page=100")" \
    || fail "could not list workflow runs for this workflow with gh api"
  # The newest full run on this head: pull_request events only, tied to this PR (a run naming
  # another PR is out; an empty pull_requests, as on fork PRs, falls back to branch + SHA + event),
  # this run and other description-edit runs excluded, ordered by creation and id so list order
  # cannot matter.
  candidate="$(jq -r --arg sha "$head_sha" --arg branch "$head_branch" --argjson pr "$pr_number" --arg this "$this_run_id" --arg title "$edit_title" '
    (.workflow_runs // [])
    | map(select(.event == "pull_request" and .head_sha == $sha and .head_branch == $branch
                 and ((.pull_requests // []) | length == 0 or (map(.number) | index($pr) != null))
                 and (.id | tostring) != $this and .display_title != $title))
    | sort_by(.created_at, .id) | reverse | first
    | if . == null then empty
      else "\(.id)\t\(.status)\t\(.conclusion // "")" end' <<<"$runs_json")" \
    || fail "the workflow runs list was not the JSON the API documents"
  [ -n "$candidate" ] \
    || fail "no full run of this workflow exists for head $head_sha"

  IFS="$(printf '\t')" read -r run_id run_status run_conclusion <<<"$candidate"
  case "$run_status" in
    queued|in_progress|waiting|pending|requested)
      if [ "$(date +%s)" -ge "$deadline" ]; then
        fail "the newest full run $run_id for head $head_sha is still $run_status after ${timeout_seconds}s"
      fi
      echo "ci-reuse-verdict: full run $run_id is $run_status; waiting ${poll_seconds}s"
      sleep "$poll_seconds"
      ;;
    completed)
      [ "$run_conclusion" = success ] \
        || fail "the newest full run $run_id for head $head_sha completed with run conclusion ${run_conclusion:-none}, not success"
      jobs_json="$(gh api "repos/$repo/actions/runs/$run_id/jobs?per_page=100")" \
        || fail "could not list the jobs of full run $run_id with gh api"
      job_conclusion="$(jq -r '[.jobs[]? | select(.name == "ci-required")] | first | .conclusion // ""' <<<"$jobs_json")" \
        || fail "the jobs list of full run $run_id was not the JSON the API documents"
      [ -n "$job_conclusion" ] \
        || fail "full run $run_id has no ci-required job to reuse"
      [ "$job_conclusion" = success ] \
        || fail "the newest full run $run_id for head $head_sha completed, but its ci-required job concluded $job_conclusion (run conclusion: ${run_conclusion:-none})"
      echo "ci-reuse-verdict: PASS (plan $plan_result; full run $run_id ci-required success)"
      exit 0
      ;;
    *)
      fail "the newest full run $run_id for head $head_sha has unexpected status '$run_status'"
      ;;
  esac
done
