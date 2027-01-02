#!/usr/bin/env bash
# Tests for check_migrations and for the repo-check steps of scripts/check.sh: migration
# versions must be unique and sort after main's newest, and every repo step must run even
# when its script or data file is missing. The functions are extracted with sed and sourced
# in subshells; this test never runs the real scripts/check.sh.
#
#   tests/scripts/repo_checks_test.sh      exit 0 when every case passes
set -uo pipefail
# A git hook exports GIT_DIR; the fixture repos below must not inherit it.
# shellcheck disable=SC2046 # each name is its own argument to unset
unset $(git rev-parse --local-env-vars) GIT_PREFIX
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0; passed=0
check() { # check <name> <want> <got>
  if [ "$2" = "$3" ]; then passed=$((passed + 1)); else echo "FAIL [$1] expected '$2', got '$3'"; failures=$((failures + 1)); fi
}
named() { # named <text> <needle>: 1 when the text contains the needle
  if grep -qF -- "$2" <<<"$1"; then echo 1; else echo 0; fi
}

# ---- Part 1: check_migrations against a temporary git fixture ----
sed -n '/^check_migrations()/,/^}/p' "$root/scripts/check.sh" >"$work/check_migrations.sh"
sed -n '/^check_rules()/,/^}/p' "$root/scripts/check.sh" >"$work/check_rules.sh"

mig_rc=0; mig_out=""
run_migrations() { # run_migrations <fixture> <BASE_REF>
  mig_out="$(cd "$1" && BASE_REF="$2" bash -c '. "$1"; check_migrations' _ "$work/check_migrations.sh" 2>&1)"; mig_rc=$?
}
new_mig_repo() { # new_mig_repo <dir>
  mkdir -p "$1/migrations"
  git -C "$1" init -q
  git -C "$1" config user.name "Repo Checks Test"
  git -C "$1" config user.email "repo-checks@example.invalid"
  git -C "$1" config commit.gpgsign false
}
add_mig() { printf -- '-- %s\n' "$2" >"$1/migrations/$2"; } # add_mig <fixture> <file name>
commit_main() { # commit_main <fixture>
  git -C "$1" add -A
  git -C "$1" commit -q -m main --allow-empty
  git -C "$1" update-ref refs/remotes/origin/main HEAD
}
# Build each distinct base once and copy it per case: a git init plus commit per
# case cost most of this test's runtime.
make_mig_base() { # make_mig_base <name> [migration file ...]
  local dir="$work/base-$1" f; shift
  new_mig_repo "$dir"
  for f in "$@"; do add_mig "$dir" "$f"; done
  commit_main "$dir"
}
copy_mig_base() { cp -a "$work/base-$1" "$2"; } # copy_mig_base <name> <fixture>

make_mig_base a 20260101_a.sql 20260102_b.sql
make_mig_base b 20260101_a.sql 20260103_b.sql
make_mig_base c 20260102_a.sql 20260103_b.sql
make_mig_base d 0_base.sql
make_mig_base e 20260101_a.sql
make_mig_base f 9_a.sql 20260101_b.sql
make_mig_base h 20260101_é.sql 20260102_b.sql
fix="$work/base-g"; new_mig_repo "$fix"
printf 'readme\n' >"$fix/README.md"; commit_main "$fix"

fix="$work/f1"; copy_mig_base a "$fix"
run_migrations "$fix" origin/main
check "nothing new beside main passes" 0 "$mig_rc"

fix="$work/f2"; copy_mig_base a "$fix"
add_mig "$fix" 20260103_c.sql
git -C "$fix" add -A; git -C "$fix" commit -q -m later
run_migrations "$fix" origin/main
check "a new committed file with a later version passes" 0 "$mig_rc"

fix="$work/f3"; copy_mig_base b "$fix"
add_mig "$fix" 20260102_z.sql
run_migrations "$fix" origin/main
check "an untracked older new file fails" 1 "$mig_rc"
check "an untracked older new file is named" 1 "$(named "$mig_out" "20260102_z.sql")"
check "main's newest file is named for the older new file" 1 "$(named "$mig_out" "20260103_b.sql")"
check "an untracked older new file has no duplicate" 0 "$(named "$mig_out" "is used by")"

