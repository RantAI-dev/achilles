#!/usr/bin/env bash
# Tests for scripts/ci-reuse-verdict.sh, the rule behind ci-required on a description-edit run: it
# may reuse only the newest full run on the same head, and only when that run's ci-required job
# concluded success. A stub gh on PATH replays canned API answers, in sequence when a case polls;
# no network. CI_REUSE_VERDICT names another script to test, which is how the mutation check shows
# that a loosened rule fails these cases.
#
#   tests/scripts/ci_reuse_verdict_test.sh      exit 0 when every case passes
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
verdict="${CI_REUSE_VERDICT:-$root/scripts/ci-reuse-verdict.sh}"
passed=0; failures=0

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
stubbin="$work/bin"; mkdir -p "$stubbin"
cat >"$stubbin/gh" <<'STUB'
#!/usr/bin/env bash
set -uo pipefail
endpoint="${2:-}"
case "$endpoint" in
  *"/actions/workflows/ci.yml/runs"*)
    counter="$STUB_DIR/runs.counter"
    n=0; [ -f "$counter" ] && n="$(cat "$counter")"
    n=$((n + 1)); printf '%s' "$n" >"$counter"
    total="$(find "$STUB_DIR/runs" -name 'runs_*.json' | wc -l)"; total=$((total))
    [ "$n" -gt "$total" ] && n="$total"
    cat "$STUB_DIR/runs/runs_$n.json"
    ;;
  *"/actions/runs/"*"/jobs"*)
    run_id="$(printf '%s' "$endpoint" | sed -E 's#.*/actions/runs/([0-9]+)/jobs.*#\1#')"
    if [ -f "$STUB_DIR/jobs_$run_id.json" ]; then cat "$STUB_DIR/jobs_$run_id.json"
    else cat "$STUB_DIR/jobs.json"; fi
    ;;
  *) echo "stub gh: unexpected endpoint: $endpoint" >&2; exit 1 ;;
esac
STUB
chmod +x "$stubbin/gh"

case_dir=""
reset_case() {
  case_dir="$work/case"; rm -rf "$case_dir"; mkdir -p "$case_dir/runs"
  export STUB_DIR="$case_dir"
  export PATH="$stubbin:$PATH"
  export REPO="owner/repo" HEAD_SHA="abc123head" HEAD_BRANCH="feat/shiny" PR_NUMBER="42" RUN_ID="999" PLAN=success
  export CI_REUSE_POLL_SECONDS=0 CI_REUSE_TIMEOUT_SECONDS=10
  unset CI_REUSE_EDIT_TITLE
}

# run_obj <id> <head sha> <event> <status> <conclusion or ""> <title> <created at> [head branch] [PR number or "empty"]
run_obj() {
  jq -n -c --argjson id "$1" --arg sha "$2" --arg event "$3" --arg status "$4" \
    --arg conclusion "$5" --arg title "$6" --arg created "$7" --arg branch "${8:-feat/shiny}" \
    --arg pr "${9:-42}" \
    '{id: $id, head_sha: $sha, head_branch: $branch, event: $event, status: $status,
      conclusion: (if $conclusion == "" then null else $conclusion end),
      display_title: $title, created_at: $created,
      pull_requests: (if $pr == "empty" then [] else [{number: ($pr | tonumber)}] end)}'
}

# add_runs: wrap the run objects on stdin as the next canned runs-list answer. It usually runs on
# the right of a pipe, in a subshell, so the sequence number comes from the files already written,
# never from a shell variable the subshell would lose.
add_runs() {
  local n
  n="$(find "$case_dir/runs" -name 'runs_*.json' | wc -l)"; n=$((n + 1))
  jq -s '{total_count: length, workflow_runs: .}' >"$case_dir/runs/runs_$n.json"
}

self_run() {
  run_obj 999 abc123head pull_request in_progress "" "ci (description edit)" "2026-01-02T00:00:00Z"
}

# set_jobs <ci-required conclusion>: the jobs answer for whichever run is asked, and
# set_jobs_for <run id> <conclusion> for one run only.
set_jobs() {
  jq -n --arg c "$1" '{total_count: 2, jobs: [
    {name: "plan", status: "completed", conclusion: "success"},
    {name: "ci-required", status: "completed", conclusion: $c}]}' >"$case_dir/jobs.json"
}
set_jobs_for() {
  jq -n --arg c "$2" '{total_count: 2, jobs: [
    {name: "plan", status: "completed", conclusion: "success"},
    {name: "ci-required", status: "completed", conclusion: $c}]}' >"$case_dir/jobs_$1.json"
}

expect() {
  local name="$1" want="$2" out rc
  out="$(bash "$verdict" 2>&1)"; rc=$?
  if [ "$rc" = "$want" ]; then
    passed=$((passed + 1))
  else
    failures=$((failures + 1))
    echo "FAIL [$name] expected exit $want, got $rc:"
    while IFS= read -r line; do echo "    $line"; done <<<"$out"
  fi
}

