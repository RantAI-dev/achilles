#!/usr/bin/env bash
# Acceptance tests for the restore check in backup.sh and for restore.sh (plan W1-10, items H2, F2),
# against the fake docker in tests/fakebin/fake. The real round trip against PostgreSQL is in the
# W1-10 evidence.
#
#   deploy/staging/tests/backup_test.sh        exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
BIN="$here/../bin"
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

failures=0; passed=0; case_name=""
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/deploy/staging" "$T/home/state"
  : >"$FAKE_DIR/log"
  for n in docker git curl; do ln -s "$here/fakebin/fake" "$T/fakebin/$n"; done
  : >"$T/etc/staging.env"; : >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$B" >"$T/home/state/release.env"
  echo FAKEDUMP >"$T/dump"
}
teardown() { [ "$case_ok" -eq 1 ] && passed=$((passed + 1)); rm -rf "$T"; }
run() { PATH="$T/fakebin:$PATH" bash "$BIN/backup.sh" "$@" >"$T/out" 2>&1; echo $? >"$T/rc"; }
run_restore() { PATH="$T/fakebin:$PATH" bash "$BIN/restore.sh" "$@" >"$T/out" 2>&1; echo $? >"$T/rc"; }
expect_pass() { [ "$(cat "$T/rc")" = 0 ] || fail "exit $(cat "$T/rc"), want 0; output: $(tail -3 "$T/out")"; }
expect_fail() { [ "$(cat "$T/rc")" != 0 ] || fail "exit 0, want non-zero (the check passed)"; }
has() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "no step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lacks() { ! grep -q -- "$1" "$FAKE_DIR/log" || fail "unexpected step matching '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
before() { # step $1 happens before step $2 (first occurrences, whole lines)
  local i j; i="$(grep -nx -- "$1" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  j="$(grep -nx -- "$2" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  { [ -n "$i" ] && [ -n "$j" ] && [ "$i" -lt "$j" ]; } || fail "'$1' should come before '$2' in: $(tr '\n' '|' <"$FAKE_DIR/log")"
}

setup "matching restore passes"
run --test-only "$T/dump"; expect_pass
teardown

setup "a failed live row count fails the check"
echo livecount >"$FAKE_DIR/fail"; run --test-only "$T/dump"; expect_fail
teardown

setup "rows live but none restored fails the check"
echo 0 >"$FAKE_DIR/test-count"; run --test-only "$T/dump"; expect_fail
teardown

setup "a non-numeric restored row count fails the check"
echo oops >"$FAKE_DIR/test-count"; run --test-only "$T/dump"; expect_fail
teardown

setup "a daily backup writes the dump and an ok status"
run; expect_pass
ls "$T/backups" | grep -Eq '^achilles-[0-9TZ]+\.dump$' || fail "no daily dump in $T/backups"
grep -q '^result=ok$' "$T/home/state/last-backup" 2>/dev/null || fail "last-backup is not ok"
teardown

setup "the restore-test container is removed together with its volumes"
run --test-only "$T/dump"; expect_pass
grep -qx 'docker rm -fv achilles-staging-restore-test' "$FAKE_DIR/log" \
  || fail "no 'docker rm -fv' of the restore-test container in: $(tr '\n' '|' <"$FAKE_DIR/log")"
if grep -E '^docker rm ' "$FAKE_DIR/log" | grep -qvE -- '^docker rm -[a-z]*v[a-z]* achilles-staging-restore-test$'; then
  fail "a docker rm without -v in: $(grep -E '^docker rm ' "$FAKE_DIR/log" | tr '\n' '|')"
fi
teardown

# --- restore.sh ------------------------------------------------------------------------------

setup "restore validates the dump before dropping the database"
run_restore "$T/dump"; expect_pass
has "validate sha-$B"
before "validate sha-$B" "drop-database"
before "drop-database" "restore sha-$B"
before "create-database" "restore sha-$B"
teardown

setup "a dump that fails validation leaves the database untouched"
echo validate >"$FAKE_DIR/fail"; run_restore "$T/dump"; expect_fail
lacks "drop-database"; lacks "create-database"; lacks "restore sha-$B"
teardown

echo "backup_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
