#!/usr/bin/env bash
# Tests for the workflow scripts (spec.sh, feature-map.sh, corrections.sh, red-green.sh and
# verify.sh). Every case runs a copy of the script in a temporary repository, never in this one:
# several cases hand it input that would delete files.
#
#   tests/scripts/workflow_scripts_test.sh   exit 0 when every case passes
#   WORKFLOW_SEED=<checkout>                 copy the scripts from that checkout instead, to show
#                                            that the cases fail on a reverted fix
set -uo pipefail
# A git hook exports GIT_DIR and related variables. Unset every GIT_* variable so each git call
# below resolves the repository it runs in, and ignore the owner's global and system git config.
while IFS= read -r v; do unset "$v"; done < <(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p')
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME="workflow test" GIT_AUTHOR_EMAIL="workflow-test@example.invalid"
export GIT_COMMITTER_NAME="workflow test" GIT_COMMITTER_EMAIL="workflow-test@example.invalid"
unset SPEC_DIR SPEC_BASE FEATURE_DIR EVIDENCE_DIR VERIFY_BUDGET VERIFY_TAIL
root="$(cd "$(dirname "$0")/../.." && pwd)"
seed="${WORKFLOW_SEED:-$root}"
tmp="$(mktemp -d)" || exit 2
tmp="$(cd "$tmp" && pwd -P)"
trap 'chmod -R u+rwX "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
passed=0; failures=0; n=0; out=""; rc=0

check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1))
  else failures=$((failures + 1)); echo "FAIL [$1] expected '$2', got '$3'"; printf '%s\n' "$out" | sed 's/^/    /'; fi
}
has() { if grep -qF -- "$2" <<<"$1"; then echo 1; else echo 0; fi; } # has <text> <needle>