reset_case
{ self_run; run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a full run whose ci-required succeeded is reused" 0

reset_case
{ self_run; run_obj 100 abc123head pull_request completed failure "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs failure
expect "a full run whose ci-required failed is not reused" 1

reset_case
{ self_run; run_obj 100 abc123head pull_request completed cancelled "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs cancelled
expect "a full run whose ci-required was cancelled is not reused" 1

reset_case
{ self_run; run_obj 100 abc123head pull_request completed skipped "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs skipped
expect "a full run whose ci-required was skipped is not reused" 1

reset_case
{ self_run; } | add_runs
set_jobs success
expect "no full run for the head fails it" 1

reset_case
{ self_run; run_obj 998 abc123head pull_request completed success "ci (description edit)" "2026-01-01T12:00:00Z"; } | add_runs
set_jobs success
expect "only description-edit runs exist fails it" 1

# The older run is listed first and passed; the verdict must still be the newest run's.
reset_case
{ run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"
  run_obj 101 abc123head pull_request completed failure "ci: feat(web): shiny thing" "2026-01-01T01:00:00Z"
  self_run; } | add_runs
set_jobs_for 100 success; set_jobs_for 101 failure; set_jobs failure
expect "the newest full run failed while an older one passed fails it" 1

reset_case
{ self_run; run_obj 100 abc123head pull_request in_progress "" "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
{ self_run; run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a full run in progress then successful is waited for and reused" 0

reset_case
export PLAN=failure
{ self_run; run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "this run's plan failed fails it even when the full run passed" 1

reset_case
{ self_run; run_obj 100 other999sha pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a full run on another head is not reused" 1

reset_case
{ self_run; run_obj 100 abc123head push completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a push run on the same head is not reused" 1

# The newest full run fails after waiting; the older passed run must not be fallen back to.
reset_case
{ run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"
  run_obj 101 abc123head pull_request in_progress "" "ci: feat(web): shiny thing" "2026-01-01T01:00:00Z"
  self_run; } | add_runs
{ run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"
  run_obj 101 abc123head pull_request completed failure "ci: feat(web): shiny thing" "2026-01-01T01:00:00Z"
  self_run; } | add_runs
set_jobs_for 100 success; set_jobs_for 101 failure; set_jobs failure
expect "the newest full run fails after waiting, older passed run not reused" 1

reset_case
export CI_REUSE_TIMEOUT_SECONDS=1
{ self_run; run_obj 100 abc123head pull_request in_progress "" "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a full run still in progress at the timeout fails it" 1

# A PR titled "ci (description edit)" makes its full runs "ci: ci (description edit)" under the
# run-name in ci.yml; such a run is a full run, never an edit run to skip past.
reset_case
{ run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"
  run_obj 101 abc123head pull_request completed failure "ci: ci (description edit)" "2026-01-01T01:00:00Z"
  self_run; } | add_runs
set_jobs_for 100 success; set_jobs_for 101 failure; set_jobs failure
expect "a forged-title red full run newer than a green one fails the reuse" 1

reset_case
{ run_obj 100 abc123head pull_request completed failure "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"
  run_obj 101 abc123head pull_request completed success "ci: ci (description edit)" "2026-01-01T01:00:00Z"
  self_run; } | add_runs
set_jobs_for 100 failure; set_jobs_for 101 success; set_jobs success
expect "a forged-title green full run is still the newest full run" 0

reset_case
{ self_run; run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z" "feat/other-branch"; } | add_runs
set_jobs success
expect "a green run from another branch on the same SHA is not reused" 1

reset_case
{ self_run; run_obj 100 abc123head pull_request "in_between" "" "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a full run with an unknown status fails it" 1

# This run's own entry with a non-edit title and a green verdict: only the id filter excludes it.
reset_case
{ run_obj 999 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-02T00:00:00Z"; } | add_runs
set_jobs_for 999 success; set_jobs success
expect "this run's own id is excluded even without the edit title" 1

# The edit title is written in both ci.yml (run-name) and the script default; drift between them
# would silently stop excluding edit runs, so the two literals must stay equal.
title_from_script="$(sed -n 's/.*CI_REUSE_EDIT_TITLE:-\(.*\)}.*/\1/p' "$root/scripts/ci-reuse-verdict.sh" | head -n 1)"
run_name_line="$(grep '^run-name:' "$root/.github/workflows/ci.yml" || true)"
if [ -n "$title_from_script" ] && [[ "$run_name_line" == *"'$title_from_script'"* ]]; then
  passed=$((passed + 1))
else
  failures=$((failures + 1))
  echo "FAIL [edit title in ci.yml matches the script] script='$title_from_script' run-name='$run_name_line'"
fi

reset_case
{ self_run; run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z" "feat/shiny" "43"; } | add_runs
set_jobs success
expect "a green run of another PR on the same branch and SHA is not reused" 1

reset_case
{ self_run; run_obj 100 abc123head pull_request completed success "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z" "feat/shiny" "empty"; } | add_runs
set_jobs success
expect "a fork-style run with an empty pull_requests is still reused" 0

# The run's own conclusion must be success too, even when its ci-required job somehow is.
reset_case
{ self_run; run_obj 100 abc123head pull_request completed failure "ci: feat(web): shiny thing" "2026-01-01T00:00:00Z"; } | add_runs
set_jobs success
expect "a full run whose own conclusion is failure is not reused even if ci-required is green" 1

# The edit condition is written in run-name, the concurrency group, and the plan's REUSE env; the
# three must stay identical or those spots disagree on which runs are description edits.
edit_cond="github.event_name == 'pull_request' && github.event.action == 'edited' && !github.event.changes.base"
group_line="$(grep '^  group:' "$root/.github/workflows/ci.yml" || true)"
reuse_line="$(grep 'REUSE:' "$root/.github/workflows/ci.yml" || true)"
cond_spots=0
for line in "$run_name_line" "$group_line" "$reuse_line"; do
  case "$line" in *"$edit_cond"*) cond_spots=$((cond_spots + 1)) ;; esac
done
if [ "$cond_spots" -eq 3 ]; then
  passed=$((passed + 1))
else
  failures=$((failures + 1))
  echo "FAIL [edit condition identical in run-name, group, REUSE] matched in $cond_spots of 3 spots:"
  echo "    run-name: $run_name_line"
  echo "    group:    $group_line"
  echo "    REUSE:    $reuse_line"
fi

echo "ci_reuse_verdict_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
