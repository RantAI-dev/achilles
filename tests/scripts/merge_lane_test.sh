#!/usr/bin/env bash
# Tests for the merge lane (scripts/merge-lane.sh and scripts/guard-diff.sh) in temporary
# repositories. Each case builds a base branch with the lane's files, commits one change on a pull
# request branch, and runs the base's copy of the lane the way .github/workflows/lane.yml does.
# Every case expects one answer: auto (exit 0) or owner (exit 10).
#
#   tests/scripts/merge_lane_test.sh   exit 0 when every case passes
#   LANE_SEED=<checkout>               seed the base with that checkout's lane files instead, to
#                                      show that the cases fail on a reverted fix
set -uo pipefail
# A git hook exports GIT_DIR and related variables. Unset every GIT_* variable so each git call
# below resolves the repository it runs in, and ignore the owner's global and system git config.
while IFS= read -r v; do unset "$v"; done < <(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p')
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME="lane test" GIT_AUTHOR_EMAIL="lane-test@example.invalid"
export GIT_COMMITTER_NAME="lane test" GIT_COMMITTER_EMAIL="lane-test@example.invalid"
root="$(cd "$(dirname "$0")/../.." && pwd)"
seed="${LANE_SEED:-$root}"
tmp="$(mktemp -d)" || exit 2
tmp="$(cd "$tmp" && pwd -P)"
trap 'rm -rf "$tmp"' EXIT
passed=0; failures=0; n=0; last_out=""

# The files lane.yml writes out from the base branch. The lane reads nothing else.
lane_files=(scripts/merge-lane.sh scripts/guard-diff.sh .agents/risky-paths .agents/protected-paths)

# guard_repo: stops the whole test unless git resolves the current directory to a repository under
# $tmp. It must not run in a subshell, because only the main shell's exit ends the test.
guard_repo() {
  case "$(git rev-parse --absolute-git-dir 2>/dev/null)" in
    "$tmp"/*) return 0 ;;
  esac
  echo "merge_lane_test: git does not resolve $PWD to a repository under $tmp; stopping" >&2
  exit 2
}

# template: builds once a repository on main with the lane files and a few ordinary files.
template() {
  local dir="$tmp/template" f
  mkdir -p "$dir" && cd "$dir" || return 1
  git init -q -b main . || return 1
  guard_repo
  for f in "${lane_files[@]}"; do mkdir -p "$(dirname "$f")" && cp "$seed/$f" "$f" || return 1; done
  mkdir -p apps/web/src/lib tests/contract migrations docs
  printf 'export const app = 1;\n' > apps/web/src/app.ts
  printf 'it("keeps", () => {});\nit("also keeps", () => {});\n' > apps/web/src/lib/foo.test.ts
  printf 'it("contract", () => {});\n' > tests/contract/auth.contract.test.ts
  printf 'create table a ();\n' > migrations/0001_init.sql
  printf '# Notes\n' > docs/notes.md
  mkdir -p verify e2e crates/app/tests .agents/skills/verify
  printf 'step 1\nstep 2\nstep 3\n' > e2e/login.sh
  printf -- '- a: did x\n- b: did y\n' > verify/findings.md
  printf '# Verify\n' > .agents/skills/verify/SKILL.md
  printf '# Flows\n' > e2e/README.md
  printf '#[test]\nfn a() {}\n' > crates/app/tests/unit.rs
  printf 'step 1\nstep 2\nstep 3\n' > verify/auth.ts
  printf '#[sqlx::test]\nasync fn keeps_one() {}\n#[sqlx::test]\nasync fn keeps_two() {}\n' > crates/app/tests/db.rs
  git add -A && git commit -qm "test base"
}

# new_case <dir>: a copy of the template, on a pull request branch cut from main.
new_case() {
  [ -d "$tmp/template" ] || template || return 1
  cp -a "$tmp/template" "$1" && cd "$1" && guard_repo && git switch -q -c pr
}

# lane_run <dir>: the base's copy of the lane, written out with cat-file as lane.yml writes it,
# run in the pull request checkout. Its output goes to stdout.
lane_run() {
  local dir="$1" copy="$1.lane" f
  rm -rf "$copy" && mkdir -p "$copy" || return 99
  for f in "${lane_files[@]}"; do
    mkdir -p "$copy/$(dirname "$f")" || return 99
    git -C "$dir" cat-file blob "main:$f" > "$copy/$f" || return 99
  done
  (cd "$dir" && bash "$copy/scripts/merge-lane.sh" main 2>&1)
}

# judge <name> <auto|owner|error> <exit code> <output>: counts one case.
judge() {
  local name="$1" want="$2" rc="$3" out="$4" ok=0 line
  case "$want" in
    auto)  [ "$rc" = 0 ] && ok=1 ;;
    owner) [ "$rc" = 10 ] && ok=1 ;;
    error) [ "$rc" = 2 ] && ok=1 ;;
  esac
  if [ "$ok" = 1 ]; then
    passed=$((passed + 1))
  else
    failures=$((failures + 1))
    echo "FAIL [$name] expected $want, got exit $rc:"
    while IFS= read -r line; do echo "    $line"; done <<<"$out"
  fi
}

# expect <name> <auto|owner> <change>: makes the change on the pull request branch (shell commands,
# run in its checkout) and judges the lane's answer.
expect() {
  local name="$1" want="$2" change="$3" dir out rc
  n=$((n + 1)); dir="$tmp/case$n"
  if ! new_case "$dir" || ! (eval "$change" && git add -A && git commit -qm "test change"); then
    failures=$((failures + 1)); echo "FAIL [$name] the change could not be made"; return
  fi
  out="$(lane_run "$dir")"; rc=$?
  last_out="$out"
  judge "$name" "$want" "$rc" "$out"
}

# A pull request cut before main moved. main's newer commit adds a protected test, which the
# pull request does not have: that is main's change, not the pull request's.
dir="$tmp/behind"
if new_case "$dir" && (printf '# More notes\n' >> docs/notes.md && git add -A && git commit -qm "test pr" \
    && git switch -q main && mkdir -p tests/contract && printf 'it("new", () => {});\n' > tests/contract/new.test.ts \
    && git add -A && git commit -qm "test main" && git switch -q pr); then
  out="$(lane_run "$dir")"; rc=$?
  judge "a pull request behind main is judged by its own change" auto "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [a pull request behind main] the change could not be made"
fi

# A base whose protected-paths has a line that is not a regex: the guard cannot read the change
# (exit 2), and the lane stops with exit 2 too instead of reading the change as harmless.
dir="$tmp/badrule"
if { [ -d "$tmp/template" ] || template; } && cp -a "$tmp/template" "$dir" && cd "$dir" && guard_repo \
    && (printf '[unclosed\n' >> .agents/protected-paths && git add -A \
    && git commit -qm "test main" && git switch -q -c pr && printf '# Notes\nMore.\n' >> docs/notes.md \
    && git add -A && git commit -qm "test pr"); then
  out="$(lane_run "$dir")"; rc=$?
  judge "a bad line in the base's protected-paths is an error, not auto" error "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [a bad line in the base's protected-paths] the change could not be made"
fi

# A base whose risky-paths has a line that is not a regex: the lane itself cannot decide (exit 2).
dir="$tmp/badrisky"
if { [ -d "$tmp/template" ] || template; } && cp -a "$tmp/template" "$dir" && cd "$dir" && guard_repo \
    && (printf '[unclosed\n' >> .agents/risky-paths && git add -A \
    && git commit -qm "test main" && git switch -q -c pr && printf '# Notes\nMore.\n' >> docs/notes.md \
    && git add -A && git commit -qm "test pr"); then
  out="$(lane_run "$dir")"; rc=$?
  judge "a bad line in the base's risky-paths is an error, not auto" error "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [a bad line in the base's risky-paths] the change could not be made"
fi

# A base whose risky-paths ends without a newline: the last pattern is still a pattern.
dir="$tmp/nonewline"
if { [ -d "$tmp/template" ] || template; } && cp -a "$tmp/template" "$dir" && cd "$dir" && guard_repo \
    && (printf '^docs/secret\\.md$' >> .agents/risky-paths && git add -A \
    && git commit -qm "test main" && git switch -q -c pr && printf 'secret\n' > docs/secret.md \
    && git add -A && git commit -qm "test pr"); then
  out="$(lane_run "$dir")"; rc=$?
  judge "a risky-paths line without a trailing newline is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [a risky-paths line without a trailing newline] the change could not be made"
fi

expect "a harmless change is auto" auto \
  "printf '# Notes\nMore.\n' >> docs/notes.md && printf 'export const app = 2;\n' > apps/web/src/app.ts"
expect "a non-ASCII name outside the protected paths is auto" auto \
  "printf 'x\n' > 'docs/café.md'"
hostile="git config diff.renames copies && git config color.ui always && git config diff.external /bin/false && git config diff.noprefix true"
expect "a harmless change under a hostile git config is auto" auto \
  "$hostile && printf 'export const app = 2;\n' > apps/web/src/app.ts"
expect "a skip under a hostile git config is owner" owner \
  "$hostile && printf 'it.skip(\"later\", () => {});\n' >> apps/web/src/lib/foo.test.ts"
expect "renaming a protected file is owner" owner \
  "mkdir -p docs/old && git mv tests/contract/auth.contract.test.ts docs/old/x.txt"
expect "renaming a protected file under diff.renames=copies is owner" owner \
  "git config diff.renames copies && mkdir -p docs/old && git mv tests/contract/auth.contract.test.ts docs/old/x.txt"
expect "renaming a test out of the tests is owner" owner \
  "mkdir -p docs/old && git mv apps/web/src/lib/foo.test.ts docs/old/foo.txt"
expect "renaming a migration is owner" owner \
  "mkdir -p docs/old && git mv migrations/0001_init.sql docs/old/init.txt"
expect "editing merge-lane.sh is owner" owner \
  "printf '# edited\n' >> scripts/merge-lane.sh"
expect "replacing both lane scripts is owner" owner \
  "printf 'echo \"lane: auto\"\nexit 0\n' > scripts/merge-lane.sh && cp scripts/merge-lane.sh scripts/guard-diff.sh"
expect "removing a line from protected-paths is owner" owner \
  "grep -vxF '^tests/contract/' .agents/protected-paths > .agents/p.tmp && mv .agents/p.tmp .agents/protected-paths"
expect "a quoted protected file name is owner" owner \
  "printf 'it(\"x\", () => {});\n' > 'tests/contract/café.test.ts'"
expect "a test replaced by a symlink loses its cases and is owner" owner \
  "ln -sfn ../../docs/notes.md apps/web/src/lib/foo.test.ts"
expect "a test removed is owner" owner \
  "printf 'it(\"keeps\", () => {});\n' > apps/web/src/lib/foo.test.ts"
expect "a test removed under a -diff attribute is owner" owner \
  "printf '*.test.ts -diff\n' > .gitattributes && printf 'it(\"keeps\", () => {});\n' > apps/web/src/lib/foo.test.ts"
expect "a skip on a line that starts with ++ is owner" owner \
  "printf '++ it.skip(\"later\", () => {});\n' >> docs/notes.md"
expect "a skip in a file with a NUL byte is owner" owner \
  "printf 'it(\"x\", () => {});\0it.skip(\"y\", () => {});\n' > apps/web/src/lib/bin.test.ts"
expect "a migration with a non-UTF-8 name is owner" owner \
  "f=\$(printf 'migrations/9999_z\377.sql') && printf 'create table z ();\n' > \"\$f\""
# The base carries a -diff attribute: the change adds 700 lines the attribute would hide from
# --numstat, and the lane must still count them.
dir="$tmp/attrsize"
if { [ -d "$tmp/template" ] || template; } && cp -a "$tmp/template" "$dir" && cd "$dir" && guard_repo \
    && (printf '*.ts -diff\n' > .gitattributes && git add -A \
    && git commit -qm "test main" && git switch -q -c pr \
    && seq 1 700 | xargs -n 1 printf 'export const v%s = 1;\n' > apps/web/src/big.ts \
    && git add -A && git commit -qm "test pr"); then
  out="$(lane_run "$dir")"; rc=$?
  judge "a large file under a base -diff attribute is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [a large file under a base -diff attribute] the change could not be made"
fi
expect "a change that adds a file named HEAD is auto" auto \
  "printf 'x\n' > HEAD"
expect "a .gitmodules change is owner" owner \
  "printf '[submodule \"x\"]\n\tpath = vendor/x\n' > .gitmodules"
expect "changing .gitattributes is owner" owner \
  "printf '*.ts diff\n' > .gitattributes"
expect "emptying both rule files and changing a protected file is owner" owner \
  ": > .agents/risky-paths && : > .agents/protected-paths && printf 'it(\"contract v2\", () => {});\n' > tests/contract/auth.contract.test.ts"
expect "a skip at the end of a very long line is owner" owner \
  "head -c 3000000 /dev/zero | tr '\000' 'x' > docs/long.md && printf ' it.skip(\"y\", () => {});\n' >> docs/long.md"

# The pattern groups that only the added-line scan finds. The words are split here, so that this
# file does not match them itself.
expect "an added credential is owner" owner \
  "printf 'const k = \"AKIA%s\";\n' ABCDEFGHIJKLMNOP >> apps/web/src/app.ts"
expect "an added suppression is owner" owner \
  "printf '// @ts-%s\n' ignore >> apps/web/src/app.ts"
expect "a risky file with a non-UTF-8 name is owner" owner \
  "f=\$(printf 'infra/a\377b.tf') && mkdir -p infra && printf 'x\n' > \"\$f\""
expect "a dependency file with a non-UTF-8 name is owner" owner \
  "f=\$(printf 'requirements\377.txt') && printf 'x\n' > \"\$f\""
expect "emptying both rule files and changing a risky file is owner, for the risky rule" owner \
  ": > .agents/risky-paths && : > .agents/protected-paths && mkdir -p infra && printf 'x\n' > infra/x.tf"
case "$last_out" in *"risky path: infra/x.tf"*) passed=$((passed + 1)) ;;
  *) failures=$((failures + 1)); echo "FAIL [the risky rule comes from the base] no risky path reason" ;; esac
expect "a source file with a NUL byte has no known size and is owner" owner \
  "{ printf 'const a = 1;\\0\n'; seq 1 700; } > apps/web/src/nul.ts"
expect "a new image is auto" auto \
  "mkdir -p apps/web/public && head -c 300000 /dev/urandom > apps/web/public/a.png"
expect "a submodule commit without .gitmodules is owner" owner \
  "git update-index --add --cacheinfo 160000,\$(git rev-parse HEAD),vendor/x && mkdir -p vendor/x && git -C vendor/x init -q && git -C vendor/x commit -q --allow-empty -m 'test module'"

# Test files whose names look like pathspec magic. The base holds each with two cases.
magic_base() {
  local f
  { [ -d "$tmp/template" ] || template; } && cp -a "$tmp/template" "$1" && cd "$1" && guard_repo || return 1
  for f in ':(top)x.test.ts' ':(glob)x.test.ts' ':!x.test.ts'; do
    printf 'it("a", () => {});\nit("b", () => {});\n' > "$f" || return 1
  done
  git add -A && git commit -qm "test main" && git switch -q -c pr
}
i=0
for f in ':(top)x.test.ts' ':(glob)x.test.ts' ':!x.test.ts'; do
  for want in owner auto; do
    i=$((i + 1)); dir="$tmp/magic$i"
    if [ "$want" = owner ]; then text='it("a", () => {});\n'
    else text='it("a", () => {});\nit("b", () => {});\nit("c", () => {});\n'; fi
    # shellcheck disable=SC2059 # the text is a format on purpose
    if magic_base "$dir" && printf "$text" > "$f" && git add -A && git commit -qm "test pr"; then
      out="$(lane_run "$dir")"; rc=$?
      judge "$f with a test $([ "$want" = owner ] && echo lost || echo added) is $want" "$want" "$rc" "$out"
    else
      failures=$((failures + 1)); echo "FAIL [$f] the change could not be made"
    fi
  done
done

# Rule files that exist but cannot be read: the lane cannot decide. Root reads every file.
if [ "$(id -u)" != 0 ]; then
  for f in risky-paths protected-paths; do
    dir="$tmp/unreadable-$f"
    if new_case "$dir" && mkdir -p infra && printf 'x\n' > infra/x.tf && git add -A && git commit -qm "test pr" \
        && lane_run "$dir" >/dev/null; [ -f "$dir.lane/.agents/$f" ]; then
      chmod 000 "$dir.lane/.agents/$f"
      out="$(cd "$dir" && bash "$dir.lane/scripts/merge-lane.sh" main 2>&1)"; rc=$?
      chmod 600 "$dir.lane/.agents/$f"
      judge "an unreadable $f is an error" error "$rc" "$out"
    else
      failures=$((failures + 1)); echo "FAIL [an unreadable $f] the change could not be made"
    fi
  done
fi

# Run where git finds no repository root (inside .git), with HOME set to the checkout: cd "" must
# not continue there.
dir="$tmp/notop"
if new_case "$dir" && lane_run "$dir" >/dev/null; [ -d "$dir.lane" ]; then
  out="$(cd "$dir/.git" && HOME="$dir" bash "$dir.lane/scripts/merge-lane.sh" main 2>&1)"; rc=$?
  judge "a run outside a work tree is an error" error "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [a run outside a work tree] the case could not be made"
fi

# Two merge bases: main and the pull request each merged the other's commit. A diff from one base
# can hide what the merge changes.
dir="$tmp/crossed"
if new_case "$dir" && (printf 'a\n' > docs/a.md && git add -A && git commit -qm "test a" \
    && git switch -q main && printf 'b\n' > docs/b.md && git add -A && git commit -qm "test b" \
    && b="$(git rev-parse HEAD)" && git merge -q --no-edit pr && git switch -q pr && git merge -q --no-edit "$b" \
    && printf 'c\n' > docs/c.md && git add -A && git commit -qm "test c"); then
  out="$(lane_run "$dir")"; rc=$?
  judge "a branch with two merge bases is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [two merge bases] the change could not be made"
fi

# Verification flows under verify/: deleting or shortening a flow needs owner sign-off;
# extending a flow stays in the auto lane.
dir="$tmp/verify-del"
if new_case "$dir" && rm verify/auth.ts && git add -A && git commit -qm "test del flow"; then
  out="$(lane_run "$dir")"; rc=$?
  judge "deleting a flow in verify/ is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [verify-del] the change could not be made"
fi

dir="$tmp/verify-short"
if new_case "$dir" && printf 'step 1\nstep 2\n' > verify/auth.ts && git add -A && git commit -qm "test shorten flow"; then
  out="$(lane_run "$dir")"; rc=$?
  judge "shortening a flow in verify/ is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [verify-short] the change could not be made"
fi

dir="$tmp/verify-grow"
if new_case "$dir" && printf 'step 1\nstep 2\nstep 3\nstep 4\n' > verify/auth.ts && git add -A && git commit -qm "test extend flow"; then
  out="$(lane_run "$dir")"; rc=$?
  judge "extending a flow in verify/ is auto" auto "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [verify-grow] the change could not be made"
fi

# sqlx::test counts as a test declaration, and #[expect(...)] counts as a suppression.
dir="$tmp/sqlx-drop"
if new_case "$dir" && printf '#[sqlx::test]\nasync fn keeps_one() {}\n' > crates/app/tests/db.rs && git add -A && git commit -qm "test drop sqlx"; then
  out="$(lane_run "$dir")"; rc=$?
  judge "dropping a sqlx::test case is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [sqlx-drop] the change could not be made"
fi

dir="$tmp/rust-expect"
if new_case "$dir" && printf '#[expect(dead_code)]\nfn helper() {}\n' > crates/app/src_helper.rs && git add -A && git commit -qm "test rust expect"; then
  out="$(lane_run "$dir")"; rc=$?
  judge "adding #[expect(...)] is owner" owner "$rc" "$out"
else
  failures=$((failures + 1)); echo "FAIL [rust-expect] the change could not be made"
fi

# #[sqlx::test] is counted on its own, so a new one cannot stand in for a removed test.
expect "a #[test] swapped for a #[sqlx::test] is owner" owner \
  "printf '#[sqlx::test]\\nasync fn unrelated() {}\\n' > crates/app/tests/unit.rs"
expect "adding a #[sqlx::test] beside a #[test] is auto" auto \
  "printf '#[sqlx::test]\\nasync fn more() {}\\n' >> crates/app/tests/unit.rs"

# Flows are the files under verify/ and e2e/ at the top of the repository, and nothing else.
expect "deleting a flow in e2e/ is owner" owner "rm e2e/login.sh"
expect "shortening a flow in e2e/ is owner" owner "printf 'step 1\\n' > e2e/login.sh"
expect "deleting a file in .agents/skills/verify/ is auto" auto "rm .agents/skills/verify/SKILL.md"
expect "a settled line in verify/findings.md is auto" auto "printf -- '- a: did x\\n' > verify/findings.md"

expect "deleting verify/findings.md is auto" auto "rm verify/findings.md"
expect "deleting a note in e2e/ is auto" auto "rm e2e/README.md"

# Every way of switching a lint off goes to the owner.
expect "adding #[cfg_attr(.., allow(..))] is owner" owner \
  "printf '#[cfg_attr(test, allow(dead_code))]\\nfn helper() {}\\n' > crates/app/helper.rs"
expect "adding a shape-allow comment is owner" owner "printf '// shape-allow: one long table\\n' >> apps/web/src/app.ts"
expect "adding a jscpd:ignore comment is owner" owner "printf '/* jscpd:ignore-start */\\n' >> apps/web/src/app.ts"

echo "merge_lane_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
