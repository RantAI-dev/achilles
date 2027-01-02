#!/usr/bin/env bash
# Keeps count of corrections, so that "the same mistake twice" is something a script can see. A
# correction is anything a person, a reviewer, a flow or production had to put right. The second
# time the same one is logged it is due: it stops being a sentence someone repeats and becomes a
# check. If it comes back after that, the check was too weak, and it is due again.
#
#   scripts/corrections.sh add <key> --found <where> "<what was wrong, one sentence>"
#   scripts/corrections.sh keys                           every key and its count (look here before inventing a key)
#   scripts/corrections.sh due                            the keys that are due to become a check
#   scripts/corrections.sh promote <key> <layer> <path>   record the check that now catches it
#
# <where> is who caught it: owner, review, verify or production.
# <layer> is where the check went, strongest first: codebase (an API that makes the mistake hard to
# write), lint, type, test, flow, prose (a line in AGENTS.md, for judgement no script can make).
# <path> is the file that holds the check. One file per key in .agents/corrections/, one line per
# time it happened, so two pull requests that log different mistakes never conflict.
#
# The repository is public. A finding about security, access or cost, its steps, its effect and where
# it is in the code go only to the maintainer, never into a file, a commit, an issue or a pull
# request. So such a finding is not logged here.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
dir=.agents/corrections
key_ok() { [[ "$1" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || { echo "corrections: a key is lower-case words joined by hyphens, like timer-without-cancel. Got '$1'." >&2; exit 2; }; }
keys() { [ -d "$dir" ] && find "$dir" -maxdepth 1 -name '*.tsv' -printf '%f\n' | sed 's/\.tsv$//' | sort; }
since() {  # key -> how many times it was logged since it was last promoted
  awk -F'\t' '$1 == "# promoted" { n = 0; next } /^[0-9]/ { n++ } END { print n + 0 }' "$dir/$1.tsv"
}
promoted() { grep -c '^# promoted' "$dir/$1.tsv" || true; }

cmd="${1:-}"; shift || true
case "$cmd" in
  add)
    key="${1:?which key? scripts/corrections.sh keys}"; key_ok "$key"; shift
    [ "${1:-}" = --found ] || { echo "usage: scripts/corrections.sh add <key> --found owner|review|verify|production \"<what was wrong>\"" >&2; exit 2; }
    found="${2:-}"; text="${3:-}"
    case "$found" in owner|review|verify|production) ;; *) echo "corrections: --found is who caught it: owner, review, verify or production." >&2; exit 2 ;; esac
    [ -n "$text" ] || { echo "corrections: say what was wrong, in one sentence." >&2; exit 2; }
    mkdir -p "$dir" && printf '%s\t%s\t%s\n' "$(date -u +%F)" "$found" "$(printf '%s' "$text" | tr '\t\n' '  ')" >>"$dir/$key.tsv" \
      || { echo "corrections: could not write $dir/$key.tsv, so nothing was logged." >&2; exit 2; }
    n="$(since "$key")"
    if [ "$(promoted "$key")" -gt 0 ]; then echo "corrections: $key came back after it was turned into a check. That check did not hold: load the improve skill and move it up a layer."
    elif [ "$n" -ge 2 ]; then echo "corrections: $key has now happened $n times. It is due: load the improve skill and turn it into a check."
    else echo "corrections: logged $key (first time)."; fi ;;
  keys)
    for k in $(keys); do
      printf '%s\t%s\t%s\n' "$k" "$(grep -c '^[0-9]' "$dir/$k.tsv" || true)" "$(grep '^[0-9]' "$dir/$k.tsv" | tail -1 | cut -f3)"
    done
    [ -n "$(keys)" ] || echo "corrections: none logged yet" >&2 ;;
  due)
    any=0
    for k in $(keys); do
      n="$(since "$k")"; p="$(promoted "$k")"
      if [ "$p" -gt 0 ] && [ "$n" -ge 1 ]; then any=1; printf '%s\t%s\tcame back after %s\t%s\n' "$k" "$n" "$(grep '^# promoted' "$dir/$k.tsv" | tail -1 | cut -f3,4 | tr '\t' ' ')" "$(grep '^[0-9]' "$dir/$k.tsv" | tail -1 | cut -f3)"
      elif [ "$p" -eq 0 ] && [ "$n" -ge 2 ]; then any=1; printf '%s\t%s\tnot a check yet\t%s\n' "$k" "$n" "$(grep '^[0-9]' "$dir/$k.tsv" | tail -1 | cut -f3)"; fi
    done
    [ "$any" -eq 1 ] || echo "corrections: nothing is due" >&2 ;;
  promote)
    key="${1:?which key? scripts/corrections.sh due}"; key_ok "$key"; layer="${2:-}"; path="${3:-}"
    [ -f "$dir/$key.tsv" ] || { echo "corrections: no such key: $key. Run scripts/corrections.sh keys." >&2; exit 2; }
    case "$layer" in codebase|lint|type|test|flow|prose) ;; *) echo "corrections: the layer is one of codebase, lint, type, test, flow, prose." >&2; exit 2 ;; esac
    [ -n "$path" ] && [ -e "$path" ] || { echo "corrections: name the file that holds the check, and it must exist. Got '${path:-nothing}'." >&2; exit 2; }
    printf '# promoted\t%s\t%s\t%s\n' "$(date -u +%F)" "$layer" "$path" >>"$dir/$key.tsv" \
      || { echo "corrections: could not write $dir/$key.tsv, so nothing was recorded." >&2; exit 2; }
    echo "corrections: $key is now caught by $layer ($path)."
    [ "$layer" != prose ] || echo "             Prose is the weakest layer: a rule a script could check will be broken there. Keep it only for judgement." ;;
  *) sed -n '2,20p' scripts/corrections.sh | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
