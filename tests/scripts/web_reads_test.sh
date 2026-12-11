#!/usr/bin/env bash
# Tests for the web part's paths in scripts/check.sh: a file outside apps/web that a web test
# reads by path (today crates/achilles-server/src/body_limit.rs and
# crates/achilles-contacts/data/time-zones.txt) selects the web part in --changed mode, so a
# change to such a file alone still runs the tests that read it. Mirrors rust_reads_test.sh.
#
#   tests/scripts/web_reads_test.sh      exit 0 when every case passes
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
eval "$(grep -E '^(web_paths|ALL_PATHS|NO_PATHS)=' "$root/scripts/check.sh")"
: "${web_paths:?check.sh has no web_paths line}" "${ALL_PATHS:?check.sh has no ALL_PATHS line}" \
  "${NO_PATHS:?check.sh has no NO_PATHS line}"

# Two nets over the string literals in web test files, with comments stripped first (a comment
# citing a Rust file is not a read). First, a literal with leading "../", resolved against the
# test file's own directory. Second, any repository path inside a literal that starts at a
# top-level directory other than apps/ ("crates/...", also when the code builds the path with
# join("..") segments around it). Each tracked file such a path names, or that lies under it
# when it names a directory, must be in the web part or in ALL_PATHS. The second net skips
# NO_PATHS, so a comment's citation of a doc file would go unnoticed even unstripped.
reads="$work/reads"
git -C "$root" ls-files > "$work/tracked"
tops="$(cut -d/ -f1 "$work/tracked" | sort -u | grep -vx apps | sed 's/\./\\./g' | paste -sd'|')"
strip_comments() { sed -e 's|/\*[^*]*\*/||g' -e 's|//.*$||' "$1"; }
emit_reads() { # emit_reads <target> <file>: every tracked file at or under <target>
  awk -v t="$1" -v f="$2" '$0 == t || index($0, t "/") == 1 { print $0 " " f }' "$work/tracked"
}
# One file at a time, exactly as the serial loop used to do inline: both nets over its
# stripped text, printing every read it names. Parallel workers share nothing but the tracked
# list, so the sorted union is the same set the serial scan produced.
scan_one() { # scan_one <file>
  local file="$1" tmp target lit
  tmp="$(mktemp "$work/stripped.XXXXXX")"
  strip_comments "$root/$file" >"$tmp"
  # Net one: leading "../" literals, resolved from the test file's directory. A target
  # inside apps/web is the web part's own turf and needs no listing.
  while IFS= read -r lit; do
    target="$(realpath -m --relative-to="$root" "$root/$(dirname "$file")/${lit#/}")"
    case "$target" in .|..|../*|apps/*) continue ;; esac
    emit_reads "$target" "$file"
  done < <(grep -oE "'/?(\.\./)+[A-Za-z0-9_.-][A-Za-z0-9_./-]*'|\"/?(\.\./)+[A-Za-z0-9_.-][A-Za-z0-9_./-]*\"" "$tmp" | tr -d "'\"")
  # Net two: a top-level directory segment anywhere in the stripped text.
  while IFS= read -r target; do
    target="${target#[^A-Za-z0-9_.-]}"; target="${target%/}"
    # Citations of a path that affects no part are not taken as a read.
    grep -Eq "$NO_PATHS" <<<"$target" && continue
    emit_reads "$target" "$file"
  done < <(grep -oE "(^|[^A-Za-z0-9_.-])($tops)/[A-Za-z0-9_./-]*" "$tmp" || true)
  rm -f "$tmp"
}
export -f strip_comments emit_reads scan_one
export root work tops NO_PATHS
# The scan forks several processes per test file, so files are scanned side by side (one worker
# per core); a worker that dies fails the case below instead of silently losing its reads.
web_reads_jobs="$(nproc 2>/dev/null || echo 4)"
{ grep -E '([._](test|spec)|_(test|spec))\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$' "$work/tracked" | grep '^apps/web/'; } \
  | tr '\n' '\0' \
  | xargs -0 -P "$web_reads_jobs" -n 1 bash -c 'set -uo pipefail; scan_one "$1"' _ \
  | sort -u -k1,1 >"$reads"
scan_rc=$?
[ "$scan_rc" = 0 ] || { echo "FAIL [scan] exited $scan_rc"; failures=$((failures + 1)); }
while read -r f file; do
  if grep -Eq "$web_paths|$ALL_PATHS" <<<"$f"; then passed=$((passed + 1))
  else echo "FAIL [$file reads $f] add it to web_paths in scripts/check.sh"; failures=$((failures + 1)); fi
done <"$reads"
# The scan must find the two parity reads, or a change to one of those files would pass with
# nothing checked.
check "the scan finds body_limit.rs" 1 "$(grep -c '^crates/achilles-server/src/body_limit\.rs ' "$reads")"
check "the scan finds time-zones.txt" 1 "$(grep -c '^crates/achilles-contacts/data/time-zones\.txt ' "$reads")"

# --plan --changed in a scratch repository: only the read file changes.
repo="$work/repo"
mkdir -p "$repo/scripts" "$repo/crates/achilles-server/src" "$repo/crates/achilles-contacts/data" "$repo/apps/web/src"
cp "$root/scripts/check.sh" "$repo/scripts/"
printf '{}\n' >"$repo/apps/web/package.json"
printf '\n' >"$repo/apps/web/src/App.tsx"
printf '\n' >"$repo/crates/achilles-server/src/body_limit.rs"
printf '\n' >"$repo/crates/achilles-contacts/data/time-zones.txt"
printf '\n' >"$repo/crates/achilles-server/src/other.rs"
plan_after() { # plan_after <file>: the parts --changed selects when only <file> changed
  git -C "$repo" checkout -q base 2>/dev/null && git -C "$repo" checkout -q -B change
  printf 'x\n' >>"$repo/$1"
  git -C "$repo" commit -qam "change $1"
  (cd "$repo" && CHECK_BASE=base scripts/check.sh --plan --changed 2>&1)
}
git -C "$repo" init -q -b base
git -C "$repo" config user.name t; git -C "$repo" config user.email t@example.com
# A global commit.gpgsign or core.hooksPath must not reach the scratch commits.
git -C "$repo" config commit.gpgsign false; git -C "$repo" config core.hooksPath /dev/null
git -C "$repo" add -A && git -C "$repo" commit -qm base
check "body_limit.rs alone runs web" 1 "$(grep -c '"web"' <<<"$(plan_after crates/achilles-server/src/body_limit.rs)")"
check "time-zones.txt alone runs web" 1 "$(grep -c '"web"' <<<"$(plan_after crates/achilles-contacts/data/time-zones.txt)")"
check "an unread crates file alone does not run web" 0 "$(grep -c '"web"' <<<"$(plan_after crates/achilles-server/src/other.rs)")"

if [ "$failures" -gt 0 ]; then echo "web_reads_test: $failures failed, $passed passed"; exit 1; fi
echo "web_reads_test: $passed passed"