fix="$work/f4"; copy_mig_base a "$fix"
add_mig "$fix" 20260101_z.sql
run_migrations "$fix" origin/main
check "a new file with a main file's version fails" 1 "$mig_rc"
check "the same-version clash names the new file" 1 "$(named "$mig_out" "20260101_z.sql")"
check "the same-version clash names the main file" 1 "$(named "$mig_out" "20260101_a.sql")"
check "the same-version clash also reports the ordering problem" 1 "$(named "$mig_out" "20260101_z.sql is not on origin/main and does not sort after its newest migration")"

fix="$work/f5"; copy_mig_base a "$fix"
add_mig "$fix" 20260103_a.sql; add_mig "$fix" 20260103_b.sql
run_migrations "$fix" origin/main
check "two new files with one version fail" 1 "$mig_rc"
check "the two-new clash names the first file" 1 "$(named "$mig_out" "20260103_a.sql")"
check "the two-new clash names the second file" 1 "$(named "$mig_out" "20260103_b.sql")"

fix="$work/f6"; copy_mig_base c "$fix"
git -C "$fix" mv migrations/20260103_b.sql migrations/20260101_b.sql
run_migrations "$fix" origin/main
check "main's newest renamed to an older version fails" 1 "$mig_rc"
check "the renamed file is named" 1 "$(named "$mig_out" "20260101_b.sql")"

fix="$work/f7"; copy_mig_base d "$fix"
# Both files are new and sort after main's newest, so only the duplicate rule can fail them.
# 0010 is 8 in octal, so this also fails when the comparison drops the base-10 prefix.
add_mig "$fix" 0010_a.sql; add_mig "$fix" 10_b.sql
run_migrations "$fix" origin/main
check "0010 and 10 are one version" 1 "$mig_rc"
check "the padded and unpadded clash is reported as version 10" 1 "$(named "$mig_out" "version 10 is used by")"
check "the padded and unpadded clash names the first file" 1 "$(named "$mig_out" "0010_a.sql")"
check "the padded and unpadded clash names the second file" 1 "$(named "$mig_out" "10_b.sql")"

# A new file must sort strictly after main's newest, even when that file is gone from the tree.
fix="$work/f7b"; copy_mig_base a "$fix"
git -C "$fix" mv migrations/20260102_b.sql migrations/20260102_c.sql
run_migrations "$fix" origin/main
check "a new file with main's newest version fails" 1 "$mig_rc"
check "the file with main's newest version is named" 1 "$(named "$mig_out" "20260102_c.sql")"

# A shorter version is smaller as a number, though "9" > "2026..." as a string.
fix="$work/f7c"; copy_mig_base e "$fix"
add_mig "$fix" 9_x.sql
run_migrations "$fix" origin/main
check "a shorter, smaller version fails the ordering rule" 1 "$mig_rc"
check "the shorter version is named" 1 "$(named "$mig_out" "9_x.sql")"

# Main's newest is the largest number, not the largest string ("9" here).
fix="$work/f7d"; copy_mig_base f "$fix"
add_mig "$fix" 100_x.sql
run_migrations "$fix" origin/main
check "a version under main's numerically newest fails" 1 "$mig_rc"
check "the version under main's newest is named" 1 "$(named "$mig_out" "100_x.sql")"
check "main's numerically newest file is named" 1 "$(named "$mig_out" "migrations/20260101_b.sql")"

fix="$work/f8"; copy_mig_base e "$fix"
add_mig "$fix" readme_migration.sql
run_migrations "$fix" origin/main
check "a file without a numeric prefix fails" 1 "$mig_rc"
check "the file without a numeric prefix is named" 1 "$(named "$mig_out" "readme_migration.sql")"

fix="$work/f9"; copy_mig_base e "$fix"
run_migrations "$fix" origin/nope
check "an unresolvable BASE_REF fails" 1 "$mig_rc"
check "the unresolvable ref is named" 1 "$(named "$mig_out" "origin/nope")"

fix="$work/f10"; copy_mig_base g "$fix"
add_mig "$fix" 1_a.sql
run_migrations "$fix" origin/main
check "main with no migrations passes a first new file" 0 "$mig_rc"

