#!/usr/bin/env bash
# Proves that a test shows the change. It runs the tests of this commit against the code of the base
# commit, where they must fail, and then against this commit, where they must pass. A test that
# passes on both sides proves nothing: it would have passed without the work.
#
#   scripts/red-green.sh <base-ref> -- <test command ...>
#   scripts/red-green.sh <base-ref> --tests '<regex of test paths>' -- <test command ...>
#   scripts/red-green.sh <base-ref> --each '<name> <name> ...' -- <test command with {} for the name>
#
# Use it for a bug fix (the test that reproduces the bug), and for acceptance tests written before a
# build (they fail at the base and pass at the end, unchanged). Paste its last line under Evidence.
# The test command should run only the tests in question, so that both runs are short. Without --each it
# is run as a whole, and one failing test at the base is enough for red: a test that was green all along
# can ride beside it. With --each it runs once for each name, and every name must be red at the base:
#   scripts/red-green.sh main --each 'E1 E2 E3' -- bun test tests/drafts.test.ts -t 'save-draft {}:'
# End the pattern so that E1 does not also match E10. A name that no test has proves nothing, and some
# runners pass on it: scripts/spec.sh trace shows the examples that no test names.
#
# How it works: a temporary worktree of <base-ref>, with the test files that this branch added or
# changed copied in from HEAD, prepared by scripts/setup-worktree.sh. Nothing in this checkout moves.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
usage="usage: scripts/red-green.sh <base-ref> [--tests '<regex>'] [--each '<names>'] -- <test command ...>"
base="${1:?$usage}"; shift
tests='(\.|_)(test|spec)\.[a-z]+$|(^|/)(tests?|__tests__|verify|e2e)/|(^|/)test_[^/]+\.py$|_test\.(go|rs|py)$'
each=()
while [ $# -gt 0 ]; do
  case "$1" in
    --each) read -r -a each <<<"${2:?$usage}"; shift 2 ;;
    --tests) tests="${2:?$usage}"; shift 2 ;;
    --) shift; break ;;
    *) echo "$usage" >&2; exit 2 ;;
  esac
done
[ $# -gt 0 ] || { echo "$usage" >&2; exit 2; }
if [ "${#each[@]}" -gt 0 ] && [[ "$*" != *"{}"* ]]; then echo "red-green: --each needs {} in the test command, where the name goes." >&2; exit 2; fi
git rev-parse --verify -q "$base^{commit}" >/dev/null || { echo "red-green: base ref '$base' not found" >&2; exit 2; }
[ -z "$(git status --porcelain)" ] || { echo "red-green: commit your work first. The proof is about a commit, and uncommitted files are in neither run."; exit 2; }

head_sha="$(git rev-parse HEAD)"; base_sha="$(git rev-parse "$base^{commit}")"
changed="$(git diff --no-renames --name-only --diff-filter=AM "$base_sha" "$head_sha" | grep -E "$tests" || true)"
[ -n "$changed" ] || { echo "red-green: FAIL. No test file was added or changed since $base, so nothing could have been red. Write the test that shows the change. If the tests were committed before $base, give the commit before them as the base."; exit 1; }

# Runs the command, or with --each the command for every name. Says which names passed in $2 and which failed in $3.
run_tests() {  # log, passed file, failed file, command -> 0 when everything passed
  local out="$1" passed="$2" failed="$3" name code bad=0; shift 3
  : >"$out"; : >"$passed"; : >"$failed"
  if [ "${#each[@]}" -eq 0 ]; then "$@" >"$out" 2>&1; return; fi
  for name in "${each[@]}"; do
    echo "--- $name" >>"$out"
    "${@//\{\}/"$name"}" >>"$out" 2>&1; code=$?
    case "$code" in 0) echo "$name" >>"$passed" ;; 126|127) return "$code" ;; *) echo "$name" >>"$failed"; bad=1 ;; esac
  done
  return "$bad"
}

root="$PWD"; tmp="$(mktemp -d)"; log="$(mktemp)"
trap 'git worktree remove --force "$tmp/base" >/dev/null 2>&1; rm -rf "$tmp" "$log"' EXIT
git worktree add --quiet --detach "$tmp/base" "$base_sha" || { echo "red-green: could not make a worktree of $base" >&2; exit 2; }
(
  cd "$tmp/base" || exit 1
  printf '%s\n' "$changed" | xargs -d '\n' git checkout --quiet "$head_sha" -- || exit 1
  if [ -x scripts/setup-worktree.sh ]; then T3CODE_PROJECT_ROOT="$root" scripts/setup-worktree.sh >"$log" 2>&1 || exit 1; fi
  touch "$tmp/prepared"
  run_tests "$log" "$tmp/passed" "$tmp/failed" "$@"
); red=$?
[ -e "$tmp/prepared" ] || { echo "red-green: could not prepare a worktree of $base to run the tests in:" >&2; tail -n 20 "$log" >&2; exit 2; }
case "$red" in 126|127) echo "red-green: the test command could not be run in the base worktree (exit $red): $*" >&2; tail -n 5 "$log" >&2; exit 2 ;; esac
if [ "$red" -eq 0 ]; then
  echo "red-green: FAIL. The tests of this branch already pass on $base ($(git rev-parse --short "$base_sha")), so they do not show the change."
  echo "           Tests that were run there: $(printf '%s' "$changed" | paste -sd' ' -)"
  exit 1
fi
if [ -s "$tmp/passed" ]; then
  echo "red-green: FAIL. Already green on $base ($(git rev-parse --short "$base_sha")): $(paste -sd' ' "$tmp/passed"). Red there: $(paste -sd' ' "$tmp/failed")."
  echo "           A test that was green before the work does not show the work. Make it check what is new (for a refusal: the"
  echo "           message, not only that it failed). If it guards what already worked, leave its name out and say so under Evidence."
  exit 1
fi
echo "red at $(git rev-parse --short "$base_sha") — the last lines of the failing run, so a reader can see what failed:"
tail -n 12 "$log" | sed 's/^/    /'

if ! run_tests "$log" "$tmp/passed" "$tmp/failed" "$@"; then
  echo "red-green: FAIL. The same command fails on this commit too ($(git rev-parse --short "$head_sha")):"
  tail -n 30 "$log"
  exit 1
fi
echo "red-green: PASS (red at $(git rev-parse --short "$base_sha") with this branch's tests, green at $(git rev-parse --short "$head_sha"); $(printf '%s' "$changed" | grep -c .) test file(s)${each[*]:+; each of: ${each[*]}}; $*)"
