#!/usr/bin/env bash
# What the lead runs on a worker's branch before reading a single line of the diff. It answers the
# questions a model reviewer is bad at and a script is perfect at: did the change stay in scope,
# did it touch something protected, and did it quietly weaken a gate?
#
#   scripts/guard-diff.sh <base-ref> [--scope '<regex of allowed paths>'] [--max-lines N]
#
# BLOCK findings fail the script (exit 1). WARN findings are for the reviewer to judge. Exit 2 means
# the change could not be read at all.
#
# The change is what the branch adds since its merge base with <base-ref>, so the base's newer
# commits do not count. The protected paths come from this script's own .agents directory: in CI,
# .github/workflows/lane.yml runs the copy from the base branch (see merge-lane.sh).
#
# Every diff is read with the options in `pins`: no rename or copy detection (a rename is a delete
# and an add), no colour, no external or textconv driver, text for every file (a -diff or binary
# attribute in .gitattributes would hide the lines), and one diff algorithm. The answer must not
# depend on the user's git config or on the pull request's own attributes. merge-lane.sh keeps the
# same list; change both together.
set -uo pipefail
# One byte is one character, so a pattern such as [^/]* also matches a name or a line that is not
# valid UTF-8. A path is a path: a name that starts with ":(top)" is not pathspec magic.
export LC_ALL=C GIT_LITERAL_PATHSPECS=1
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
top="$(git rev-parse --show-toplevel)" || exit 2
[ -n "$top" ] || { echo "guard: git cannot find the repository root" >&2; exit 2; }
cd "$top" || exit 2

base="${1:?usage: scripts/guard-diff.sh <base-ref> [--scope '<regex>'] [--max-lines N]}"; shift
scope=""; max_lines=600
while [ $# -gt 0 ]; do
  case "$1" in
    --scope) scope="$2"; shift 2 ;;
    --max-lines) max_lines="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
git rev-parse --verify -q "$base" >/dev/null || { echo "guard: base ref '$base' not found" >&2; exit 2; }
rules="$here/../.agents"
[ -f "$rules/protected-paths" ] || { echo "guard: $rules/protected-paths is missing" >&2; exit 2; }
mb="$(git merge-base "$base" HEAD)" || { echo "guard: no merge base between '$base' and HEAD" >&2; exit 2; }
pins=(--no-renames --no-color --no-ext-diff --no-textconv -a --src-prefix=a/ --dst-prefix=b/
      --diff-algorithm=myers --indent-heuristic --ignore-submodules=none)
# Attributes come from the empty tree, never from the change: a .gitattributes in the change
# (-diff) would otherwise hide lines, and --numstat ignores -a. Needs git 2.41 or newer.
attr_tree="$(git hash-object -t tree /dev/null)" || { echo "guard: cannot read an empty attribute tree" >&2; exit 2; }

blocks=0; warns=0
block() { echo "BLOCK $1"; blocks=$((blocks + 1)); }
warn()  { echo "WARN  $1"; warns=$((warns + 1)); }

test_file='(\.|_)(test|spec)\.[a-z]+$|(^|/)tests?/|^(verify|e2e)/|(^|/)test_[^/]+\.py$|_test\.(go|rs|py)$'
flow_file='^(verify|e2e)/'
note_file='^(verify|e2e)/.*\.md$'
test_decl='^\s*((test|it|describe)(\.each)?\(|#\[(tokio::)?test|def test_|func Test)'
# Counted on its own: a new #[sqlx::test] must not make up for a removed test of another kind.
sqlx_decl='^\s*#\[sqlx::test'
skip_pat='\.(skip|only|todo)\(|\b(xit|xdescribe|xtest)\(|#\[ignore|@pytest\.mark\.(skip|xfail)|\bt\.Skip\('
suppress_pat='(eslint|oxlint)-disable|biome-ignore|@ts-(ignore|expect-error|nocheck)|#!?\[(allow|expect)\(|cfg_attr\(.*\b(allow|expect)\(|\bshape-allow\b|jscpd:ignore|# *type: *ignore|# *noqa|\bas any\b|--no-verify'
secret_pat='AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|\bsk-[A-Za-z0-9_-]{24,}|\bghp_[A-Za-z0-9]{36}|\bxox[baprs]-[A-Za-z0-9-]{10,}'
deps_file='(^|/)(package\.json|bun\.lock|pnpm-lock\.yaml|package-lock\.json|Cargo\.toml|Cargo\.lock|pyproject\.toml|uv\.lock|requirements[^/]*\.txt|go\.(mod|sum)|\.gitmodules)$'

