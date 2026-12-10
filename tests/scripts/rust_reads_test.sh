#!/usr/bin/env bash
# Tests for the rust part's paths in scripts/check.sh: a file outside crates/ that Rust code reads
# (include_str!, #[path], or a "../.." path joined to CARGO_MANIFEST_DIR) selects the rust part in
# --changed mode, so a change to a shared fixture alone still runs the Rust tests that read it.
#
#   tests/scripts/rust_reads_test.sh      exit 0 when every case passes
set -uo pipefail
# A pre-commit hook exports GIT_DIR; the scratch repository below must not inherit it.
# shellcheck disable=SC2046 # each name is its own argument to unset
unset $(git rev-parse --local-env-vars)
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}
# The patterns as check.sh defines them, so this test reads what the gate uses.
eval "$(grep -E '^(rust_paths|ALL_PATHS)=' "$root/scripts/check.sh")"
: "${rust_paths:?check.sh has no rust_paths line}" "${ALL_PATHS:?check.sh has no ALL_PATHS line}"

# Every path a .rs file under crates/ names with a leading "../", resolved against the file's own
# directory and against its crate's directory. A path that leaves crates/ must be in the rust part or
# in ALL_PATHS; a directory counts for every tracked file under it.
reads="$work/reads"
while IFS=: read -r file rel; do
  crate="$(cut -d/ -f1-2 <<<"$file")"
  for from in "$(dirname "$file")" "$crate"; do
    target="$(realpath -m --relative-to="$root" "$root/$from/${rel#/}")"
    case "$target" in crates/*|..*) continue ;; esac
    [ -e "$root/$target" ] || continue
    git -C "$root" ls-files -- "$target" | sed "s|\$| $file|"
  done
done < <(git -C "$root" grep -oE --no-color '"/?(\.\./)+[A-Za-z0-9_.-][A-Za-z0-9_./-]*"' -- 'crates/*.rs' | tr -d '"') \
  | sort -u -k1,1 >"$reads"
while read -r f file; do
  if grep -Eq "$rust_paths|$ALL_PATHS" <<<"$f"; then passed=$((passed + 1))
  else echo "FAIL [$file reads $f] add it to rust_paths in scripts/check.sh"; failures=$((failures + 1)); fi
done <"$reads"
# The scan must find the shared RRULE fixture, or a change to its pattern would pass with nothing checked.
check "the scan finds the RRULE fixture" 1 "$(grep -c '^apps/web/src/lib/__tests__/fixtures/rrule-cases\.json ' "$reads")"

# --plan --changed in a scratch repository: only the RRULE fixture changes.
repo="$work/repo"
mkdir -p "$repo/scripts" "$repo/crates/x/src" "$repo/apps/web/src/lib/__tests__/fixtures"
cp "$root/scripts/check.sh" "$repo/scripts/"
printf '[workspace]\n' >"$repo/Cargo.toml"
printf '\n' >"$repo/crates/x/src/lib.rs"
printf '{}\n' >"$repo/apps/web/package.json"
printf '[]\n' >"$repo/apps/web/src/lib/__tests__/fixtures/rrule-cases.json"
printf '\n' >"$repo/apps/web/src/App.tsx"
plan_after() { # plan_after <file>: the parts --changed selects when only <file> changed
  git -C "$repo" checkout -q base 2>/dev/null && git -C "$repo" checkout -q -B change
  printf 'x\n' >>"$repo/$1"
  git -C "$repo" commit -qam "change $1"
  (cd "$repo" && CHECK_BASE=base scripts/check.sh --plan --changed 2>&1)
}
git -C "$repo" init -q -b base
git -C "$repo" config user.name t; git -C "$repo" config user.email t@example.com
git -C "$repo" add -A && git -C "$repo" commit -qm base
check "RRULE fixture alone runs rust" 1 "$(grep -c '"rust"' <<<"$(plan_after apps/web/src/lib/__tests__/fixtures/rrule-cases.json)")"
check "a web source file alone does not run rust" 0 "$(grep -c '"rust"' <<<"$(plan_after apps/web/src/App.tsx)")"

if [ "$failures" -gt 0 ]; then echo "rust_reads_test: $failures failed, $passed passed"; exit 1; fi
echo "rust_reads_test: $passed passed"
