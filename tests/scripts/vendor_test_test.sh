#!/usr/bin/env bash
# Tests for scripts/vendor-test.sh with a fake cargo that records how it was called, and for the
# parts scripts/check.sh selects when copied code changes. Nothing is compiled. VENDOR_TEST and
# CHECK_SH name other scripts to test, for the mutation check.
#
#   tests/scripts/vendor_test_test.sh      exit 0 when every case passes
set -uo pipefail
# A pre-commit hook exports GIT_DIR; the scratch repositories below must not inherit it.
# shellcheck disable=SC2046 # each name is its own argument to unset
unset $(git rev-parse --local-env-vars) GIT_PREFIX
here="$(cd "$(dirname "$0")" && pwd)"
script="${VENDOR_TEST:-$here/../../scripts/vendor-test.sh}"
check_sh="${CHECK_SH:-$here/../../scripts/check.sh}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}

mkdir -p "$work/bin"
cat >"$work/bin/cargo" <<'SH'
#!/usr/bin/env bash
copy="$(basename "$PWD")"
echo "$copy: $* opt=$CARGO_PROFILE_DEV_OPT_LEVEL overflow=$CARGO_PROFILE_DEV_OVERFLOW_CHECKS,$CARGO_PROFILE_TEST_OVERFLOW_CHECKS target=$CARGO_TARGET_DIR" >>"$CARGO_LOG"
echo "output of $copy"
[ "$copy" != broken ] && [ "$copy" != "${CARGO_FAILS:-}" ]
SH
chmod +x "$work/bin/cargo"
repo="$work/repo"
mkdir -p "$repo/vendor/sources" "$repo/scripts"
cat >"$repo/scripts/media-vectors.sh" <<'SH'
#!/bin/sh
echo streams >>"$CARGO_LOG"
[ -z "${NO_STREAMS:-}" ]
SH
chmod +x "$repo/scripts/media-vectors.sh"
git -C "$repo" init -q
run() { # run [args]: the script in the scratch repository, with the fake cargo
  : >"$work/calls"
  (cd "$repo" && PATH="$work/bin:$PATH" CARGO_LOG="$work/calls" CARGO_TARGET_DIR="$work/t" bash "$script" "$@" 2>&1)
}
describe() { # describe <copy> <lines about the tests>
  mkdir -p "$repo/vendor/$1"
  cat >"$repo/vendor/sources/$1.toml" <<TOML
upstream = "https://example.invalid/$1"
commit = "0123456789abcdef0123456789abcdef01234567"
version = "1.2.3"
licence = "MIT"
left_out = []
added = []
security = "https://example.invalid/$1/security"
$2
TOML
}

out="$(run)"; rc=$?
check "no copy passes" 0 "$rc"
check "no copy says so" "vendor-test: there is no copy in vendor/, so nothing to test" "$out"

describe codec $'tests = true\nfeatures = ["a", "codec/b"]'
describe quiet $'tests = false\nreason = "needs a network"'
out="$(run)"; rc=$?
check "a green copy and one that is off pass" 0 "$rc"
check "the copy that is off prints its reason" 1 "$(grep -c '^vendor-test: quiet is off: needs a network$' <<<"$out")"
check "cargo runs in the copy, locked, optimised, with overflow checks and its own target directory" \
  "codec: test --locked --workspace --features a,codec/b opt=3 overflow=true,true target=$work/t/vendor/codec" "$(head -n 1 "$work/calls")"
check "then the streams are fetched and our adapter runs with them, in the workspace and with its profiles" \
  "streams|repo: test --locked -p achilles-media-codecs --features official-vectors opt= overflow=true,true target=$work/t" \
  "$(tail -n +2 "$work/calls" | paste -sd'|')"
check "the adapter that passed says so" 1 "$(grep -c '^vendor-test: achilles-media-codecs ok' <<<"$out")"
out="$(CARGO_FAILS=repo run)"; rc=$?
check "a failing adapter fails the script" "1 vendor-test: FAIL (achilles-media-codecs)" "$rc $(tail -n 1 <<<"$out")"
out="$(NO_STREAMS=1 run)"; rc=$?
check "missing streams fail the script" "1 vendor-test: FAIL (achilles-media-codecs)" "$rc $(tail -n 1 <<<"$out")"
check "missing streams stop the adapter" "codec streams" "$(cut -d: -f1 "$work/calls" | paste -sd' ')"

describe quiet $'tests = true\noptimise = false'
run >/dev/null
check "a copy can be built without optimisation, and the others keep theirs" "codec opt=3,quiet opt=0" \
  "$(sed -nE 's/^([a-z]+):.* (opt=[0-9]).*/\1 \2/p' "$work/calls" | paste -sd,)"
describe quiet 'optimise = "no"'
check "a wrong value for optimise fails" 1 "$(run | grep -c 'quiet.toml: optimise must be true or false$')"
describe quiet $'tests = false\nreason = "needs a network"'

describe broken 'tests = true'
out="$(run)"; rc=$?
check "a failing copy fails the script" 1 "$rc"
check "the copies after the failing one and the adapter still run" "broken codec streams repo" "$(cut -d: -f1 "$work/calls" | paste -sd' ')"
check "the failing copy's output is shown" 1 "$(grep -c '^output of broken$' <<<"$out")"
check "the last line names the failing copy" "vendor-test: FAIL (broken)" "$(tail -n 1 <<<"$out")"
check "no feature, no --features" 0 "$(grep '^broken' "$work/calls" | grep -c -- --features)"
check "--workspaces lists the copies with tests" \
  "vendor/broken -> ../../target/vendor/broken,vendor/codec -> ../../target/vendor/codec" "$(run --workspaces | paste -sd,)"

describe quiet 'tests = false'
out="$(run)"; rc=$?
check "tests off without a reason fails" 1 "$rc"
check "tests off without a reason runs nothing" "" "$(cat "$work/calls")"

# --plan --changed: the parts a change selects.
plan="$work/plan"
mkdir -p "$plan/scripts" "$plan/crates/achilles-media-codecs/src" "$plan/crates/x/src" "$plan/vendor/codec/src"
cp "$check_sh" "$plan/scripts/check.sh"; chmod +x "$plan/scripts/check.sh"
for f in vendor/codec/src/lib.rs vendor/codec/README.md crates/achilles-media-codecs/src/lib.rs crates/x/src/lib.rs; do echo x >"$plan/$f"; done
git -C "$plan" init -q -b base
git -C "$plan" config user.name t; git -C "$plan" config user.email t@example.invalid
git -C "$plan" config commit.gpgsign false; git -C "$plan" config core.hooksPath /dev/null
git -C "$plan" add -A; git -C "$plan" commit -qm base
plan_after() { # plan_after <file>: the parts selected when only <file> changed
  echo y >>"$plan/$1"
  (cd "$plan" && CHECK_BASE=base scripts/check.sh --plan --changed 2>&1)
  git -C "$plan" checkout -q -- "$1"
}
check "copied code selects rust and vendor" '["repo","rust","vendor"]' "$(plan_after vendor/codec/src/lib.rs)"
check "a copied Markdown file does too: a crate can include it" '["repo","rust","vendor"]' "$(plan_after vendor/codec/README.md)"
check "the codec adapter selects vendor" 1 "$(plan_after crates/achilles-media-codecs/src/lib.rs | grep -c '"vendor"')"
check "another crate does not select vendor" 0 "$(plan_after crates/x/src/lib.rs | grep -c '"vendor"')"

if [ "$failures" -gt 0 ]; then echo "vendor_test_test: $failures failed, $passed passed"; exit 1; fi
echo "vendor_test_test: $passed passed"
