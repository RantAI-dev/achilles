#!/usr/bin/env bash
# Tests for scripts/pr-body-guard.sh, the one attribution check the plan job runs on the event body
# and ci-required re-runs on the live body. PR_BODY_GUARD names another script to test, which is how
# the mutation check shows that a loosened regex fails these cases.
#
#   tests/scripts/pr_body_guard_test.sh      exit 0 when every case passes
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
guard="${PR_BODY_GUARD:-$root/scripts/pr-body-guard.sh}"
passed=0; failures=0

# expect <name> <want exit> <body>
expect() {
  local name="$1" want="$2" body="$3" out rc
  out="$(bash "$guard" <<<"$body" 2>&1)"; rc=$?
  if [ "$rc" = "$want" ]; then
    passed=$((passed + 1))
  else
    failures=$((failures + 1))
    echo "FAIL [$name] expected exit $want, got $rc:"
    while IFS= read -r line; do echo "    $line"; done <<<"$out"
  fi
}

expect "a clean body passes" 0 "Implemented the thing.

Tests: ci_reuse_verdict_test green."
expect "an empty body passes" 0 ""
expect "a Co-Authored-By line fails it" 1 "Implemented the thing.
Co-Authored-By: someone <someone@example.com>"
expect "an indented mixed-case co-authored-by line fails it" 1 "Notes.
  co-authored-by: someone"
expect "a Generated with line fails it" 1 "Implemented the thing.
Generated with an assistant"
expect "a robot emoji anywhere fails it" 1 "Implemented the thing. 🤖"
expect "attribution words mid-line are not an attribution line" 0 "See the co-authored-by: convention in docs/conventions.md."

echo "pr_body_guard_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
