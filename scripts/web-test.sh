#!/usr/bin/env bash
# The web unit tests (apps/web, `bun test`) for scripts/check.sh, split over several bun processes.
#
#   scripts/web-test.sh          every test file, WEB_TEST_JOBS processes at a time (default: 3)
#   scripts/web-test.sh FILE...  only the given test files (apps/web/... or src/... paths)
#   scripts/web-test.sh --none   no files; prints the zero summary and passes
#
# One bun process ran all 174 files in 182 s on an idle machine. Each file is independent (the
# preload resets the DOM and the stores after every test), so groups of files run side by side.
# A test that waits on nothing but CPU stays well inside bun's 5 s per-test timeout this way.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)/apps/web" || exit 1

jobs="${WEB_TEST_JOBS:-3}"
[[ "$jobs" =~ ^[1-9][0-9]*$ ]] || { echo "web-test: WEB_TEST_JOBS must be a positive integer, got '$jobs'"; exit 2; }
[ "${1:-}" = "--" ] && shift
if [ "$#" -eq 1 ] && [ "$1" = "--none" ]; then
  echo "web-test: 0 files found, 0 run, 0 tests, 0 failed, $jobs bun processes at a time"
  exit 0
fi
if [ "$#" -gt 0 ]; then
  # An explicit selection (scripts/check.sh --changed, via scripts/lib/web-select.mjs). A name
  # that is not on disk fails instead of being skipped, so a stale selection cannot pass.
  picked=()
  for a in "$@"; do
    a="${a#apps/web/}"; a="${a#./}"
    [ -f "$a" ] || { echo "web-test: selected test file not found: $a"; exit 1; }
    picked+=("$a")
  done
  mapfile -t files < <(printf '%s\n' "${picked[@]}" | sort -u)
else
  # bun's own test file patterns, found on disk, so a new file runs before it is committed.
  mapfile -t files < <(find . -path ./node_modules -prune -o -type f -regextype posix-extended \
    -regex '.*([._](test|spec)|_(test|spec))\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$' -print | sort)
fi
[ "${#files[@]}" -gt 0 ] || { echo "web-test: no test files under apps/web"; exit 1; }

runs="$(mktemp -d)"
trap 'rm -rf "$runs"' EXIT
# Groups of 8 files, taken in turn by the next free process, so one slow group does not hold the
# others back. Largest file first, so a long file does not start last.
for f in "${files[@]}"; do printf '%s\t%s\n' "$(wc -c <"$f")" "$f"; done | sort -rn | cut -f2- \
  | split -l 8 -d -a 3 - "$runs/group-"
run_group() {
  local group="$1"
  mapfile -t list <"$group"
  NO_COLOR=1 bun test "${list[@]}" >"$group.log" 2>&1
  echo $? >"$group.rc"
}
export -f run_group
find "$runs" -name 'group-*' ! -name '*.*' -print0 | sort -z | xargs -0 -r -n 1 -P "$jobs" bash -c 'run_group "$1"' _

failed=0; tests=0; ran_files=0; fails=0
for group in "$runs"/group-???; do
  rc="$(cat "$group.rc" 2>/dev/null || echo missing)"
  summary="$(grep -E '^Ran [0-9]+ tests? across [0-9]+ files?' "$group.log" | tail -n 1)"
  read -r t f <<<"$(sed -n 's/^Ran \([0-9]*\) tests\{0,1\} across \([0-9]*\) files\{0,1\}.*/\1 \2/p' <<<"$summary")"
  tests=$((tests + ${t:-0})); ran_files=$((ran_files + ${f:-0}))
  n="$(grep -c '^(fail)' "$group.log" 2>/dev/null)"; fails=$((fails + ${n:-0}))
  # A group that exits 0 without bun's summary line, or without running each of its files, did not
  # run its tests.
  if [ "$rc" != 0 ] || [ -z "$summary" ] || [ "${f:-0}" -ne "$(wc -l <"$group")" ] || [ "${t:-0}" -eq 0 ]; then
    failed=1
    echo "web-test: a group of files failed (exit $rc). Its files, failing tests, then its last lines:"
    cat "$group"
    grep -E '^\(fail\)' "$group.log" | head -n 20
    tail -n 40 "$group.log"
  fi
done
echo "web-test: ${#files[@]} files found, $ran_files run, $tests tests, $fails failed, $jobs bun processes at a time"
[ "$ran_files" -eq "${#files[@]}" ] || { echo "web-test: bun ran $ran_files files, not the ${#files[@]} found"; exit 1; }
[ "$failed" -eq 0 ]