# repo: a new repository on main with the scripts. Stops the whole test unless git resolves the
# current directory to it, so no script ever runs against another repository.
repo() {
  n=$((n + 1)); local dir="$tmp/repo$n"
  mkdir -p "$dir/scripts" && cd "$dir" && git init -q -b main . || exit 2
  [ "$(git rev-parse --absolute-git-dir)" = "$dir/.git" ] || { echo "not in $dir; stopping" >&2; exit 2; }
  cp "$seed"/scripts/{spec,feature-map,corrections,red-green,verify}.sh scripts/ || exit 2
  chmod +x scripts/*.sh
}
commit() { git add -A && git commit -qm "${1:-test}" || exit 2; }
run() { out="$("$@" 2>&1)"; rc=$?; }

# ---- spec.sh ------------------------------------------------------------------------------------
spec() { # spec: writes a finished spec named good into docs/specs/
  mkdir -p docs/specs
  cat >docs/specs/good.md <<'EOF'
# Spec: good

## Problem and user
A person needs it.

## Scope
- One thing.

## Not in scope
None.

## Design

- Kind: none

## Examples of done

| ID | Kind | Example | Checked by |
|---|---|---|---|
| E1 | positive | they do it → it is done | test |
| E2 | negative | they may not → it is refused | test |

## Risks

| Risk | Answer |
|---|---|
| Access: who may not | E2 |
| Bad input: empty | E2 |
| Same moment: twice | none: nothing here can be done a second time |
| Data loss: erased | none: nothing is stored by this one thing |
| Load: many | none: the P95 of one row read for each user |

## Open questions

None.

## Slices

| Slice | What a user can do after it | Examples | Depends on |
|---|---|---|---|
| S1 | Do it | E1 E2 | - |
EOF
}
not_built() { # not_built <row...>: adds the "Not built yet" section before Open questions
  local rows; rows="$(printf '%s\n' "$@")"
  awk -v rows="$rows" '/^## Open questions/ { print "## Not built yet\n\n| ID | Kind | Example | Will be checked by |\n|---|---|---|---|\n" rows "\n" } 1' \
    docs/specs/good.md >docs/specs/good.tmp && mv docs/specs/good.tmp docs/specs/good.md
}
edit() { sed -i "$1" docs/specs/good.md; }

repo; spec; run scripts/spec.sh check
check "a finished spec passes" 0 "$rc"

repo; spec; edit 's/| E2 | negative |/| E2 | boundary |/'; run scripts/spec.sh check
check "a spec with no negative example is refused" 1 "$rc"
check "the refusal asks for a negative example" 1 "$(has "$out" "no negative example")"

repo; spec; edit 's/| E1 | positive |/| E1 | boundary |/'; run scripts/spec.sh check
check "a spec with no positive example is refused" 1 "$rc"

repo; spec; not_built '| P1 | negative | later → it is refused | test |'; run scripts/spec.sh check
check "a row under Not built yet passes, and no slice claims it" 0 "$rc"

repo; spec; not_built '| P1 | negative | later → no | test |' '| P1 | positive | then → yes | test |'; run scripts/spec.sh check
check "a P id used twice is refused" 1 "$rc"
check "the P id used twice is named" 1 "$(has "$out" "P1")"

repo; spec; not_built '| P1 | negative | later it is refused | test |'; run scripts/spec.sh check
check "a P row without an outcome is refused" 1 "$rc"

repo; spec; not_built '| P1 | negative | later → no | test |'; edit 's/^| Access: who may not | E2 |/| Access: who may not | E2 P1 |/'
run scripts/spec.sh check
check "a P id in Risks is refused" 1 "$rc"

repo; spec; not_built '| P1 | negative | later → no | test |'; edit 's/| E1 E2 | - |/| E1 E2 P1 | - |/'; run scripts/spec.sh check
check "a P id in Slices is refused" 1 "$rc"

repo; spec; not_built '| E3 | negative | later → it is refused | test |'; run scripts/spec.sh check
check "a row under Not built yet without a P id is refused" 1 "$rc"
repo; spec; not_built '| | negative | later → it is refused | test |'; run scripts/spec.sh check
check "a row under Not built yet with no id is refused" 1 "$rc"
for id in P1 S9 ''; do
  repo; spec; edit "/^| E2 | negative/a | $id | positive | they undo it → it is undone | test |"; run scripts/spec.sh check
  check "a row under Examples of done with the id '$id' is refused" 1 "$rc"
  check "the refusal of the id '$id' names the section" 1 "$(has "$out" "under Examples of done without an E id: ${id:-(no id)}.")"
done
repo; spec; edit 's/^| Access: who may not | E2 |/| Access: who may not | E2 P8 |/'; run scripts/spec.sh check
check "a P id beside examples in Risks is refused without a P row" 1 "$rc"
repo; spec; edit 's/| E1 E2 | - |/| E1 | S2 |/'; echo '| S2 | Undo it | E2 | S1 |' >>docs/specs/good.md; run scripts/spec.sh check
check "two slices that depend on each other are refused" 1 "$rc"

repo; spec; edit 's/| E1 E2 | - |/| E1 | - |/'; echo '| S2 | Undo it | E2 | S1 |' >>docs/specs/good.md; run scripts/spec.sh check
check "a slice after another one passes" 0 "$rc"

# A spec of a feature that was in the product before it: a rule that is not built yet moves into
# "Examples of done" with the next unused E id, and a slice of its own claims it.
existing() { # existing: a lean team, a feature with a screen, one P row and no slice
  spec; mkdir -p .agents; echo lean >.agents/team
  edit 's/^- Kind: none/- Kind: existing pattern: the list of projects/'; edit '/^| S1 |/d'
}
moved() { # moved <checked by>: the P row is now E3, claimed by a new slice
  edit "s/^| E2 | negative |.*/&\n| E3 | negative | later → it is refused | $1 |/"
  printf '| S1 | Already in the product | E1 E2 | - |\n| S2 | Refuse it later | E3 | S1 |\n' >>docs/specs/good.md
}
repo; existing; not_built '| P1 | negative | later → it is refused | test |'; run scripts/spec.sh check
check "a spec of a feature that exists passes with no slice" 0 "$rc"
repo; existing; moved test; commit; run scripts/spec.sh check
check "a moved row passes beside Already in the product" 0 "$rc"
check "Already in the product is not called thin" 0 "$(has "$out" "few examples in S1")"
run scripts/spec.sh ready good
check "a spec with a moved row is ready" 0 "$rc"
run scripts/spec.sh ready good S2
check "its new slice is ready" 0 "$rc"
repo; existing; moved person; run scripts/spec.sh check
check "a new row that a person checks still asks for the Polish slice" 1 "$rc"
repo; existing; moved test; edit 's/| Already in the product |/| Make it |/'; run scripts/spec.sh check
check "without Already in the product the Polish slice is still asked for" 1 "$rc"
repo; existing; moved test; edit 's/| E1 E2 | - |/| E1 | - |/'; run scripts/spec.sh check
check "an E row that no slice claims is still refused" 1 "$rc"