# Committed on the branch after main: HEAD lists it and origin/main does not, so only
# listing the base (not HEAD) fails it.
fix="$work/f11"; copy_mig_base b "$fix"
add_mig "$fix" 20260102_x.sql
git -C "$fix" add -A; git -C "$fix" commit -q -m branch
run_migrations "$fix" origin/main
check "a committed older new file fails" 1 "$mig_rc"
check "the committed older new file is named" 1 "$(named "$mig_out" "20260102_x.sql")"
check "main's newest file is named for the committed older new file" 1 "$(named "$mig_out" "20260103_b.sql")"

# The ASCII base file makes the non-ASCII one's recognition observable: unrecognised,
# it is a new file at or under main's newest and fails; recognised, only the later
# non-ASCII file is new and it sorts after main's newest.
fix="$work/f12"; copy_mig_base h "$fix"
add_mig "$fix" 20260103_ü.sql
run_migrations "$fix" origin/main
check "a later file beside a non-ASCII base file passes" 0 "$mig_rc"

# Every problem is reported, not only the first: the no-prefix line comes from the
# first loop and the clash line only after it, so an early return there hides the clash.
fix="$work/f13"; copy_mig_base a "$fix"
add_mig "$fix" readme_migration.sql; add_mig "$fix" 20260101_z.sql
run_migrations "$fix" origin/main
check "a no-prefix file alongside a clash fails" 1 "$mig_rc"
check "the no-prefix file alongside a clash is reported with its missing prefix" 1 "$(named "$mig_out" "readme_migration.sql has no numeric version prefix")"
check "the clash alongside a no-prefix file is reported" 1 "$(named "$mig_out" "version 20260101 is used by")"
check "the clash alongside a no-prefix file names the main file" 1 "$(named "$mig_out" "20260101_a.sql")"
check "the clash alongside a no-prefix file names the new file" 1 "$(named "$mig_out" "20260101_z.sql")"

# Applied migrations are immutable: sqlx checksums their bytes and keys them by version, so an
# edit, a rename or a deletion of a migration already on the base fails staging's migrate on start.
fix="$work/f14"; copy_mig_base a "$fix"
printf -- '-- edited\n' >>"$fix/migrations/20260101_a.sql"
run_migrations "$fix" origin/main
check "an edited applied migration fails" 1 "$mig_rc"
check "the edited migration is named as edited" 1 "$(named "$mig_out" "20260101_a.sql was edited")"

fix="$work/f14b"; copy_mig_base a "$fix"
printf -- '-- edited\n' >>"$fix/migrations/20260101_a.sql"
git -C "$fix" add migrations/20260101_a.sql
run_migrations "$fix" origin/main
check "a staged edit of an applied migration fails" 1 "$mig_rc"
check "the staged edit is named as edited" 1 "$(named "$mig_out" "20260101_a.sql was edited")"

fix="$work/f15"; copy_mig_base a "$fix"
git -C "$fix" mv migrations/20260102_b.sql migrations/20260103_b.sql
run_migrations "$fix" origin/main
check "an applied migration renamed to a later version fails" 1 "$mig_rc"
check "the rename reports the old name" 1 "$(named "$mig_out" "20260102_b.sql was renamed to")"
check "the rename reports the new name" 1 "$(named "$mig_out" "migrations/20260103_b.sql")"

# git diff pairs a rename with its intent-to-add target and lists only the new path.
fix="$work/f15b"; copy_mig_base a "$fix"
mv "$fix/migrations/20260102_b.sql" "$fix/migrations/20260103_b.sql"
git -C "$fix" add -N migrations/20260103_b.sql
run_migrations "$fix" origin/main
check "a rename marked intent-to-add fails" 1 "$mig_rc"
check "the intent-to-add rename reports the old name" 1 "$(named "$mig_out" "20260102_b.sql was renamed to")"

# A directory in a migration's place cannot be hashed; the later edit must not slip past with it.
fix="$work/f15c"; copy_mig_base a "$fix"
rm "$fix/migrations/20260101_a.sql"; mkdir "$fix/migrations/20260101_a.sql"
printf -- '-- edited\n' >>"$fix/migrations/20260102_b.sql"
run_migrations "$fix" origin/main
check "a migration git cannot hash fails" 1 "$mig_rc"
check "the hashing failure is explained" 1 "$(named "$mig_out" "could not hash every changed file")"

