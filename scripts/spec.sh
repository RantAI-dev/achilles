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
# A spec has at least one positive and one negative example. Rules that are agreed and not in the
# product yet stand under "## Not built yet" with ids P1, P2. Nothing there is checked or claimed.
# A test or a flow covers an example by naming it: "<slug> E1" in the test's name. Between the parts,
# and in place of the slug's hyphens, any of - _ . : / # or a space will do, in any letter case, so
# `test("save-draft E1: ...")`, `fn save_draft_e1_...()` and `def test_save_draft_e1_...()` all count.
# An example checked by `verify` is covered only by a flow (a file under verify/ or e2e/ at the top
# of the repository): a unit test that names it does not show the running product. A comment, a
# skipped test on the same line and a Markdown file do not count. The script reads line by line, so a
# name inside a multi-line comment still counts, and a skipped call hides another call on its line.
# "Approved" means on the branch the owner merges into: origin's default branch, else main or master;
# set SPEC_BASE when it has another name.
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

# A folder that cannot be read must not look like a folder with no specs.
if [ -e "$dir" ] && ! { [ -d "$dir" ] && [ -r "$dir" ] && [ -x "$dir" ]; }; then echo "spec: $dir is not a folder this script can read." >&2; exit 2; fi
slugs() {
  local f
  for f in "$dir"/*.md; do
    { [ -e "$f" ] || [ -L "$f" ]; } && [ "${f##*/}" != README.md ] && { f="${f##*/}"; echo "${f%.md}"; }
  done | sort
}
file() { [ -f "$dir/$1.md" ] || { echo "spec: no $dir/$1.md. Run scripts/spec.sh list to see the specs." >&2; exit 2; }; }
section() {  # file, heading -> the lines under that "## heading"
  awk -v want="$2" '/^## / { h = $0; sub(/^## +/, "", h); sub(/[[:space:]]+$/, "", h); on = (tolower(h) == tolower(want)); next } on' "$1"
}
rows() {  # file, heading, id letter -> that section's table rows, cells trimmed and tab-separated
  section "$1" "$2" | awk -F'|' -v p="^$3[0-9]+\$" '
    /^[[:space:]]*\|/ { id = $2; gsub(/[`*[:space:]]/, "", id)
      if (id ~ p) { out = id; for (i = 3; i < NF; i++) { c = $i; gsub(/^[[:space:]]+|[[:space:]]+$/, "", c); out = out "\t" c }; print out } }'
}
misnamed() {  # file, heading, id letter -> the ids of the table rows that rows() would not read
  section "$1" "$2" | awk -F'|' -v p="^$3[0-9]+\$" '
    !/^[[:space:]]*\|/ || /^[[:space:]|:-]*$/ { next }   # not a row, or the line under a header
    { id = $2; gsub(/[`*[:space:]]/, "", id); if (tolower(id) != "id" && id !~ p) print (id == "" ? "(no id)" : id) }' \
    | sort -u | paste -sd' ' -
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
images_of() { section "$1" "Design" | grep -oE "$2/[A-Za-z0-9._-]+\.(png|jpe?g|webp|svg)" | sort -u; }  # file, slug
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
      images="$(images_of "$f" "$slug")"
      [ -n "$images" ] || no "it is a new flow with no approved image. Choose a prototype, put a capture of each state in $dir/$slug/ and name it in the Design section."
      for img in $images; do [ -s "$dir/$img" ] || no "the Design section names $img, and $dir/$img does not exist."; done ;;
  esac
  case "$team" in full|lean|none|"") ;; *) no ".agents/team says '$team'. Use full, lean or none." ;; esac

  local ex; ex="$(rows "$f" "Examples of done" E)"
  n="$(printf '%s' "$ex" | grep -c . || true)"
  [ "$n" -ge 2 ] || no "it has $n example(s) of done. Write at least two: one that works and one that must be refused."
  local dup; dup="$(printf '%s\n' "$ex" | cut -f1 | sort | uniq -d | tr '\n' ' ')"
  [ -z "${dup// /}" ] || no "example id(s) used twice: $dup. An id is never reused, because tests name it."
  local stray; stray="$(misnamed "$f" "Examples of done" E)"
  [ -z "$stray" ] || no "row(s) under Examples of done without an E id: $stray. Give each one E1, E2, ...: a row with another id is read by nothing."
  local id kind text by works=0 refused=0
  while IFS=$'\t' read -r id kind text by _; do
    [ -n "$id" ] || continue
    case "$kind" in positive) works=1 ;; boundary) ;; negative) refused=1 ;; *) no "$id has the kind '$kind'. Use positive, boundary or negative." ;; esac
    case "$by" in test|verify|person) ;; *) no "$id is checked by '$by'. Use test (the gate runs it), verify (a flow drives the running product) or person (the owner looks)." ;; esac
    printf '%s' "$text" | grep -Eq '.+(→|->|=>).+' || no "$id is not a situation and an outcome. Write it as: what happens → what must then be true."
  done <<<"$ex"
  [ "$n" -lt 2 ] || [ "$works" -eq 1 ] || no "it has no positive example. Add at least one: what a user does → what then works."
  [ "$n" -lt 2 ] || [ "$refused" -eq 1 ] || no "it has no negative example. Add at least one: what must be refused or must not happen → what then stays true."

  # Rules that are agreed and not in the product yet. Nothing checks them, so nothing may lean on one.
  local later planned
  later="$(rows "$f" "Not built yet" P)"
  dup="$(printf '%s\n' "$later" | cut -f1 | sort | uniq -d | tr '\n' ' ')"
  [ -z "${dup// /}" ] || no "id(s) used twice under Not built yet: $dup. A P id is never reused."
  while IFS=$'\t' read -r id kind text _; do
    [ -n "$id" ] || continue
    grep -Eq '.+(→|->|=>).+' <<<"$text" || no "$id is not a situation and an outcome. Write it as: what happens → what must then be true."
  done <<<"$later"
  stray="$(misnamed "$f" "Not built yet" P)"
  [ -z "$stray" ] || no "row(s) under Not built yet without a P id: $stray. Give each one P1, P2, ...: a row with another id is read by nothing."
  planned="$(printf '%s\n' "$later" | cut -f1 | grep . | paste -sd'|' -)"
  stray="$({ [ -z "$planned" ] || { section "$f" "Risks"; section "$f" "Slices"; } | grep '^[[:space:]]*|' | grep -owE "$planned"
             rows "$f" "Slices" S | cut -f3 | grep -owE 'P[0-9]+'
             # An answer that lists examples holds ids. One that starts with "none:" may speak of a P95.
             section "$f" "Risks" | awk -F'|' '/^[[:space:]]*\|/ { print $3 }' | grep -viE '^[[:space:]]*none:' | grep -wE 'E[0-9]+' | grep -owE 'P[0-9]+'
           } | sort -u | tr '\n' ' ')"
  [ -z "${stray// /}" ] || no "Risks or Slices name $stray, which is not built yet. Name E ids only: move the row into Examples of done first."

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
    printf '%s\n' "$sl" | awk -F'\t' -v s="$slug" 'tolower($2) == "already in the product" { next } { n = gsub(/E[0-9]+/, "&", $3); if (n > 15) print "spec: " s ": note: slice " $1 " claims " n " examples. If they are not all edges of one behaviour, consider cutting it."
      if (n < 3 && tolower($2) !~ /^polish:/) thin = thin " " $1 }
      END { if (NR > 1 && thin != "") print "spec: " s ": note: few examples in" thin ". Each slice costs a build, a review and a verification: is it a path of its own, or an edge of another slice?" }'
    local all_ex all_sl sid title exs deps d order=""
    all_ex="$(printf '%s\n' "$ex" | cut -f1)"; all_sl="$(printf '%s\n' "$sl" | cut -f1)"
    while IFS=$'\t' read -r sid title exs deps _; do
      [ -n "$sid" ] || continue
      [ -n "$(ids_in "$exs" E)" ] || no "slice $sid claims no example. A slice with no example of done cannot be checked: give it one, or merge it into another slice."
      for e in $(ids_in "$exs" E); do grep -qx "$e" <<<"$all_ex" || no "slice $sid claims $e, which is not an example in this spec."; done
      for d in $(ids_in "${deps:-}" S); do
        [ "$d" != "$sid" ] && grep -qx "$d" <<<"$all_sl" || no "slice $sid depends on $d, which is not another slice of this spec."
        order+="$d $sid"$'\n'
      done
    done <<<"$sl"
    printf '%s' "$order" | tsort >/dev/null 2>&1 || no "slices depend on each other in a circle, so none of them can be built first."
    # In the lean team the maker builds a plain screen, and the designer finishes it before the release.
    # A feature that was in the product before its spec is finished already: the Polish slice is asked for
    # only when a row outside "Already in the product" gives a person something to look at.
    local built look
    built="$(printf '%s\n' "$sl" | awk -F'\t' 'tolower($2) == "already in the product" { print $3 }' | grep -oE 'E[0-9]+' || true)"
    look="$(printf '%s\n' "$ex" | awk -F'\t' '$4 == "person" { print $1 }' | grep -vxF "$built" || true)"
    if [ "$team" = lean ] && [ "$design" != none ] && [ -n "$design" ] && { [ -z "$built" ] || [ -n "$look" ]; }; then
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
    [ "$n" -gt 0 ] || { echo "spec: $s has no slices. For a feature that is in the product already, that is complete. For new work, load the slice skill and cut it into slices first."; exit 1; }
    [ -z "${2:-}" ] || [ -n "$(claimed "$f" "$2")" ] || { echo "spec: $s has no slice $2."; exit 1; }
    if [ "$(design_kind "$f")" = "new flow" ]; then
      for img in $(images_of "$f" "$s"); do
        grep -qE '^100(644|755) blob [0-9a-f]+ +[1-9]' <<<"$(git ls-tree -l "$ref" -- "$dir/$img")" \
          || { echo "spec: $s: the design image $img is not on $ref as a file with content. Commit it in the spec's pull request: the owner approves it by merging."; exit 1; }
      done
    fi
    echo "spec: $s is ready ($(rows "$f" "Examples of done" E | grep -c .) examples, $n slices, approved at $ref $(git rev-parse --short "$ref"))" ;;
  trace)
    s="${1:?which spec? scripts/spec.sh list}"; file "$s"; f="$dir/$s.md"
    slice=""; only=""
    for a in "${@:2}"; do case "$a" in test|verify) only="$a" ;; S[0-9]*) slice="$a" ;; *) echo "spec: trace takes a slice (S1) and test or verify, not '$a'" >&2; exit 2 ;; esac; done
    want=""; [ -z "$slice" ] || { want="$(claimed "$f" "$slice")"; [ -n "$want" ] || { echo "spec: $s has no slice $slice with examples" >&2; exit 1; }; }
    files="$(git ls-files --cached --others --exclude-standard | grep -E "$test_file" | grep -vi '\.md$' || true)"
    slugpat="$(printf '%s' "$s" | sed 's/-/[-_ ]?/g')"
    # A skipped test proves nothing. The x in xit( must not be the end of a longer word.
    skip_line='^[^:]*:.*(\.(skip|todo|fixme)[[:space:]]*[.(]|#\[ignore|@(pytest\.mark|unittest)\.skip|\bt\.Skip(Now)?\()|^[^:]*(:|:.*[^A-Za-z0-9_])x(it|test|describe)\('
    covered=0; missing=0; person=0
    while IFS=$'\t' read -r id kind text by _; do
      [ -n "$id" ] || continue
      [ -z "$want" ] || grep -qx "$id" <<<"$want" || continue
      [ -z "$only" ] || [ "$by" = "$only" ] || continue
      if [ "$by" = person ]; then person=$((person + 1)); printf '%s\tperson\tthe owner looks: %s\n' "$id" "$text"; continue; fi
      in="$files"; [ "$by" != verify ] || in="$(printf '%s\n' "$files" | grep -E "$flow_file" || true)"
      # No "-" before the slug: not-save-draft is another spec. A match must survive cutting off a comment.
      named="${slugpat}[-_ .:/#]*e${id#E}([^0-9]|\$)"
      hits="$(printf '%s\n' "$in" | grep . | xargs -r -d '\n' grep -HiE -- "(^|[^a-z0-9-])$named" 2>/dev/null \
        | grep -Ev "$comment_line" | grep -Ev "$skip_line" | sed -E 's~([[:space:];{})])(//|/\*).*~\1~; s~[[:space:]]#[[:space:]].*~~' \
        | grep -iE "^[^:]*(:|:.*[^a-z0-9-])$named" | cut -d: -f1 | sort -u | paste -sd' ' -)"
      if [ -n "$hits" ]; then covered=$((covered + 1)); printf '%s\t%s\t%s\n' "$id" "$by" "$hits"
      else missing=$((missing + 1)); printf '%s\t%s\tMISSING: %s\n' "$id" "$by" "$text"; fi
    done < <(rows "$f" "Examples of done" E)
    echo "trace: $s${slice:+ $slice}${only:+ ($only only)}: $covered covered, $missing missing, $person for a person"
    [ "$missing" -eq 0 ] || { echo "       Name each missing example in what checks it, for example \"$s E1: ...\": a test for 'test', a flow under verify/ for 'verify'."; exit 1; } ;;
  *) sed -n '2,26p' scripts/spec.sh | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