# trace: only a test that runs, and that names this spec, covers an example.
traced() { # traced <name> <want exit code> <line of a test file>
  repo; spec; mkdir -p tests; printf '%s\n' 'test("good E2: refused", () => {});' "$3" >tests/a.test.ts
  run scripts/spec.sh trace good
  check "$1" "$2" "$rc"
}
traced "trace: a test's name covers" 0 'test("good E1: done", () => {});'
traced "trace: a function's name covers" 0 'fn good_e1_done() {}'
traced "trace: a name at the start of a line covers" 0 'good_e1() { true; }'
traced "trace: a comment behind code does not cover" 1 'setup(); // good E1'
traced "trace: a shell comment behind code does not cover" 1 'true # good E1'
traced "trace: a skipped test does not cover" 1 'test.skip("good E1: done", () => {});'
traced "trace: a skipped test with a space does not cover" 1 'test.skip ("good E1: done", () => {});'
traced "trace: a todo does not cover" 1 'test.todo("good E1: done");'
traced "trace: an xit does not cover" 1 'xit("good E1: done", () => {});'
traced "trace: another spec's name does not cover" 1 'test("not-good E1: done", () => {});'
traced "trace: a URL in the name does not hide it" 0 'test("good E1: opens a // b", () => {});'

repo; spec; mkdir -p tests; echo '- good E1 good E2 failed' >tests/findings.md; run scripts/spec.sh trace good
check "trace: a note in a Markdown file does not cover" 1 "$rc"
check "trace: and neither example counts" 1 "$(has "$out" "0 covered, 2 missing")"

# ready: a new flow is approved with its images, so they are on the base branch.
flow_spec() { spec; edit 's|^- Kind: none|- Kind: new flow\n- ![empty](good/empty.png)|'; mkdir -p docs/specs/good; }
repo; flow_spec; commit; echo png >docs/specs/good/empty.png; run scripts/spec.sh ready good
check "ready: a design image that is not committed is refused" 1 "$rc"
repo; flow_spec; echo png >docs/specs/good/empty.png; commit; run scripts/spec.sh ready good
check "ready: a design image on the base branch passes" 0 "$rc"
repo; flow_spec; mkdir docs/specs/good/empty.png; echo png >docs/specs/good/empty.png/a; commit; run scripts/spec.sh ready good
check "ready: a folder is not a design image" 1 "$rc"
repo; flow_spec; echo png >docs/specs/good/real; ln -s real docs/specs/good/empty.png; commit; run scripts/spec.sh ready good
check "ready: a link is not a design image" 1 "$rc"

# A failing find, or a folder that cannot be read, is not "no specs".
repo; spec; edit 's/^None\.$/Who decides?/'; mkdir bin; printf '#!/bin/sh\nexit 1\n' >bin/find; chmod +x bin/find
run env PATH="$PWD/bin:$PATH" scripts/spec.sh check
check "a failing find does not pass an unfinished spec" 1 "$rc"
if [ "$(id -u)" -ne 0 ]; then
  repo; spec; chmod 000 docs/specs; run scripts/spec.sh check; chmod 755 docs/specs
  check "a spec folder that cannot be read fails" 2 "$rc"
fi

# ---- feature-map.sh -----------------------------------------------------------------------------
feature() { # feature <flow> [spec]
  mkdir -p docs/features docs/specs verify
  echo true >verify/f.sh; echo true >docs/specs/good.md; echo x >notes.md
  printf '# Thing\n\n- Where: Sidebar > Thing\n- Spec: %s\n- Flow: %s\n\n## Must be true\n\n- It is (E1).\n' \
    "${2:-docs/specs/good.md}" "$1" >docs/features/thing.md
}
mapped() { # mapped <name> <want exit code> <flow> [spec]
  repo; feature "$3" "${4:-}"; ln -s /etc/hostname verify/link.sh
  run scripts/feature-map.sh check
  check "$1" "$2" "$rc"
}
mapped "feature map: a flow under verify/ passes" 0 'verify/f.sh'
mapped "feature map: none yet passes" 0 'none yet'
mapped "feature map: a folder as flow is refused" 1 '.'
mapped "feature map: a file outside the repository is refused" 1 '/etc/hostname'
mapped "feature map: a folder under verify/ is refused" 1 'verify/'
mapped "feature map: a symlink is refused" 1 'verify/link.sh'
mapped "feature map: a path that leaves verify/ is refused" 1 'verify/../notes.md'
mapped "feature map: a spec outside docs/specs/ is refused" 1 'none yet' 'notes.md'
repo; feature 'verify/link/x.sh'; mkdir other; echo true >other/x.sh; ln -s ../other verify/link; run scripts/feature-map.sh check
check "feature map: a flow through a linked folder is refused" 1 "$rc"
repo; feature 'none yet' 'docs/specs/link/x.md'; mkdir other; echo x >other/x.md; ln -s ../../other docs/specs/link; run scripts/feature-map.sh check
check "feature map: a spec through a linked folder is refused" 1 "$rc"
repo; feature 'verify/missing.sh'; mkdir bin; printf '#!/bin/sh\nexit 1\n' >bin/find; chmod +x bin/find
run env PATH="$PWD/bin:$PATH" scripts/feature-map.sh check
check "a failing find does not pass a broken feature map" 1 "$rc"