work="$(mktemp -d)" || exit 2
trap 'rm -rf "$work"' EXIT
# lane_read <out> <git diff args...>: the change into a file. A git failure stops here, so it can
# never read as an empty change.
lane_read() {
  local out="$1"; shift
  git -c core.attributesFile=/dev/null --attr-source="$attr_tree" diff "${pins[@]}" "$@" "$mb" HEAD -- >"$out" 2>"$work/err" || {
    echo "guard: git diff failed: $(head -n 1 "$work/err")" >&2; exit 2; }
}
# test_cases <rev> <path> <pattern>: the declarations in the file at <rev>, zero when the path is
# missing or not a regular file. Counted from the two blobs, so a diff's alignment cannot hide a
# lost test. A regular file that cannot be read fails (the caller stops with exit 2).
test_cases() {
  local entry mode shown rc
  git ls-tree -z "$1" -- "$2" > "$work/tree" || return 1
  [ -s "$work/tree" ] || { echo 0; return 0; }
  IFS= read -r -d '' entry < "$work/tree" || return 1
  mode="${entry%% *}"; shown="${entry#*$'\t'}"
  [ "$shown" = "$2" ] || { echo 0; return 0; }
  case "$mode" in 100644|100755) ;; *) echo 0; return 0 ;; esac
  git cat-file blob "$1:$2" > "$work/blob" || return 1
  grep -acE -- "$3" "$work/blob" > "$work/count"; rc=$?
  [ "$rc" -le 1 ] || return 1
  cat "$work/count"
}
# file_lines <rev> <path>: line count of the regular file at <rev>, zero when missing or not a
# regular file. Counted from the two blobs, so diff alignment or attributes cannot hide a shortened flow.
file_lines() {
  local entry mode shown
  git ls-tree -z "$1" -- "$2" > "$work/tree" || return 1
  [ -s "$work/tree" ] || { echo 0; return 0; }
  IFS= read -r -d '' entry < "$work/tree" || return 1
  mode="${entry%% *}"; shown="${entry#*$'\t'}"
  [ "$shown" = "$2" ] || { echo 0; return 0; }
  case "$mode" in 100644|100755) ;; *) echo 0; return 0 ;; esac
  git cat-file blob "$1:$2" > "$work/blob" || return 1
  awk 'END { print NR + 0 }' "$work/blob"
}
# name_grep <out> <in> <grep args...>: filters a NUL-separated name list into <out>. A grep
# failure past "no match" stops the guard, instead of reading as "nothing matched".
name_grep() {
  local out="$1" in="$2"; shift 2
  grep -azE "$@" "$in" > "$out"; local rc=$?
  [ "$rc" -le 1 ] || { echo "guard: cannot match the changed names" >&2; exit 2; }
}

lane_read "$work/names" -z --name-only
changed=()
while IFS= read -r -d '' f; do changed+=("$f"); done < "$work/names"
[ "${#changed[@]}" -gt 0 ] || { echo "guard: no committed changes since $base"; exit 1; }

# 1. Scope
if [ -n "$scope" ]; then
  name_grep "$work/outside" "$work/names" -v -- "$scope"
  while IFS= read -r -d '' f; do block "scope: $f is outside the brief's scope"; done < "$work/outside"
fi

