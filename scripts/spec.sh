#!/usr/bin/env bash
# Reads the specs in docs/specs/, so no model has to open one to learn its state, and checks the
# parts of a spec that a script can check. A spec is one feature: the problem, the scope, and
# examples of "done" that become tests. The copy on the main branch is the approved one: the owner
# approves a spec by merging it, and a worker cannot change it (.agents/protected-paths).
#
#   scripts/spec.sh list                    every spec: its examples, slices, open questions, approval
#   scripts/spec.sh check [slug...]         the shape of every spec, or of the named ones (the gate runs this)
#   scripts/spec.sh examples <slug> [S<n>]  the examples, or only the ones that slice claims
#   scripts/spec.sh ready <slug> [S<n>]     exit 0 when the spec is approved, sliced and has no open question
#   scripts/spec.sh trace <slug> [S<n>] [test|verify]  where each example is checked: a test, a flow,
#                                           or a person; with test or verify, only that kind
#
# A spec is docs/specs/<slug>.md, written from .agents/skills/spec/spec.md. An example is a row
#   | E1 | positive / boundary / negative | situation → what must be true | test / verify / person |
# A test or a flow covers an example by naming it: "<slug> E1" in the test's name. Between the parts,
# and in place of the slug's hyphens, any of - _ . : / # or a space will do, in any letter case, so
# `test("save-draft E1: ...")`, `fn save_draft_e1_...()` and `def test_save_draft_e1_...()` all count.
# An example checked by `verify` is covered only by a flow (a file under verify/ or e2e/ at the top
# of the repository): a unit test that names it does not show the running product. A line that is
# only a comment does not count. "Approved" means on the branch the owner merges into: origin's
# default branch, else main or master; set SPEC_BASE when it has another name.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
dir="${SPEC_DIR:-docs/specs}"
test_file='(\.|_)(test|spec)\.[a-z]+$|(^|/)(tests?|verify|e2e)/|(^|/)test_[^/]+\.py$|_test\.(go|rs|py)$'
flow_file='^(verify|e2e)/'
comment_line='^[^:]*:[[:space:]]*(#|//|/?\*|--|<!--)'
ref="${SPEC_BASE:-}"
if [ -n "$ref" ]; then git rev-parse -q --verify "$ref" >/dev/null 2>&1 || { echo "spec: SPEC_BASE is '$ref', which is not a branch or commit here." >&2; exit 2; }
else
  ref="$(git symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)"
  [ -n "$ref" ] || for r in origin/main origin/master main master; do git rev-parse -q --verify "$r" >/dev/null 2>&1 && { ref="$r"; break; }; done
fi
no_base="no main or master branch here, so nothing can be called approved. Set SPEC_BASE to the branch the owner merges into."

