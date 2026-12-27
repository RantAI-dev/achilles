#!/usr/bin/env bash
# Tests for scripts/ci-verdict.sh, the rule behind the required check ci-required: it must fail
# closed for every state a job can end in. No GitHub needed. CI_VERDICT names another script to test,
# which is how the mutation check shows that a loosened rule fails these cases.
#
#   tests/scripts/ci_verdict_test.sh      exit 0 when every case passes
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
verdict="${CI_VERDICT:-$root/scripts/ci-verdict.sh}"
passed=0; failures=0

# expect <name> <want exit> <plan result> <planned parts JSON> <job>=<result>...
expect() {
  local name="$1" want="$2" out rc
  shift 2
  out="$(bash "$verdict" "$@" 2>&1)"; rc=$?
  if [ "$rc" = "$want" ]; then
    passed=$((passed + 1))
  else
    failures=$((failures + 1))
    echo "FAIL [$name] expected exit $want, got $rc:"
    while IFS= read -r line; do echo "    $line"; done <<<"$out"
  fi
}

# A run whose every job passed, for the cases that change one thing.
all_green=(web=success rust=success contract=success deploy-wasm-repo=success)

expect "every selected job succeeded" 0 success '["repo","web","rust","contract","wasm"]' \
  web=success rust=success contract=success deploy-wasm-repo=success
expect "a skipped job the plan did not select passes" 0 success '["repo","web"]' \
  web=success rust=skipped contract=skipped deploy-wasm-repo=success
expect "a failed selected job fails it" 1 success '["repo","web","rust"]' \
  web=success rust=failure deploy-wasm-repo=success
expect "a cancelled selected job fails it" 1 success '["repo","contract"]' \
  contract=cancelled deploy-wasm-repo=success
expect "a skipped selected job fails it" 1 success '["repo","web"]' \
  web=skipped deploy-wasm-repo=success
expect "a selected job with no result fails it" 1 success '["repo","web","rust"]' \
  web=success deploy-wasm-repo=success
expect "a failed plan fails it even when every job passed" 1 failure '["repo","web"]' \
  web=success deploy-wasm-repo=success
expect "a skipped plan fails it" 1 skipped '["repo","web"]' web=success deploy-wasm-repo=success
expect "a job that ran and failed although unselected fails it" 1 success '["repo","web"]' \
  web=success rust=failure deploy-wasm-repo=success
expect "a cancelled job that was unselected fails it" 1 success '["repo","web"]' \
  web=success rust=cancelled deploy-wasm-repo=success
expect "a part no job runs fails it" 1 success '["repo","web","lint"]' \
  web=success deploy-wasm-repo=success
expect "wasm selects the deploy job, which must pass" 1 success '["repo","wasm"]' \
  deploy-wasm-repo=failure
expect "wasm passes with its job green" 0 success '["repo","wasm"]' deploy-wasm-repo=success
expect "vendor passes with the job green that runs it" 0 success '["repo","vendor"]' deploy-wasm-repo=success
expect "a failed vendor part fails it" 1 success '["repo","vendor"]' deploy-wasm-repo=failure
expect "an unknown job name fails it" 1 success '["repo"]' deploy-wasm-repo=success lint=success
expect "a planned value that is not a list fails it" 1 success 'web' web=success
expect "an empty plan fails it" 1 success '[]' web=success
expect "every job green with the repo part alone passes" 0 success '["repo"]' "${all_green[@]}"
expect "the full plan passes when every job succeeded" 0 success \
  '["repo","web","rust","contract","deploy","wasm","vendor"]' "${all_green[@]}"
# Each case below would pass if one rule were loosened: its mapping, the plan result, or repo.
expect "a plan without repo fails it" 1 success '["web"]' web=success deploy-wasm-repo=skipped
expect "a cancelled plan fails it, even when every job passed" 1 cancelled '["repo","web"]' \
  web=success deploy-wasm-repo=success
expect "a skipped contract part fails it, through the contract job" 1 success '["repo","rust","contract"]' \
  rust=success contract=skipped deploy-wasm-repo=success
expect "a planned deploy part is checked on deploy-wasm-repo, not web" 0 success '["repo","deploy"]' \
  web=skipped deploy-wasm-repo=success
expect "a failed deploy part fails it" 1 success '["repo","deploy"]' deploy-wasm-repo=failure
# repo runs on deploy-wasm-repo. A mapping to a job name that does not exist would pass this, because
# no skipped job is then selected.
expect "repo is checked on deploy-wasm-repo, so a skipped one fails it" 1 success '["repo"]' deploy-wasm-repo=skipped

echo "ci_verdict_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
