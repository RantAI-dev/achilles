#!/usr/bin/env bash
# Tests for scripts/file-size.sh, run against a throwaway git repository so the real baseline is
# never touched.
#
#   tests/scripts/file_size_test.sh      exit 0 when every case passes
set -uo pipefail
# A git hook exports GIT_DIR and GIT_INDEX_FILE. With them set, `git -C <tmp> init` re-initializes the
# repository running the hook (and sets core.bare there) instead of making a new one.
# shellcheck disable=SC2046 # one name per word is the point
unset $(git rev-parse --local-env-vars) GIT_PREFIX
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

# A name awk could read as an assignment is still counted.
lines 25 "$work/a=b.rs"
check "a=b.rs is counted" 1 "$(run --list | grep -c $'^25\ta=b.rs$')"

# More files than one xargs batch (500): the over-limit files sort last, so they are in the second batch.
big="$(mktemp -d)"; git -C "$big" init -q
for i in $(seq -w 510); do printf 'x\n' > "$big/f$i.ts"; printf 'x\n' > "$big/r$i.rs"; done
xs 11 > "$big/f510.ts"; xs 21 > "$big/r510.rs"
out="$(cd "$big" && FILE_MAX_LINES=10 FILE_MAX_LINES_RS=20 bash "$script" --list 2>&1)"
check "second batch is counted (.ts)" 1 "$(grep -c $'^11\tf510.ts$' <<<"$out")"
check "second batch is counted (.rs)" 1 "$(grep -c $'^21\tr510.rs$' <<<"$out")"

# A repository with no source files prints nothing on stderr.
rs_only="$(mktemp -d)"; git -C "$rs_only" init -q; xs 3 > "$rs_only/README.md"
check "no stderr without source files" "" "$(cd "$rs_only" && bash "$script" --list 2>&1 >/dev/null)"
rm -rf "$big" "$rs_only"

# Run under the environment of a hook in a linked worktree: the main repository must stay non-bare.
if [ -z "${FILE_SIZE_TEST_NESTED:-}" ]; then
  host="$(mktemp -d)"; git -C "$host" init -q main
  git -C "$host/main" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
  git -C "$host/main" worktree add -q "$host/wt"
  gd="$host/main/.git/worktrees/wt"
  trap 'rm -rf "$work" "$host"' EXIT
  nested="$(GIT_DIR="$gd" GIT_INDEX_FILE="$gd/index" GIT_CONFIG_PARAMETERS="'user.name'='hook'" \
    FILE_SIZE_TEST_NESTED=1 bash "$0" 2>&1 | tail -n 1)"
  check "under a hook's git variables every case passes" 1 "$(grep -c '^file_size_test: [0-9]* passed$' <<<"$nested")"
  check "a hook's repository stays non-bare" false "$(git -C "$host/main" config core.bare)"
fi

if [ "$failures" -gt 0 ]; then echo "file_size_test: $failures failed, $passed passed"; exit 1; fi
echo "file_size_test: $passed passed"