# ---- corrections.sh -----------------------------------------------------------------------------
repo; run scripts/corrections.sh add a-key --found review "x"
check "a correction is logged" 0 "$rc"
repo; mkdir -p .agents/corrections/a-key.tsv; run scripts/corrections.sh add a-key --found review "x"
check "a write that fails exits 2" 2 "$rc"
check "a write that fails is not reported as logged" 0 "$(has "$out" "logged a-key")"
if [ "$(id -u)" -ne 0 ]; then
  repo; mkdir -p .agents/corrections; echo x >check.sh; echo '2027-01-01' >.agents/corrections/a-key.tsv
  chmod a-w .agents/corrections/a-key.tsv; run scripts/corrections.sh promote a-key test check.sh
  check "a promote that cannot be written exits 2" 2 "$rc"
  check "a promote that cannot be written is not reported" 0 "$(has "$out" "is now caught")"
fi

# ---- red-green.sh -------------------------------------------------------------------------------
# A helper under __tests__/ belongs to the branch's tests, so the base run has it too. Nothing else
# changed, so the test passes at the base and proves nothing.
repo; echo x >a.txt; commit; git switch -qc pr; mkdir -p src/__tests__/support
echo true >src/__tests__/support/h.sh; echo '. src/__tests__/support/h.sh' >src/__tests__/b.test.sh; commit
run scripts/red-green.sh main -- bash src/__tests__/b.test.sh
check "red-green: a new helper under __tests__/ does not make a test red" 1 "$rc"
check "red-green: it says the test already passes" 1 "$(has "$out" "already pass on main")"

# A test that was renamed and changed is a changed test.
repo; mkdir tests; printf 'true\n%.0s' 1 2 3 4 5 6 7 8 >tests/old.sh; echo no >value; commit
git switch -qc pr; git mv tests/old.sh tests/new.sh; echo 'grep -q yes value' >>tests/new.sh; echo yes >value; commit
run scripts/red-green.sh main -- bash tests/new.sh
check "red-green: a renamed and changed test is run" 0 "$rc"

# ---- verify.sh ----------------------------------------------------------------------------------
verifiable() { # a repository whose verify.sh is set to a command line product with one flow
  repo; mkdir -p docs verify; echo true >verify/f.sh; echo keep >docs/tracked.md
  sed -i -e 's/^SURFACE="TODO"/SURFACE="cli"/' -e 's|^verify_flows() { :; }|verify_flows() { ls verify/*.sh; }|' \
    -e 's|^verify_run()   { return 1; }|verify_run()   { echo seen >"$EVIDENCE_DIR/a.txt"; }|' scripts/verify.sh
  printf '.evidence/\n' >.gitignore; commit
}
there() { if [ -e "$1" ]; then echo 1; else echo 0; fi; }

verifiable; run scripts/verify.sh
check "verify: a passing flow passes" 0 "$rc"
check "verify: the manifest says pass" 1 "$(has "$(cat .evidence/MANIFEST.txt)" "result: pass")"

verifiable; echo mine >docs/draft.md; run env EVIDENCE_DIR=docs scripts/verify.sh
check "verify: a folder with tracked files is refused" 2 "$rc"
check "verify: the uncommitted file is still there" 1 "$(there docs/draft.md)"
check "verify: the tracked file is still there" 1 "$(there docs/tracked.md)"

for bad in .git .git/hooks ./.git .GIT; do
  verifiable; run env EVIDENCE_DIR="$bad" scripts/verify.sh
  check "verify: EVIDENCE_DIR=$bad is refused" 2 "$rc"
  check "verify: the repository is still there after $bad" 1 "$(there .git/HEAD)"