fix="$work/f16"; copy_mig_base a "$fix"
rm "$fix/migrations/20260101_a.sql"
run_migrations "$fix" origin/main
check "a deleted applied migration fails" 1 "$mig_rc"
check "the deleted migration is named as deleted" 1 "$(named "$mig_out" "20260101_a.sql was deleted")"

# Main gains a migration after the branch point: the branch does not have it yet, so nothing it
# did can have changed it. Comparing with the base tip instead would report it as deleted.
fix="$work/f17"; copy_mig_base a "$fix"
add_mig "$fix" 20260103_c.sql
git -C "$fix" add -A; git -C "$fix" commit -q -m main-advances
git -C "$fix" update-ref refs/remotes/origin/main HEAD
git -C "$fix" reset -q --hard HEAD~1
run_migrations "$fix" origin/main
check "a branch behind main passes" 0 "$mig_rc"

fix="$work/f18"; copy_mig_base a "$fix"
add_mig "$fix" 20260103_c.sql
run_migrations "$fix" origin/main
check "a new untracked file with a later version passes" 0 "$mig_rc"

# An unreadable tree must not read as "no migrations there". Main is one migration ahead of the
# branch, so the base and the merge base have different trees and each listing is proven alone.
drop_tree() { local t; t="$(git -C "$1" rev-parse "$2:migrations")"; rm -f "$1/.git/objects/${t:0:2}/${t:2}"; }
for side in base merge-base; do
  fix="$work/f18b-$side"; copy_mig_base a "$fix"
  add_mig "$fix" 20260104_d.sql
  git -C "$fix" add -A; git -C "$fix" commit -q -m main-advances
  git -C "$fix" update-ref refs/remotes/origin/main HEAD
  git -C "$fix" reset -q --hard HEAD~1
  if [ "$side" = base ]; then
    drop_tree "$fix" origin/main; add_mig "$fix" 20260103_c.sql
  else
    drop_tree "$fix" HEAD; printf -- '-- edited\n' >>"$fix/migrations/20260101_a.sql"
  fi
  run_migrations "$fix" origin/main
  check "an unreadable $side tree fails" 1 "$mig_rc"
  check "the unreadable $side tree is explained" 1 "$(named "$mig_out" "could not list the migrations")"
done

# No merge base (a shallow checkout, or unrelated histories): fail with a clear message instead
# of passing silently.
fix="$work/f19"; new_mig_repo "$fix"
add_mig "$fix" 20260101_a.sql; commit_main "$fix"
orig_branch="$(git -C "$fix" symbolic-ref --short HEAD)"
git -C "$fix" checkout -q --orphan side
git -C "$fix" rm -q -rf .
printf 'x\n' >"$fix/README.md"; git -C "$fix" add README.md; git -C "$fix" commit -q -m side
git -C "$fix" update-ref refs/remotes/origin/main HEAD
git -C "$fix" checkout -q -f "$orig_branch"
run_migrations "$fix" origin/main
check "no merge base with the base fails" 1 "$mig_rc"
check "no merge base is explained" 1 "$(named "$mig_out" "cannot find a merge base")"

# present: a part is there when a file of it is on disk, committed or not, and not ignored.
sed -n '/^present()/p' "$root/scripts/check.sh" >"$work/present.sh"
fix="$work/present"; new_mig_repo "$fix"; printf 'ignored/\n' >"$fix/.gitignore"; commit_main "$fix"
present_in() { (cd "$fix" && bash -c '. "$1"; demo_paths="^$2/"; present demo' _ "$work/present.sh" "$1" >/dev/null 2>&1 && echo 1 || echo 0); }
mkdir -p "$fix/new" "$fix/ignored"; printf 'x\n' >"$fix/new/a"; printf 'x\n' >"$fix/ignored/a"
check "a part with only an untracked file is present" 1 "$(present_in new)"
check "an ignored file does not make a part present" 0 "$(present_in ignored)"
check "a part with no file is absent" 0 "$(present_in none)"

