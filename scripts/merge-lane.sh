#!/usr/bin/env bash
# Decides who has to say yes to a change when nobody reads the diff.
#
#   lane: auto    green check + green guard + clean first-pass review is enough to merge
#   lane: owner   a person approves, by reading the plan and the evidence in the pull request
#
#   scripts/merge-lane.sh <base-ref> [--max-lines N]      exit 0 = auto, exit 10 = owner, exit 2 = cannot read the change
#
# A change goes to the owner when it touches a path in .agents/risky-paths (auth, money, tenancy,
# migrations, deletes, deploy), touches a protected path, removes or skips a test, adds a
# suppression or a dependency, looks like it carries a secret, or is too big to trust in one piece.
#
# The change is what the branch adds since its merge base with <base-ref>, so the base's newer
# commits do not count. The rules and the guard come from this script's own directory. In CI,
# .github/workflows/lane.yml runs the copy from the base branch, so a pull request cannot change the
# rules that judge it. Every diff is read with the pinned options of guard-diff.sh.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
top="$(git rev-parse --show-toplevel)" || exit 2
[ -n "$top" ] || { echo "lane: git cannot find the repository root" >&2; exit 2; }
cd "$top" || exit 2
base="${1:?usage: scripts/merge-lane.sh <base-ref> [--max-lines N]}"; shift
max_lines=600
[ "${1:-}" = --max-lines ] && max_lines="${2:?}"
rules="$here/../.agents"
# The same pinned options as guard-diff.sh, which must stay identical to this list.
pins=(--no-renames --no-color --no-ext-diff --no-textconv -a --src-prefix=a/ --dst-prefix=b/
      --diff-algorithm=myers --indent-heuristic --ignore-submodules=none)
# Attributes come from the empty tree, never from the change: a .gitattributes in the change
# (-diff) would otherwise hide lines from the size count. Needs git 2.41 or newer.
attr_tree="$(git hash-object -t tree /dev/null)" || { echo "lane: cannot read an empty attribute tree" >&2; exit 2; }

[ -f "$rules/risky-paths" ] || { echo "lane: $rules/risky-paths is missing" >&2; exit 2; }
mb="$(git merge-base "$base" HEAD)" || { echo "lane: no merge base between $base and HEAD" >&2; exit 2; }
work="$(mktemp -d)" || exit 2
trap 'rm -rf "$work"' EXIT
git --attr-source="$attr_tree" diff "${pins[@]}" -z --name-only "$mb" HEAD -- > "$work/names" \
  || { echo "lane: git cannot list the change since $base" >&2; exit 2; }

reasons=()
# Names only, NUL-separated: a quoted or non-ASCII name stays one path that the patterns can match.
while IFS= read -r pat || [ -n "$pat" ]; do
  case "$pat" in ''|'#'*) continue ;; esac
  # grep exits 2 on a bad pattern: that stops the lane, instead of reading as "nothing risky".
  # -a: a name that is not valid UTF-8 makes grep treat the list as binary and hide the match.
  grep -azE -- "$pat" "$work/names" > "$work/hits"; hit=$?
  [ "$hit" -le 1 ] || { echo "lane: a line of $rules/risky-paths is not a valid regex: $pat" >&2; exit 2; }
  found=0
  while IFS= read -r -d '' f; do reasons+=("risky path: $f"); found=$((found + 1)); done < "$work/hits"
  if [ "$hit" -eq 0 ] && [ "$found" -eq 0 ]; then
    echo "lane: a risky-paths pattern matched a name but no name could be read" >&2; exit 2
  fi
done < "$rules/risky-paths"

guard_err=0
# bash, not the file itself: lane.yml writes the guard out with cat-file, which keeps no exec bit.
guard_out="$(bash "$here/guard-diff.sh" "$base" --max-lines "$max_lines" 2>&1)" || guard_err=$?
while IFS= read -r line; do
  case "$line" in
    "BLOCK "*)                      reasons+=("${line#BLOCK }") ;;
    "WARN  suppression:"*|"WARN  deps:"*|"WARN  size:"*) reasons+=("${line#WARN  }") ;;
  esac
done <<< "$guard_out"

# One policy for "cannot decide": a guard that could not read the change (exit 2) stops the lane
# with exit 2 too, whatever reasons were already found. The workflow fails that check, label or not.
if [ "$guard_err" -eq 2 ]; then
  detail="$(printf '%s\n' "$guard_out" | awk 'NF { line = $0 } END { print line }')"
  echo "lane: guard-diff could not read the change${detail:+: $detail}" >&2
  exit 2
fi

if [ "$guard_err" -ne 0 ]; then
  if [ "$guard_err" -eq 1 ] && grep -Eq '^guard: [1-9][0-9]* block,' <<<"$guard_out"; then
    : # normal BLOCK findings are already in reasons
  else
    detail="$(printf '%s\n' "$guard_out" | awk 'NF { line = $0 } END { print line }')"
    if [ -n "$detail" ]; then
      reasons+=("guard-diff error (exit $guard_err): $detail")
    else
      reasons+=("guard-diff error (exit $guard_err)")
    fi
  fi
fi

if [ "${#reasons[@]}" -eq 0 ]; then
  echo "lane: auto"
  exit 0
fi
echo "lane: owner"
printf '  %s\n' "${reasons[@]}" | sort -u
exit 10
