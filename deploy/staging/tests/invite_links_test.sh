#!/usr/bin/env bash
# Acceptance tests for invite-links.sh against the fake docker in tests/fakebin/fake. The fake's
# server-log file stands in for the server container's JSON logs and its tokens file for the
# auth_tokens rows the script's query joins against.
#
#   deploy/staging/tests/invite_links_test.sh        exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
BIN="$here/../bin"

failures=0; passed=0; case_name=""
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

INVITE_TOKEN="4fZ8q0nZ4hTpjfM0Rc5xtCMhVxwhbwmY6VEf5oaY2sA"
RESET_TOKEN="R3s3t-T0k3n_abcDEFghiJKLmnoPQRstuVWXyz1234567890"
SPENT_TOKEN="c0nsum3d-t0k3n_abcDEFghiJKLmnoPQRstuVWXyz0987654321"
EXTRA_TOKEN="Ex7rA-T0k3n_abcDEFghiJKLmnoPQRstuVWXyz1234567890"

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_LOCK="$T/lock" ACHILLES_STAGING_LOCK_WAIT_SECONDS=2
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/deploy/staging" "$T/home/state"
  : >"$FAKE_DIR/log"
  for n in docker id; do ln -s "$here/fakebin/fake" "$T/fakebin/$n"; done
  : >"$T/etc/staging.env"; : >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb >"$T/home/state/release.env"
}
teardown() { [ "$case_ok" -eq 1 ] && passed=$((passed + 1)); rm -rf "$T"; }
run() { PATH="$T/fakebin:$PATH" bash "$BIN/invite-links.sh" >"$T/out" 2>"$T/err"; echo $? >"$T/rc"; }
# One server log line, as the JSON layer writes it; $1 prefixes it the way `compose logs` does.
log_line() {
  local json
  json="$(printf '{"ts":"2026-12-01T10:00:00.000Z","level":"info","msg":"mail delivered to log","mail_kind":"%s","link":"https://192.168.18.171:8443/%s"}' "$2" "$3")"
  printf '%s%s\n' "${1:-}" "$json"
}
# One auth_tokens row for the fake's psql branch: hash|kind|created_at|email|state.
db_row() { # token kind created_at email state
  printf '%s|%s|%s|%s|%s\n' "$(printf '%s' "$1" | sha256sum | cut -d' ' -f1)" "$2" "$3" "$4" "$5"
}
expect_rc() { [ "$(cat "$T/rc")" = "$1" ] || fail "exit $(cat "$T/rc"), want $1; stderr: $(tail -3 "$T/err")"; }
has() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "no step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lacks() { ! grep -q -- "$1" "$FAKE_DIR/log" || fail "unexpected step matching '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }

setup "a link maps to the right email, oldest first"
log_line "" invite "invite/$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
log_line "server-1  | " password_reset "reset-password/$RESET_TOKEN" >>"$FAKE_DIR/server-log"
# Log noise that mentions an invite route but is not a mail-delivered line must be ignored.
printf '{"ts":"2026-12-01T10:00:01.000Z","level":"info","msg":"request","path":"/invite/%s"}\n' "$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
db_row "$RESET_TOKEN" password_reset 2026-12-01T09:00:00.000Z grace@example.test ok >>"$FAKE_DIR/tokens"
db_row "$INVITE_TOKEN" invite 2026-12-01T10:00:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
run; expect_rc 0
printf '2026-12-01T09:00:00.000Z password_reset grace@example.test https://192.168.18.171:8443/reset-password/%s\n2026-12-01T10:00:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n' "$RESET_TOKEN" "$INVITE_TOKEN" >"$T/want"
diff -u "$T/want" "$T/out" || fail "output is not the two expected lines, oldest first"
has "logs server"
teardown

setup "the link and the token never reach a psql command line"
log_line "" invite "invite/$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
log_line "server-1  | " password_reset "reset-password/$RESET_TOKEN" >>"$FAKE_DIR/server-log"
db_row "$INVITE_TOKEN" invite 2026-12-01T10:00:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
db_row "$RESET_TOKEN" password_reset 2026-12-01T09:00:00.000Z grace@example.test ok >>"$FAKE_DIR/tokens"
run; expect_rc 0
# The links still come out on stdout, attached by the shell, not by the database session.
printf '2026-12-01T09:00:00.000Z password_reset grace@example.test https://192.168.18.171:8443/reset-password/%s\n2026-12-01T10:00:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n' "$RESET_TOKEN" "$INVITE_TOKEN" >"$T/want"
diff -u "$T/want" "$T/out" || fail "output is not the two expected lines, oldest first"
[ -s "$FAKE_DIR/psql-argv" ] || fail "the fake recorded no psql argv"
while IFS= read -r argv; do
  case "$argv" in
    *"$INVITE_TOKEN"*|*"$RESET_TOKEN"*|*"https://"*) fail "a psql argv carries a link or token: $argv" ;;
  esac