# ---- Part 2: run_repo_checks + report_repo_checks with stubs ----
sed -n '/^run_repo_checks()/,/^}/p' "$root/scripts/check.sh" >"$work/run_repo_checks.sh"
sed -n '/^report_repo_checks()/,/^}/p' "$root/scripts/check.sh" >"$work/report_repo_checks.sh"
cat "$work/check_migrations.sh" "$work/check_rules.sh" "$work/run_repo_checks.sh" "$work/report_repo_checks.sh" >"$work/repo_fns.sh"

mapfile -t script_list < <(grep -oE 'tests/scripts/[a-z_]*\.sh' "$work/run_repo_checks.sh" | sort -u)
check "the script tests named by run_repo_checks were derived" 1 "$([ "${#script_list[@]}" -gt 0 ] && echo 1 || echo 0)"

stub_file() { mkdir -p "$(dirname "$1")"; printf '#!/usr/bin/env bash\nexit 0\n' >"$1"; chmod +x "$1"; }
make_fixture() { # make_fixture <dir>: a git repo whose every repo step passes
  local fix="$1" p
  mkdir -p "$fix/.agents" "$fix/migrations"
  git -C "$fix" init -q
  git -C "$fix" config user.name "Repo Checks Test"
  git -C "$fix" config user.email "repo-checks@example.invalid"
  git -C "$fix" config commit.gpgsign false
  for p in scripts/file-size.sh scripts/error-codes.sh scripts/spec.sh scripts/feature-map.sh scripts/vendor-copy.sh scripts/ratchet.sh tests/hooks/commit_msg_test.sh "${script_list[@]}"; do
    stub_file "$fix/$p"
  done
  printf 'dummy_metric\techo 0\n' >"$fix/.agents/ratchet.tsv"
  printf 'E0001\texample message\n' >"$fix/.agents/error-codes.tsv"
  printf '^docs/secret\\.md$\n' >"$fix/.agents/risky-paths"
  printf '^tests/contract/\n' >"$fix/.agents/protected-paths"
  printf -- '-- one\n' >"$fix/migrations/1_a.sql"
  git -C "$fix" add -A
  git -C "$fix" commit -q -m fixture
  git -C "$fix" update-ref refs/remotes/origin/main HEAD
}
# Build the stub fixture once and copy it per case, as with the migration bases.
make_fixture "$work/p2-base"
copy_fixture() { cp -a "$work/p2-base" "$1"; } # copy_fixture <fixture>

repo_out=""; repo_ran=""; barrier_dir=""
run_repo() { # run_repo <fixture> <mode>
  local w; w="$(mktemp -d "$work/run.XXXXXX")"
  local fns="$work/repo_fns.sh"
  repo_out="$(cd "$1" && mode="$2" work="$w" BASE_REF=origin/main REPO_BARRIER_DIR="$barrier_dir" bash -c '. "$1"; ran=(); failed=(); run_repo_checks; report_repo_checks; printf "FAILURES:"; if [ "${#failed[@]}" -gt 0 ]; then printf " %s" "${failed[@]}"; fi; printf "\n"' _ "$fns" 2>&1)"
  repo_ran="$(tr '\n' ' ' <"$w/repo.ran" | sed 's/ *$//')"
}
any_failure() { if grep -qE '^FAILURES: .' <<<"$repo_out"; then echo 1; else echo 0; fi; }

fix="$work/p2-ok"; copy_fixture "$fix"
run_repo "$fix" changed
check "all stubs present: no step failed" 0 "$(any_failure)"
check "all stubs present: steps ran in order" "size errors specs features copies hooks scripts rules ratchet migrations target" "$repo_ran"

run_repo "$fix" staged
check "staged mode: no step failed" 0 "$(any_failure)"
# Only specs, features, ratchet and migrations are skipped; every other step still runs.
check "staged mode: every step but specs, features, ratchet, migrations and the merge lane test runs" "size errors copies hooks scripts rules target" "$repo_ran"

stub_paths=(scripts/file-size.sh scripts/error-codes.sh scripts/spec.sh scripts/feature-map.sh scripts/vendor-copy.sh scripts/ratchet.sh tests/hooks/commit_msg_test.sh "${script_list[@]}")
all_paths=("${stub_paths[@]}" .agents/error-codes.tsv .agents/ratchet.tsv .agents/risky-paths .agents/protected-paths)
i=0
for p in "${all_paths[@]}"; do
  i=$((i + 1)); fix="$work/p2-del-$i"; copy_fixture "$fix"; rm -f "$fix/$p"
  run_repo "$fix" changed
  check "deleted $p: a step failed" 1 "$(any_failure)"
  check "deleted $p: the output names it" 1 "$(named "$repo_out" "$p")"
done

for p in scripts/file-size.sh scripts/error-codes.sh scripts/spec.sh scripts/feature-map.sh scripts/vendor-copy.sh scripts/ratchet.sh; do
  i=$((i + 1)); fix="$work/p2-x-$i"; copy_fixture "$fix"; chmod -x "$fix/$p"
  run_repo "$fix" changed
  check "non-executable $p: a step failed" 1 "$(any_failure)"
  check "non-executable $p: the output names it" 1 "$(named "$repo_out" "$p")"
done

fix="$work/p2-clash"; copy_fixture "$fix"
printf -- '-- two\n' >"$fix/migrations/1_b.sql"
run_repo "$fix" changed
check "a migration clash: a step failed" 1 "$(any_failure)"
check "a migration clash: the migrations step failed" 1 "$(named "$(grep '^FAILURES:' <<<"$repo_out")" "migrations")"
check "a migration clash names the first file" 1 "$(named "$repo_out" "1_a.sql")"
check "a migration clash names the second file" 1 "$(named "$repo_out" "1_b.sql")"

fix="$work/p2-badrisky"; copy_fixture "$fix"
printf '[unclosed\n' >>"$fix/.agents/risky-paths"
run_repo "$fix" changed
check "an invalid risky-paths pattern: a step failed" 1 "$(any_failure)"
check "an invalid risky-paths pattern names the file" 1 "$(named "$repo_out" ".agents/risky-paths")"

fix="$work/p2-badprotected"; copy_fixture "$fix"
printf '[unclosed\n' >>"$fix/.agents/protected-paths"
run_repo "$fix" changed
check "an invalid protected-paths pattern: a step failed" 1 "$(any_failure)"
check "an invalid protected-paths pattern names the file" 1 "$(named "$repo_out" ".agents/protected-paths")"

make_barrier_fixture() { # make_barrier_fixture <fixture> <marker count>
  local fix="$1" want="$2" p
  copy_fixture "$fix"
  for p in "${stub_paths[@]}"; do
    mkdir -p "$(dirname "$fix/$p")"
    {
      printf '#!/usr/bin/env bash\n'
      printf 'mkdir -p "$REPO_BARRIER_DIR"\n'
      printf ': >"$REPO_BARRIER_DIR/$(basename "$0")"\n'
      printf 'for _ in $(seq 1 100); do\n'
      printf '  n=0; for m in "$REPO_BARRIER_DIR"/*; do [ -e "$m" ] && n=$((n + 1)); done\n'
      printf '  [ "$n" -ge %s ] && exit 0\n' "$want"
      printf '  sleep 0.1\n'
      printf 'done\n'
      printf 'exit 1\n'
    } >"$fix/$p"
    chmod +x "$fix/$p"
  done
}
# Parallel proof: every stub creates its marker, then waits for all the others. Run one after
# another, the first stub never sees them and fails after its 10 s poll; side by side they pass.
# The barrier wants 18 markers in changed mode and 14 in staged mode, where fewer stubs run
# (specs, features, ratchet and the merge lane test are skipped there, and migrations is a function).
barrier_dir="$work/barrier-changed"
make_barrier_fixture "$work/p2-barrier-changed" 18
run_repo "$work/p2-barrier-changed" changed
check "parallel steps (changed): no step failed" 0 "$(any_failure)"

barrier_dir="$work/barrier-staged"
make_barrier_fixture "$work/p2-barrier-staged" 14
run_repo "$work/p2-barrier-staged" staged
check "parallel steps (staged): no step failed" 0 "$(any_failure)"
barrier_dir=""

if [ "$failures" -gt 0 ]; then echo "repo_checks_test: $failures failed, $passed passed"; exit 1; fi
echo "repo_checks_test: $passed passed"