# 2. Protected paths (one regex per line in .agents/protected-paths). One grep tells whether any
# pattern matches a changed name; only then is each pattern tried, to name the one that matched.
grep -Ev '^(#|$)' "$rules/protected-paths" > "$work/protected.txt"; rc=$?
[ "$rc" -le 1 ] || { echo "guard: cannot read $rules/protected-paths" >&2; exit 2; }
mapfile -t protected < "$work/protected.txt"
if [ "${#protected[@]}" -gt 0 ]; then
  printf '%s\n' "${protected[@]}" > "$work/protected.re" || { echo "guard: cannot write the patterns" >&2; exit 2; }
  # grep exits 2 on a bad pattern: that stops the guard, instead of reading as "nothing protected".
  # -a: a name that is not valid UTF-8 makes grep treat the list as binary and hide the match.
  grep -azqE -f "$work/protected.re" "$work/names"; hit=$?
  [ "$hit" -le 1 ] || { echo "guard: a line of $rules/protected-paths is not a valid regex" >&2; exit 2; }
  if [ "$hit" -eq 0 ]; then
    before_blocks=$blocks
    for pat in "${protected[@]}"; do
      name_grep "$work/hits" "$work/names" -- "$pat"
      while IFS= read -r -d '' f; do block "protected: $f matches '$pat' (needs the owner's sign-off)"; done \
        < "$work/hits"
    done
    [ "$blocks" -gt "$before_blocks" ] \
      || { echo "guard: protected-paths matched a changed name but no name could be read" >&2; exit 2; }
  fi
fi

# 3. Tests deleted or thinned. A rename is a delete and an add, so a test moved out of the tests is
# deleted here. A type change (a regular file replaced by a symlink) counts as a change to keep its cases.
lane_read "$work/deleted" -z --name-only --diff-filter=D
name_grep "$work/hits" "$work/deleted" -- "$test_file"
# A note beside the flows is not a test: settling the last finding may delete verify/findings.md.
name_grep "$work/gone-tests" "$work/hits" -v -- "$note_file"
while IFS= read -r -d '' f; do block "tests: $f was deleted"; done < "$work/gone-tests"
lane_read "$work/changed-tests" -z --name-only --diff-filter=MT
name_grep "$work/hits" "$work/changed-tests" -- "$test_file"
while IFS= read -r -d '' f; do
  lost=0
  for decl in "$test_decl" "$sqlx_decl"; do
    before="$(test_cases "$mb" "$f" "$decl")" || { echo "guard: cannot count the test cases in $f at the base" >&2; exit 2; }
    after="$(test_cases HEAD "$f" "$decl")" || { echo "guard: cannot count the test cases in $f at the head" >&2; exit 2; }
    [ "$before" -le "$after" ] || lost=$((lost + before - after))
  done
  [ "$lost" -eq 0 ] || block "tests: $f lost $lost test case(s)"
  # A flow has no test declarations to count, so count its lines: one that got shorter checks less.
  printf '%s\n' "$f" > "$work/fname" || { echo "guard: cannot write changed file name" >&2; exit 2; }
  # Notes beside the flows, such as verify/findings.md, are not flows.
  if [[ "$f" != *.md ]] && grep -aEq -- "$flow_file" "$work/fname"; then
    before_lines="$(file_lines "$mb" "$f")" || { echo "guard: cannot count the lines in $f at the base" >&2; exit 2; }
    after_lines="$(file_lines HEAD "$f")" || { echo "guard: cannot count the lines in $f at the head" >&2; exit 2; }
    [ "$before_lines" -gt "$after_lines" ] && block "tests: the flow $f got shorter by $((before_lines - after_lines)) line(s) (a flow that checks less needs the owner's sign-off)"
  fi
done < "$work/hits"

# 4-6. Added lines: skips, suppressions, secrets. Inside a hunk a line that starts with "+++ " is
# content, not a file header, so it is scanned like any other added line.
lane_read "$work/patch" -U0
# NUL bytes are dropped first: awk implementations differ on them, and a dropped byte only joins
# the text on either side, so a pattern split by one is still found. Both steps write files, so a
# failure stops here instead of reading as "no added lines".
tr -d '\000' < "$work/patch" > "$work/text" || { echo "guard: cannot read the patch" >&2; exit 2; }
awk '
  /^diff --git /                   { inhunk = 0; next }
  /^@@ /                           { inhunk = 1; split($3, a, ","); n = substr(a[1], 2) + 0; next }
  !inhunk && /^\+\+\+ /            { file = substr($0, 7); next }
  inhunk && /^\+/                  { printf "%s:%d\t%s\n", file, n, substr($0, 2); n++ }