done <"$FAKE_DIR/psql-argv"
teardown

setup "a consumed token is skipped"
log_line "" invite "invite/$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
log_line "" invite "invite/$SPENT_TOKEN" >>"$FAKE_DIR/server-log"
db_row "$INVITE_TOKEN" invite 2026-12-01T10:00:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
db_row "$SPENT_TOKEN" invite 2026-12-01T09:00:00.000Z bob@example.test consumed >>"$FAKE_DIR/tokens"
run; expect_rc 0
printf '2026-12-01T10:00:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n' "$INVITE_TOKEN" >"$T/want"
diff -u "$T/want" "$T/out" || fail "the consumed token's link was printed, or the live link is wrong"
teardown

setup "a resent invite prints only the newest link (W2-8)"
# The first invite was saved before a deploy; the resend is in the live log and consumed the first.
( umask 077; log_line "" invite "invite/$SPENT_TOKEN" >"$T/home/state/mail-links.log" )
log_line "" invite "invite/$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
db_row "$SPENT_TOKEN" invite 2026-12-01T09:00:00.000Z ada@example.test consumed >>"$FAKE_DIR/tokens"
db_row "$INVITE_TOKEN" invite 2026-12-01T10:00:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
run; expect_rc 0
printf '2026-12-01T10:00:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n' "$INVITE_TOKEN" >"$T/want"
diff -u "$T/want" "$T/out" || fail "the resent invite did not print exactly the newest link"
teardown

setup "an expired token is skipped"
log_line "" password_reset "reset-password/$RESET_TOKEN" >>"$FAKE_DIR/server-log"
db_row "$RESET_TOKEN" password_reset 2026-11-01T09:00:00.000Z grace@example.test expired >>"$FAKE_DIR/tokens"
run; expect_rc 0
[ ! -s "$T/out" ] || fail "an expired token's link was printed: $(cat "$T/out")"
teardown

setup "a token that is not base64url is never looked up"
log_line "" invite "invite/not;a=valid_token" >>"$FAKE_DIR/server-log"
run; expect_rc 0
[ ! -s "$T/out" ] || fail "output for an invalid token: $(cat "$T/out")"
lacks "^db " # no psql call for the invalid token
teardown

setup "a mail line whose kind and path disagree is skipped"
log_line "" invite "reset-password/$RESET_TOKEN" >>"$FAKE_DIR/server-log"
log_line "" password_reset "invite/$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
run; expect_rc 0
[ ! -s "$T/out" ] || fail "output for a mismatched kind and path: $(cat "$T/out")"
lacks "^db " # no psql call for either mismatched line
teardown

setup "no mail lines prints nothing and exits 0"
: >"$FAKE_DIR/server-log"
run; expect_rc 0
[ ! -s "$T/out" ] || fail "unexpected output: $(cat "$T/out")"
teardown

setup "a link kept only in the saved file still prints"
# The file the deploy, rollback and restore scripts write before the server container is
# recreated (docs/staging.md, "Invite links"): the live container log holds nothing.
( umask 077; log_line "" invite "invite/$INVITE_TOKEN" >"$T/home/state/mail-links.log" )
db_row "$INVITE_TOKEN" invite 2026-12-01T10:00:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
run; expect_rc 0
printf '2026-12-01T10:00:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n' "$INVITE_TOKEN" >"$T/want"
diff -u "$T/want" "$T/out" || fail "the saved file's link was not printed: $(cat "$T/out")"
teardown

setup "a link in both sources prints once and file-only links still show"
( umask 077
  log_line "" invite "invite/$INVITE_TOKEN" >"$T/home/state/mail-links.log"
  log_line "" invite "invite/$EXTRA_TOKEN" >>"$T/home/state/mail-links.log" )
log_line "server-1  | " invite "invite/$INVITE_TOKEN" >>"$FAKE_DIR/server-log"
log_line "" password_reset "reset-password/$RESET_TOKEN" >>"$FAKE_DIR/server-log"
db_row "$RESET_TOKEN" password_reset 2026-12-01T09:00:00.000Z grace@example.test ok >>"$FAKE_DIR/tokens"
db_row "$EXTRA_TOKEN" invite 2026-12-01T09:30:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
db_row "$INVITE_TOKEN" invite 2026-12-01T10:00:00.000Z ada@example.test ok >>"$FAKE_DIR/tokens"
run; expect_rc 0
printf '2026-12-01T09:00:00.000Z password_reset grace@example.test https://192.168.18.171:8443/reset-password/%s\n2026-12-01T09:30:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n2026-12-01T10:00:00.000Z invite ada@example.test https://192.168.18.171:8443/invite/%s\n' "$RESET_TOKEN" "$EXTRA_TOKEN" "$INVITE_TOKEN" >"$T/want"
diff -u "$T/want" "$T/out" || fail "output is not the three expected lines, oldest first: $(cat "$T/out")"
teardown

echo "invite_links_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
