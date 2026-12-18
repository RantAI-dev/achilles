#!/usr/bin/env bash
# Pins the ci-required wiring in .github/workflows/ci.yml: the verdict scripts are only as safe as
# the steps that run them, so a dropped guard step, a flipped if, or a missing env name must fail
# here even when every script test still passes. CI_YML names another workflow file to test, which
# is how the mutation check shows that a loosened step fails these cases.
#
#   tests/scripts/ci_wiring_test.sh      exit 0 when every case passes
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
yml="${CI_YML:-$root/.github/workflows/ci.yml}"
passed=0; failures=0

job="$(sed -n '/^  ci-required:/,$p' "$yml")"
blockfile="$(mktemp)"
trap 'rm -f "$blockfile"' EXIT
printf '%s\n' "$job" >"$blockfile"

# step_segment <step name>: that step's lines in the ci-required block, up to the next step.
step_segment() {
  local start end
  start="$(grep -nF -- "- name: $1" "$blockfile" | head -n 1 | cut -d: -f1)"
  [ -n "$start" ] || return 0
  end="$(awk -v s="$start" 'NR > s && /- name:/ {print NR; exit}' "$blockfile")"
  if [ -n "$end" ]; then sed -n "${start},$((end - 1))p" "$blockfile"
  else sed -n "${start},\$p" "$blockfile"; fi
}

# expect_has <name> <haystack> <literal needle>
expect_has() {
  if grep -Fq -- "$3" <<<"$2"; then
    passed=$((passed + 1))
  else
    failures=$((failures + 1))
    echo "FAIL [$1] missing: $3"
  fi
}

expect_has "ci-required needs all five jobs" "$job" \
  "needs: [plan, web, rust, contract, deploy-wasm-repo]"
expect_has "ci-required always runs" "$job" "if: always()"

guard_seg="$(step_segment "Guard the live pull request body")"
expect_has "live-body guard runs on pull_request events" "$guard_seg" \
  "if: github.event_name == 'pull_request'"
expect_has "live-body guard runs the shared body guard" "$guard_seg" \
  "scripts/pr-body-guard.sh"

verdict_seg="$(step_segment "Verdict")"
expect_has "normal verdict is off on a description edit" "$verdict_seg" \
  "if: needs.plan.outputs.reuse != 'true'"

reuse_seg="$(step_segment "Verdict (description edit)")"
expect_has "reuse verdict is on only on a description edit" "$reuse_seg" \
  "if: needs.plan.outputs.reuse == 'true'"
expect_has "reuse verdict runs its script" "$reuse_seg" \
  "run: scripts/ci-reuse-verdict.sh"
for var in PLAN REPO HEAD_SHA HEAD_BRANCH PR_NUMBER RUN_ID; do
  expect_has "reuse verdict passes $var" "$reuse_seg" "$var:"
done

echo "ci_wiring_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