slugs() { [ -d "$dir" ] && find "$dir" -maxdepth 1 -name '*.md' ! -name 'README.md' -printf '%f\n' | sed 's/\.md$//' | sort; }
file() { [ -f "$dir/$1.md" ] || { echo "spec: no $dir/$1.md. Run scripts/spec.sh list to see the specs." >&2; exit 2; }; }
section() {  # file, heading -> the lines under that "## heading"
  awk -v want="$2" '/^## / { h = $0; sub(/^## +/, "", h); sub(/[[:space:]]+$/, "", h); on = (tolower(h) == tolower(want)); next } on' "$1"
}
rows() {  # file, heading, id letter -> that section's table rows, cells trimmed and tab-separated
  section "$1" "$2" | awk -F'|' -v p="^$3[0-9]+\$" '
    /^[[:space:]]*\|/ { id = $2; gsub(/[`*[:space:]]/, "", id)
      if (id ~ p) { out = id; for (i = 3; i < NF; i++) { c = $i; gsub(/^[[:space:]]+|[[:space:]]+$/, "", c); out = out "\t" c }; print out } }'
}
open_questions() {  # file -> how many. One question is a list item or a paragraph, over as many lines as it needs
  section "$1" "Open questions" | awk '
    /^[[:space:]]*(<!--.*-->)?[[:space:]]*$/ || tolower($0) ~ /^[[:space:]]*none\.?[[:space:]]*$/ { inside = 0; next }
    /^ ? ?([-*+]|[0-9]+[.)])[[:space:]]/ || !inside { n++ }
    { inside = 1 }
    END { print n + 0 }'
}
ids_in() { printf '%s' "$1" | grep -oE "$2[0-9]+" | sort -u || true; }
claimed() {  # file, optional slice -> the example ids the slices (or that slice) claim
  rows "$1" "Slices" S | awk -F'\t' -v s="${2:-}" 's == "" || $1 == s { print $3 }' | grep -oE 'E[0-9]+' | sort -u || true
}
approval() {  # slug -> approved | changed | no | nobase
  if [ -z "$ref" ]; then echo nobase
  elif ! git cat-file -e "$ref:$dir/$1.md" 2>/dev/null; then echo no
  elif git diff --quiet "$ref" -- "$dir/$1.md" "$dir/$1" 2>/dev/null; then echo approved
  else echo changed; fi
}

team="$(grep -Ev '^[[:space:]]*(#|$)' .agents/team 2>/dev/null | head -1 | tr -d '[:space:]')"   # full, lean or none
design_kind() { section "$1" "Design" | sed -nE 's/^[-*] Kind: *`?(none|existing pattern|new flow)`?([^a-z].*)?$/\1/p' | head -1; }

check_one() {  # slug -> prints each problem, returns 1 if there is one
  local slug="$1" f="$dir/$1.md" bad=0 h n
  no() { echo "spec: $slug: $1"; bad=1; }
  [[ "$slug" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] || no "the file name is the spec's slug: lower-case words joined by hyphens, like save-draft.md."
  grep -q 'TODO(fill)' "$f" && no "it still has TODO(fill) lines. Fill each one in, or write None."
  for h in "Problem and user" "Scope" "Not in scope" "Design" "Examples of done" "Open questions"; do
    [ -n "$(section "$f" "$h" | grep -Ev '^[[:space:]]*(<!--.*-->)?[[:space:]]*$' | head -1)" ] \
      || no "the section '## $h' is missing or empty. Write it; where there is nothing to say, write None."
  done
  n="$(open_questions "$f")"
  [ "$n" -eq 0 ] || no "$n open question(s). Ask the owner, move each answer into Decisions or an example, then write None. Nobody builds on a guess."

  # The design: a new flow is approved as images kept with the spec, because a link can change after the yes.
  local design img images; design="$(design_kind "$f")"
  case "$design" in
    "") no "the Design section has no '- Kind:' line with none, existing pattern or new flow." ;;
    "existing pattern")
      section "$f" "Design" | grep -qE '^[-*] Kind: *`?existing pattern`?[^a-z]*[A-Za-z]{3}' || no "it says existing pattern and not which. Write the screen it is like: '- Kind: existing pattern: the list of projects'." ;;
    "new flow")
      images="$(section "$f" "Design" | grep -oE "$slug/[A-Za-z0-9._-]+\.(png|jpe?g|webp|svg)" | sort -u)"
      [ -n "$images" ] || no "it is a new flow with no approved image. Choose a prototype, put a capture of each state in $dir/$slug/ and name it in the Design section."
      for img in $images; do [ -s "$dir/$img" ] || no "the Design section names $img, and $dir/$img does not exist."; done ;;
  esac
  case "$team" in full|lean|none|"") ;; *) no ".agents/team says '$team'. Use full, lean or none." ;; esac

  local ex; ex="$(rows "$f" "Examples of done" E)"
  n="$(printf '%s' "$ex" | grep -c . || true)"
  [ "$n" -ge 2 ] || no "it has $n example(s) of done. Write at least two: one that works and one at an edge or one that must be refused."
  local dup; dup="$(printf '%s\n' "$ex" | cut -f1 | sort | uniq -d | tr '\n' ' ')"
  [ -z "${dup// /}" ] || no "example id(s) used twice: $dup. An id is never reused, because tests name it."
  local id kind text by edges=0
  while IFS=$'\t' read -r id kind text by _; do
    [ -n "$id" ] || continue
    case "$kind" in positive) ;; boundary|negative) edges=1 ;; *) no "$id has the kind '$kind'. Use positive, boundary or negative." ;; esac
    case "$by" in test|verify|person) ;; *) no "$id is checked by '$by'. Use test (the gate runs it), verify (a flow drives the running product) or person (the owner looks)." ;; esac
    printf '%s' "$text" | grep -Eq '.+(→|->|=>).+' || no "$id is not a situation and an outcome. Write it as: what happens → what must then be true."
  done <<<"$ex"
  [ "$n" -lt 2 ] || [ "$edges" -eq 1 ] || no "every example is the happy path. Add a boundary or a negative one: the edge is where a builder guesses."

  # Each risk has an example that settles it, or a reason why it cannot happen here.
  local risk answer e
  for risk in "Access" "Bad input" "Same moment" "Data loss" "Load"; do
    answer="$(section "$f" "Risks" | awk -F'|' -v r="$risk" 'index($2, " " r) == 1 { print $3; exit }')"
    if [ -n "$(ids_in "$answer" E)" ]; then
      for e in $(ids_in "$answer" E); do cut -f1 <<<"$ex" | grep -qx "$e" || no "the risk '$risk' names $e, which is not an example in this spec."; done
    elif ! grep -qiE 'none: *.{15}' <<<"$answer"; then
      no "the risk '$risk' has no answer. In the Risks table name the example that settles it, or write 'none: ' and why it cannot happen."
    fi
  done

  local sl; sl="$(rows "$f" "Slices" S)"
  if [ -n "$sl" ]; then
    dup="$(printf '%s\n' "$sl" | cut -f1 | sort | uniq -d | tr '\n' ' ')"
    [ -z "${dup// /}" ] || no "slice id(s) used twice: $dup."
    printf '%s\n' "$sl" | awk -F'\t' -v s="$slug" '{ n = gsub(/E[0-9]+/, "&", $3); if (n > 15) print "spec: " s ": note: slice " $1 " claims " n " examples. If they are not all edges of one behaviour, consider cutting it."
      if (n < 3 && tolower($2) !~ /^polish:/) thin = thin " " $1 }
      END { if (NR > 1 && thin != "") print "spec: " s ": note: few examples in" thin ". Each slice costs a build, a review and a verification: is it a path of its own, or an edge of another slice?" }'
    local all_ex all_sl sid title exs deps d
    all_ex="$(printf '%s\n' "$ex" | cut -f1)"; all_sl="$(printf '%s\n' "$sl" | cut -f1)"
    while IFS=$'\t' read -r sid title exs deps _; do
      [ -n "$sid" ] || continue
      [ -n "$(ids_in "$exs" E)" ] || no "slice $sid claims no example. A slice with no example of done cannot be checked: give it one, or merge it into another slice."
      for e in $(ids_in "$exs" E); do grep -qx "$e" <<<"$all_ex" || no "slice $sid claims $e, which is not an example in this spec."; done
      for d in $(ids_in "${deps:-}" S); do
        [ "$d" != "$sid" ] && grep -qx "$d" <<<"$all_sl" || no "slice $sid depends on $d, which is not another slice of this spec."
      done
    done <<<"$sl"
    # In the lean team the maker builds a plain screen, and the designer finishes it before the release.
    if [ "$team" = lean ] && [ "$design" != none ] && [ -n "$design" ]; then
      printf '%s\n' "$sl" | tail -1 | cut -f2 | grep -qi '^polish:' || no "the last slice is not 'Polish: ...'. In the lean team the designer finishes every feature that has a screen; give that slice the person examples (.agents/skills/feature/team-lean.md)."
    fi
    for e in $all_ex; do grep -qx "$e" <<<"$(claimed "$f")" || no "no slice claims $e. Every example belongs to a slice, or nobody builds it."; done
  fi
  return "$bad"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  list)
    for s in $(slugs); do
      f="$dir/$s.md"; ex="$(rows "$f" "Examples of done" E)"
      printf '%s\texamples %s (test %s, verify %s, person %s)\tslices %s\topen questions %s\t%s\n' "$s" \
        "$(printf '%s' "$ex" | grep -c . || true)" "$(printf '%s\n' "$ex" | awk -F'\t' '$4=="test"' | grep -c . || true)" \
        "$(printf '%s\n' "$ex" | awk -F'\t' '$4=="verify"' | grep -c . || true)" "$(printf '%s\n' "$ex" | awk -F'\t' '$4=="person"' | grep -c . || true)" \
        "$(rows "$f" "Slices" S | grep -c . || true)" "$(open_questions "$f")" "$(approval "$s" | sed "s|^no\$|not on ${ref:-main} yet|;s|^changed\$|changed in this checkout|;s|^nobase\$|no main branch found|")"
    done
    [ -n "$(slugs)" ] || echo "spec: no specs in $dir/. Load the spec skill to write the first one." ;;
  check)
    fail=0; n=0
    for s in ${*:-$(slugs)}; do file "$s"; n=$((n + 1)); check_one "$s" || fail=1; done
    [ "$fail" -eq 0 ] && echo "spec: ok ($n spec(s))"
    exit "$fail" ;;
  examples)
    s="${1:?which spec? scripts/spec.sh list}"; file "$s"; f="$dir/$s.md"
    if [ -n "${2:-}" ]; then
      want="$(claimed "$f" "$2")"; [ -n "$want" ] || { echo "spec: $s has no slice $2 with examples" >&2; exit 1; }
      rows "$f" "Examples of done" E | awk -F'\t' -v want="$want" 'BEGIN { split(want, w, "\n"); for (i in w) ok[w[i]] = 1 } ok[$1] { print $1 "\t" $2 "\t" $4 "\t" $3 }'
    else rows "$f" "Examples of done" E | awk -F'\t' '{ print $1 "\t" $2 "\t" $4 "\t" $3 }'; fi ;;
  ready)
    s="${1:?which spec? scripts/spec.sh list}"; file "$s"; f="$dir/$s.md"
    check_one "$s" || exit 1
    case "$(approval "$s")" in
      nobase) echo "spec: $s: $no_base"; exit 1 ;;
      no) echo "spec: $s is not on $ref yet. The owner approves a spec by merging it: open the pull request for the spec first."; exit 1 ;;
      changed) echo "spec: $s differs from the approved copy on $ref. Rebase onto it, or put the spec change in its own pull request for the owner."; exit 1 ;;
    esac
    n="$(rows "$f" "Slices" S | grep -c . || true)"
    [ "$n" -gt 0 ] || { echo "spec: $s has no slices. Load the slice skill and cut it into slices first."; exit 1; }
    [ -z "${2:-}" ] || [ -n "$(claimed "$f" "$2")" ] || { echo "spec: $s has no slice $2."; exit 1; }
    echo "spec: $s is ready ($(rows "$f" "Examples of done" E | grep -c .) examples, $n slices, approved at $ref $(git rev-parse --short "$ref"))" ;;
  trace)
    s="${1:?which spec? scripts/spec.sh list}"; file "$s"; f="$dir/$s.md"
    slice=""; only=""
    for a in "${@:2}"; do case "$a" in test|verify) only="$a" ;; S[0-9]*) slice="$a" ;; *) echo "spec: trace takes a slice (S1) and test or verify, not '$a'" >&2; exit 2 ;; esac; done
    want=""; [ -z "$slice" ] || { want="$(claimed "$f" "$slice")"; [ -n "$want" ] || { echo "spec: $s has no slice $slice with examples" >&2; exit 1; }; }
    files="$(git ls-files --cached --others --exclude-standard | grep -E "$test_file" || true)"
    slugpat="$(printf '%s' "$s" | sed 's/-/[-_ ]?/g')"
    covered=0; missing=0; person=0
    while IFS=$'\t' read -r id kind text by _; do
      [ -n "$id" ] || continue
      [ -z "$want" ] || grep -qx "$id" <<<"$want" || continue
      [ -z "$only" ] || [ "$by" = "$only" ] || continue
      if [ "$by" = person ]; then person=$((person + 1)); printf '%s\tperson\tthe owner looks: %s\n' "$id" "$text"; continue; fi
      in="$files"; [ "$by" != verify ] || in="$(printf '%s\n' "$files" | grep -E "$flow_file" || true)"
      hits="$(printf '%s\n' "$in" | grep . | xargs -r -d '\n' grep -HiE -- "(^|[^a-z0-9])$slugpat[-_ .:/#]*e${id#E}([^0-9]|\$)" 2>/dev/null | grep -Ev "$comment_line" | cut -d: -f1 | sort -u | paste -sd' ' -)"
      if [ -n "$hits" ]; then covered=$((covered + 1)); printf '%s\t%s\t%s\n' "$id" "$by" "$hits"
      else missing=$((missing + 1)); printf '%s\t%s\tMISSING: %s\n' "$id" "$by" "$text"; fi
    done < <(rows "$f" "Examples of done" E)
    echo "trace: $s${slice:+ $slice}${only:+ ($only only)}: $covered covered, $missing missing, $person for a person"
    [ "$missing" -eq 0 ] || { echo "       Name each missing example in what checks it, for example \"$s E1: ...\": a test for 'test', a flow under verify/ for 'verify'."; exit 1; } ;;
  *) sed -n '2,22p' scripts/spec.sh | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