done

verifiable; mkdir -p "$tmp/outside$n/ev"; echo precious >"$tmp/outside$n/ev/x"; ln -s "$tmp/outside$n" link
run env EVIDENCE_DIR=link/ev scripts/verify.sh
check "verify: a path through a symlink is refused" 2 "$rc"
check "verify: the file behind the symlink is still there" 1 "$(there "$tmp/outside$n/ev/x")"

verifiable; echo '- good: did it twice → it broke' >verify/findings.md; run scripts/verify.sh
check "verify: an open finding fails" 1 "$rc"
check "verify: and the manifest says fail" 1 "$(has "$(cat .evidence/MANIFEST.txt)" "result: fail")"

verifiable; sed -i 's|^verify_run()   .*|verify_run()   { :; }|' scripts/verify.sh; run scripts/verify.sh
check "verify: a flow that leaves nothing fails" 1 "$rc"
check "verify: and its manifest says fail" 1 "$(has "$(cat .evidence/MANIFEST.txt)" "result: fail")"

# A folder this script did not fill may hold somebody's work.
verifiable; mkdir drafts; echo mine >drafts/a.md; run env EVIDENCE_DIR=drafts scripts/verify.sh
check "verify: a folder it did not make is refused" 2 "$rc"
check "verify: the draft is still there" 1 "$(there drafts/a.md)"
verifiable; mkdir kept; echo mine >kept/keep.txt; echo 'Files in this delivery' >kept/MANIFEST.txt; run env EVIDENCE_DIR=kept scripts/verify.sh
check "verify: a folder with somebody else's manifest is refused" 2 "$rc"
check "verify: the file beside that manifest is still there" 1 "$(there kept/keep.txt)"
verifiable; mkdir kept; echo mine >kept/keep.txt; echo 'result: not finished' >own.txt; ln -s ../own.txt kept/MANIFEST.txt; run env EVIDENCE_DIR=kept scripts/verify.sh
check "verify: a folder whose manifest is a link is refused" 2 "$rc"
check "verify: the file beside the linked manifest is still there" 1 "$(there kept/keep.txt)"
verifiable; mkdir empty; run env EVIDENCE_DIR=empty scripts/verify.sh
check "verify: an empty folder is used" 0 "$rc"
run env EVIDENCE_DIR=empty scripts/verify.sh
check "verify: its own folder is used again" 0 "$rc"
verifiable; cp scripts/verify.sh verify.keep
sed -i 's|^verify_run()   .*|verify_run()   { echo half >"$EVIDENCE_DIR/a.txt"; kill -9 $$; }|' scripts/verify.sh
run scripts/verify.sh; cp verify.keep scripts/verify.sh; run scripts/verify.sh
check "verify: a folder left by a run that was cut off is used again" 0 "$rc"
verifiable; echo 'result: not finished' >docs/MANIFEST.txt; git rm -q --cached docs/tracked.md; run env EVIDENCE_DIR=docs scripts/verify.sh
check "verify: a folder with committed files that left the index is refused" 2 "$rc"
check "verify: the committed file is still there" 1 "$(there docs/tracked.md)"

# What cannot be emptied, made or written down is not a pass.
verifiable; sed -i 's|^verify_run()   .*|verify_run()   { echo seen >"$EVIDENCE_DIR/a.txt"; rm -f "$EVIDENCE_DIR/MANIFEST.txt"; mkdir "$EVIDENCE_DIR/MANIFEST.txt"; }|' scripts/verify.sh
run scripts/verify.sh
check "verify: a manifest that cannot be written exits 2" 2 "$rc"
check "verify: and is not a pass" 0 "$(has "$out" "verify: PASS")"
if [ "$(id -u)" -ne 0 ]; then
  verifiable; run scripts/verify.sh; echo old >.evidence/stale; chmod 555 .evidence; run scripts/verify.sh; chmod 755 .evidence
  check "verify: a folder that cannot be emptied exits 2" 2 "$rc"
  check "verify: and old evidence is not a pass" 0 "$(has "$out" "verify: PASS")"
  verifiable; mkdir ro; chmod 555 ro; run env EVIDENCE_DIR=ro/ev scripts/verify.sh; chmod 755 ro
  check "verify: a folder that cannot be made exits 2" 2 "$rc"
fi

echo "workflow_scripts_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
