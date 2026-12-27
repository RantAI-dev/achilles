#!/usr/bin/env bash
# Tests for scripts/lib/target-dir.sh and the gate lock in scripts/check.sh: a target directory last
# used by another checkout rebuilds every workspace crate and every copied crate, and a second gate in a
# busy target directory stops before it builds anything.
#
#   tests/scripts/target_dir_test.sh      exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
# shellcheck source=../../scripts/lib/target-dir.sh
. "$root/scripts/lib/target-dir.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}
mtime() { stat -c %Y "$1"; }

for c in a b; do
  mkdir -p "$work/$c/crates/x/src" "$work/$c/crates/y/src"
  printf 'const D: &str = env!("CARGO_MANIFEST_DIR");\n' >"$work/$c/crates/x/src/lib.rs"
  printf 'fn main() {}\n' >"$work/$c/crates/y/src/main.rs"
  mkdir -p "$work/$c/vendor/z/src"; printf 'pub fn z() {}\n' >"$work/$c/vendor/z/src/lib.rs"
  touch -d '2020-01-01' "$work/$c/crates/x/src/lib.rs" "$work/$c/crates/y/src/main.rs" "$work/$c/vendor/z/src/lib.rs"
done
old="$(mtime "$work/b/crates/x/src/lib.rs")"
t="$work/target"

check "first claim says nothing" "" "$(target_dir_claim "$t" "$work/a")"
check "first claim records the owner" "$work/a" "$(cat "$(target_dir_owner_file "$t")")"
check "same checkout says nothing" "" "$(target_dir_claim "$t" "$work/a")"

out="$(target_dir_claim "$t" "$work/b")"
check "another checkout is named" 1 "$(grep -c "was last used by $work/a; rebuilding the workspace and copied crates (3 .rs files touched)" <<<"$out")"
check "the CARGO_MANIFEST_DIR reader is touched" 1 "$([ "$(mtime "$work/b/crates/x/src/lib.rs")" -gt "$old" ] && echo 1 || echo 0)"
# A crate that does not read CARGO_MANIFEST_DIR can still run a's code from a's binary when b's file is older.
check "every other .rs file is touched" 1 "$([ "$(mtime "$work/b/crates/y/src/main.rs")" -gt "$old" ] && echo 1 || echo 0)"
check "a copied crate in vendor/ is touched" 1 "$([ "$(mtime "$work/b/vendor/z/src/lib.rs")" -gt "$old" ] && echo 1 || echo 0)"
check "a's files are left alone" "$old" "$(mtime "$work/a/crates/y/src/main.rs")"
check "a's copied crate is left alone" "$old" "$(mtime "$work/a/vendor/z/src/lib.rs")"
rm -r "$work/a/vendor"; touch -d '2020-01-01' "$work/a/crates/x/src/lib.rs"
target_dir_claim "$t" "$work/a" >/dev/null
check "a checkout without vendor/ still rebuilds its crates" 1 "$([ "$(mtime "$work/a/crates/x/src/lib.rs")" -gt "$old" ] && echo 1 || echo 0)"
target_dir_claim "$t" "$work/b" >/dev/null
check "the owner is now b" "$work/b" "$(cat "$(target_dir_owner_file "$t")")"

# check.sh: a second gate in a target directory whose lock is held stops at once, before cargo.
if command -v flock >/dev/null 2>&1; then
  lt="$work/locked-target"; mkdir -p "$lt"
  exec {held}>"$lt/.achilles-gate.lock"; flock -n "$held"
  out="$(cd "$root" && CARGO_TARGET_DIR="$lt" timeout 60 scripts/check.sh --part rust 2>&1)"; rc=$?
  exec {held}>&-
  check "busy target: exit 1" 1 "$rc"
  check "busy target: says why" 1 "$(grep -c 'another gate is running with the cargo target directory' <<<"$out")"
  check "busy target: nothing built" 0 "$(find "$lt" -mindepth 1 -maxdepth 1 ! -name '.achilles-gate.lock' | grep -c .)"
else
  echo "target_dir_test: flock is not installed, so the lock cases did not run"
fi

if [ "$failures" -gt 0 ]; then echo "target_dir_test: $failures failed, $passed passed"; exit 1; fi
echo "target_dir_test: $passed passed"