' "$work/text" > "$work/added" || { echo "guard: cannot read the added lines" >&2; exit 2; }
# One grep over every added line first: the per-line checks below run only on lines that match one
# of the three patterns, so a large move (24,000 lines) does not fork a grep for every line.
grep -aE -- "$secret_pat|$skip_pat|$suppress_pat" "$work/added" > "$work/suspects"; rc=$?
[ "$rc" -le 1 ] || { echo "guard: cannot scan the added lines" >&2; exit 2; }
# line_has <pattern>: whether the line in $work/line matches. It reads a file, not a here-string:
# bash reports a here-string it could not write as 1, the same as "no match".
line_has() {
  grep -aEq -- "$1" "$work/line"; local rc=$?
  [ "$rc" -le 1 ] || { echo "guard: cannot scan an added line" >&2; exit 2; }
  return "$rc"
}
while IFS= read -r line; do
  loc="${line%%$'\t'*}"; text="${line#*$'\t'}"
  printf '%s\n' "$text" > "$work/line" || { echo "guard: cannot write an added line" >&2; exit 2; }
  if line_has "$secret_pat"; then block "secret: $loc looks like a credential"
  elif line_has "$skip_pat"; then block "skip: $loc: $(printf '%s' "$text" | cut -c1-100)"
  elif line_has "$suppress_pat"; then warn "suppression: $loc: $(printf '%s' "$text" | cut -c1-100)"
  fi
done < "$work/suspects"

# 7. Dependencies
name_grep "$work/hits" "$work/names" -- "$deps_file"
while IFS= read -r -d '' f; do warn "deps: $f changed — a new dependency needs the owner's approval"; done \
  < "$work/hits"
# A submodule commit (mode 160000) is a dependency too, also when .gitmodules does not change.
lane_read "$work/raw" --raw
grep -aE '^:(160000 |[0-7]{6} 160000 )' "$work/raw" > "$work/hits"; rc=$?
[ "$rc" -le 1 ] || { echo "guard: cannot read the changed modes" >&2; exit 2; }
while IFS= read -r line; do warn "deps: submodule ${line#*$'\t'} changed — a new dependency needs the owner's approval"; done \
  < "$work/hits"

# 8. Size: added and removed lines, with renames already split into a delete and an add. git counts
# no lines in a file it reads as binary (one NUL byte is enough), so such a file has no known size
# unless its name says that it is an image, a font or other media.
lane_read "$work/numstat" --numstat
binary_file='\.(png|jpe?g|gif|webp|avif|ico|icns|woff2?|ttf|otf|wasm|pdf|mp3|mp4|m4a|webm|ogg|wav|zip|gz|docx|xlsx|pptx)"?$'
awk '$1 == "-" { sub(/^-\t-\t/, ""); print }' "$work/numstat" > "$work/binary" || { echo "guard: cannot read the sizes" >&2; exit 2; }
grep -aivE -- "$binary_file" "$work/binary" > "$work/hits"; rc=$?
[ "$rc" -le 1 ] || { echo "guard: cannot read the binary files" >&2; exit 2; }
while IFS= read -r line; do warn "size: $line reads as binary, so its changed lines cannot be counted"; done < "$work/hits"
lines=$(awk '$1 != "-" { s += $1 + $2 } END { print s + 0 }' "$work/numstat") \
  || { echo "guard: cannot count the changed lines" >&2; exit 2; }
[ "$lines" -gt "$max_lines" ] && warn "size: $lines changed lines (limit $max_lines) — review quality drops on large diffs; split it"

# 9. Uncommitted work
dirty="$(git status --porcelain)" || { echo "guard: cannot read the working tree status" >&2; exit 2; }
[ -n "$dirty" ] && warn "dirty: uncommitted changes are not part of what you are reviewing"

echo "guard: $blocks block, $warns warn (${#changed[@]} files, $lines lines)"
[ "$blocks" -eq 0 ]
