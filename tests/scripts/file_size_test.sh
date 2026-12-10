#!/usr/bin/env bash
# Tests for scripts/file-size.sh, run against a throwaway git repository so the real baseline is
# never touched.
#
#   tests/scripts/file_size_test.sh      exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/../../scripts/file-size.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}
xs() { awk -v n="$1" 'BEGIN { for (i = 0; i < n; i++) print "x" }'; }  # <count> lines on stdout
lines() { mkdir -p "$(dirname "$2")"; xs "$1" > "$2"; }                # lines <count> <file>
run() { (cd "$work" && FILE_MAX_LINES=10 FILE_MAX_LINES_RS=20 bash "$script" "$@" 2>&1); }

git -C "$work" init -q
mkdir -p "$work/.agents"
lines 10 "$work/src/at_limit.ts"
lines 11 "$work/src/over.ts"
lines 20 "$work/src/big.test.ts"               # tests get twice the limit
lines 12 "$work/src/with space.ts"
printf 'x\n%.0s' $(seq 10) > "$work/src/no_newline.ts"; printf 'x' >> "$work/src/no_newline.ts"  # 10 by wc -l
lines 15 "$work/node_modules/dep/huge.ts"      # skipped directory
lines 15 "$work/src/schema.gen.ts"             # generated
{ xs 20; echo '#[cfg(test)]'; xs 50; } > "$work/src/lib.rs"   # 20 counted
{ echo '#[cfg(test)]'; xs 50; } > "$work/src/only_tests.rs"                  # 0 counted
lines 21 "$work/src/long.rs"
: > "$work/src/empty.ts"

out="$(run --list)"
check "list: over.ts" 1 "$(grep -c $'^11\tsrc/over.ts$' <<<"$out")"
check "list: file with a space" 1 "$(grep -c $'^12\tsrc/with space.ts$' <<<"$out")"
check "list: long.rs" 1 "$(grep -c $'^21\tsrc/long.rs$' <<<"$out")"
check "list: nothing else" 3 "$(grep -c . <<<"$out")"

out="$(run)"; rc=$?
check "check: fails on new oversized files" 1 "$rc"
check "check: names over.ts" 1 "$(grep -c 'src/over.ts is 11 lines; the limit is 10' <<<"$out")"
check "check: names long.rs" 1 "$(grep -c 'src/long.rs is 21 lines; the limit is 20' <<<"$out")"

run --update >/dev/null
check "update: freezes three files" 3 "$(grep -c . "$work/.agents/size-baseline.tsv")"
out="$(run)"; rc=$?
check "check: frozen files pass" 0 "$rc"
check "check: ok line" 1 "$(grep -c '^size: ok' <<<"$out")"

lines 13 "$work/src/with space.ts"
out="$(run)"; rc=$?
check "check: a frozen file that grew fails" 1 "$rc"
check "check: names the growth" 1 "$(grep -c 'src/with space.ts grew from 12 to 13 lines' <<<"$out")"
lines 11 "$work/src/with space.ts"
out="$(run)"; rc=$?
check "check: a frozen file may shrink" 0 "$rc"

echo "src/over\\.ts" > "$work/.agents/size-exempt"
check "exempt: list drops it" 0 "$(run --list | grep -c 'src/over.ts')"

if [ "$failures" -gt 0 ]; then echo "file_size_test: $failures failed, $passed passed"; exit 1; fi
echo "file_size_test: $passed passed"
