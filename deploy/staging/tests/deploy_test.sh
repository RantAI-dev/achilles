#!/usr/bin/env bash
# Acceptance tests for the staging updater and rollback (plan W1-10, items E1-E3, F1).
# Runs deploy.sh and rollback.sh against fake docker, git and curl (tests/fakebin/fake) in a
# temporary directory, and checks the state files and the order of steps. No Docker needed.
#
#   deploy/staging/tests/deploy_test.sh        exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
BIN="$here/../bin"
# The real text tools, captured before any fakebin PATH: each fake wrapper records its argv, then
# execs the real binary, so the test can see what lands on a command line without changing the
# tool's behaviour.
REAL_GREP="$(command -v grep)"
REAL_DATE="$(command -v date)"
REAL_SED="$(command -v sed)"
REAL_AWK="$(command -v awk)"
REAL_CAT="$(command -v cat)"
REAL_MV="$(command -v mv)"
A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
C=cccccccccccccccccccccccccccccccccccccccc
M=Ma1L0nZ4hTpjfM0Rc5xtCMhVxwhbwmY6VEf5oaY2sA

failures=0; passed=0; skipped=0; case_name=""
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }
# True when a file in DIR has a name matching the ERE RE. A glob keeps names with spaces intact,
# which `ls | grep` would split.
dir_has() {
  local f
  for f in "$1"/*; do
    [ -e "$f" ] || continue
    grep -Eq -- "$2" <<<"${f##*/}" && return 0
  done
  return 1
}
skip() { echo "SKIP [$case_name] $*"; skipped=$((skipped + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2
  # The ready-probe failure case waits out this deadline; the 60 s default made it most of the run.
  export ACHILLES_PROBE_TIMEOUT_SECONDS=4
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/.git" "$T/home/repo/deploy/staging" "$T/home/state"
  : >"$FAKE_DIR/log"; : >"$FAKE_DIR/ancestors"
  for n in docker git curl id iptables grep date sed awk cat mv; do ln -s "$here/fakebin/fake" "$T/fakebin/$n"; done
  export FAKE_REAL_GREP="$REAL_GREP" FAKE_REAL_DATE="$REAL_DATE" FAKE_REAL_SED="$REAL_SED" \
    FAKE_REAL_AWK="$REAL_AWK" FAKE_REAL_CAT="$REAL_CAT" FAKE_REAL_MV="$REAL_MV"
  printf 'ACHILLES_STAGING_HOST=10.9.8.7\nACHILLES_APP_PORT=8443\nACHILLES_S3_PORT=8444\n' >"$T/etc/staging.env"
  : >"$T/home/repo/deploy/staging/compose.yaml"
}
teardown() { [ "$case_ok" -eq 1 ] && passed=$((passed + 1)); rm -rf "$T"; }

run() { PATH="$T/fakebin:$PATH" bash "$BIN/$1" "${@:2}" >"$T/out" 2>&1; echo $? >"$T/rc"; }
rc() { cat "$T/rc"; }
state() { [ -f "$T/home/state/$1" ] && cat "$T/home/state/$1" || echo "<absent>"; }
release() { sed -n 's/^ACHILLES_IMAGE_TAG=sha-//p' "$T/home/state/release.env" 2>/dev/null || true; }
revision() { echo "$1" >"$FAKE_DIR/revision"; }
ancestor() { echo "$1 $2" >>"$FAKE_DIR/ancestors"; }
failing() { echo "$*" >"$FAKE_DIR/fail"; }
deployed() { # a stack already running sha $1 (and previous $2 if given)
  echo "$1" >"$T/home/state/current-sha"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$1" >"$T/home/state/release.env"
  [ -n "${2:-}" ] && echo "$2" >"$T/home/state/previous-sha"
  return 0
}
mail_line() { # ts path: one mail-delivery line, as the server's JSON layer writes it
  printf '{"ts":"%s","level":"info","msg":"mail delivered to log","mail_kind":"invite","link":"https://10.9.8.7:8443/%s"}\n' "$1" "$2"
}
recent_ts() { date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:00.000Z; }
saved() { cat "$T/home/state/mail-links.log" 2>/dev/null || true; }

expect_rc() { [ "$(rc)" = "$1" ] || fail "exit $(rc), want $1; output: $(tail -5 "$T/out")"; }
expect_rc_nonzero() { [ "$(rc)" != 0 ] || fail "exit 0, want non-zero"; }
expect_state() { [ "$(state "$1")" = "$2" ] || fail "state $1 is '$(state "$1")', want '$2'"; }
expect_release() { [ "$(release)" = "$1" ] || fail "release.env sha is '$(release)', want '$1'"; }
has() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "no step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lacks() { ! grep -q -- "$1" "$FAKE_DIR/log" || fail "unexpected step matching '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
before() { # step $1 happens before step $2 (first occurrences, whole lines)
  local i j; i="$(grep -nx -- "$1" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  j="$(grep -nx -- "$2" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  { [ -n "$i" ] && [ -n "$j" ] && [ "$i" -lt "$j" ]; } || fail "'$1' should come before '$2' in: $(tr '\n' '|' <"$FAKE_DIR/log")"
}

# --- deploy.sh -------------------------------------------------------------------------------

setup "first deploy skips the dump and records the release"
revision "$C"; run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_state previous-sha "<absent>"; expect_release "$C"
has "pull ghcr.io/rantai-dev/achilles-server:sha-$C"; has "pull ghcr.io/rantai-dev/achilles-web:sha-$C"
lacks "^dump"; before "fetch" "pull ghcr.io/rantai-dev/achilles-server:sha-$C"
before "up-postgres sha-$C" "migrate sha-$C"; before "migrate sha-$C" "up sha-$C"
has "curl https://10.9.8.7:8443/ready"
teardown

setup "upgrade dumps first, migrates, then moves current and previous"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"; run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_state previous-sha "$B"; expect_release "$C"
before "dump sha-$B" "migrate sha-$C"; before "migrate sha-$C" "up sha-$C"
dir_has "$T/backups" "^pre-deploy-[0-9TZ]+-$C\.dump\$" || fail "no pre-deploy-<ts>-$C.dump in $T/backups: $(ls "$T/backups" 2>/dev/null)"
teardown

setup "nothing new: no pull of a sha tag, no migrate"
deployed "$C" "$B"; revision "$C"; run deploy.sh
expect_rc 0; expect_state current-sha "$C"; lacks "^pull .*:sha-"; lacks "^migrate"; lacks "^up "
teardown

setup "pinned: the timer does nothing at all"
deployed "$B"; echo "$B" >"$T/home/state/pinned"; revision "$C"; run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks "^pull"; lacks "^migrate"
teardown

setup "a SHA that failed before is not retried"
deployed "$B"; echo "$C" >"$T/home/state/failed-sha"; revision "$C"; run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks "^migrate"; lacks "^up "
teardown

setup "never moves backward on its own"
deployed "$C" "$B"; ancestor "$B" "$C"; revision "$B"; run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_release "$C"; lacks "^migrate"; lacks "^up "
teardown

setup "registry failure retries next tick without failed-sha"
deployed "$B"; ancestor "$B" "$C"; revision "$C"; failing pull; run deploy.sh
expect_rc_nonzero; expect_state failed-sha "<absent>"; expect_state current-sha "$B"; expect_release "$B"
lacks "^migrate"
teardown

setup "fetch failure retries next tick without failed-sha"
deployed "$B"; ancestor "$B" "$C"; revision "$C"; failing fetch; run deploy.sh
expect_rc_nonzero; expect_state failed-sha "<absent>"; expect_state current-sha "$B"; expect_release "$B"
lacks "^migrate"
teardown

setup "dump failure reverts to the current release before migrate"
deployed "$B"; ancestor "$B" "$C"; revision "$C"; failing dump; run deploy.sh
expect_rc_nonzero; expect_state current-sha "$B"; expect_release "$B"; lacks "^migrate"
[ "$(cat "$FAKE_DIR/checkout" 2>/dev/null)" != "$C" ] || fail "repo left checked out at the new SHA"
teardown

setup "migrate failure marks the SHA failed and leaves the new release"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"; failing migrate; run deploy.sh
expect_rc_nonzero; expect_state failed-sha "$C"; expect_state current-sha "$B"; expect_state previous-sha "$A"
expect_release "$C"; lacks "^up sha"
teardown

setup "ready probe failure marks the SHA failed"
deployed "$B"; ancestor "$B" "$C"; revision "$C"; failing ready; run deploy.sh
expect_rc_nonzero; expect_state failed-sha "$C"; expect_state current-sha "$B"
teardown

setup "--retry clears failed-sha, --unpin clears pinned"
deployed "$B"; echo "$C" >"$T/home/state/failed-sha"; echo "$B" >"$T/home/state/pinned"
run deploy.sh --retry; expect_rc 0; expect_state failed-sha "<absent>"
run deploy.sh --unpin; expect_rc 0; expect_state pinned "<absent>"
teardown

setup "a busy lock makes the timer tick a no-op"
deployed "$B"; ancestor "$B" "$C"; revision "$C"
exec 8>"$ACHILLES_STAGING_LOCK"; flock -n 8
run deploy.sh
exec 8>&-
expect_rc 0; expect_state current-sha "$B"; lacks "^pull"
teardown

setup "a retry after a failed migrate keeps the first pre-deploy dump"
deployed "$B"; ancestor "$B" "$C"; revision "$C"; failing migrate; run deploy.sh
first="$(ls "$T/backups" 2>/dev/null)"; sleep 1
run deploy.sh --retry; : >"$FAKE_DIR/fail"; run deploy.sh
expect_rc 0; expect_state current-sha "$C"
for f in $first; do [ -f "$T/backups/$f" ] || fail "first pre-deploy dump $f was removed"; done
pre=0; for f in "$T/backups"/*pre-deploy-*; do [ -e "$f" ] && pre=$((pre + 1)); done
[ "$pre" -ge 2 ] || fail "retry overwrote the first pre-deploy dump"
teardown

setup "a deploy that recreates the server saves the mail lines first"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
mail_line "$ts" "invite/$M" >>"$FAKE_DIR/server-log"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"
has "logs server"; before "logs server" "up sha-$C"
[ "$(saved)" = "$(mail_line "$ts" "invite/$M")" ] || fail "the saved file is not exactly the mail line: $(saved)"
[ "$(stat -c %a "$T/home/state/mail-links.log")" = 600 ] \
  || fail "saved file mode is $(stat -c %a "$T/home/state/mail-links.log"), want 600"
grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
teardown

setup "a failed save does not fail the deploy and leaves no link in the output"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
mail_line "$(recent_ts)" "invite/$M" >>"$FAKE_DIR/server-log"
failing logs
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_release "$C"
has "logs server" # the save was attempted
grep -q "warning: could not save mail links" "$T/out" \
  || fail "no warning for the failed save: $(tail -3 "$T/out")"
grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
teardown

setup "a first deploy does not warn about the mail-link save"
revision "$C"
mail_line "$(recent_ts)" "invite/$M" >>"$FAKE_DIR/server-log"
failing logs # no server container exists yet, so a failing logs is the normal first-deploy case
run deploy.sh
expect_rc 0; expect_state current-sha "$C"
grep -q "warning: could not save mail links" "$T/out" \
  && fail "a first deploy warned about the mail-link save: $(tail -3 "$T/out")"
teardown

setup "a save keeps fresh lines, drops lines older than the invite TTL and never duplicates"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
( umask 077
  mail_line "2026-01-01T00:00:00.000Z" "invite/old$M" >"$T/home/state/mail-links.log"
  mail_line "$ts" "invite/kept$M" >>"$T/home/state/mail-links.log" )
{ mail_line "$ts" "invite/kept$M"; mail_line "$ts" "invite/new$M"; } >>"$FAKE_DIR/server-log"
# A ts that date -d parses but that is not strict RFC3339 is dropped like an unparsable one.
printf '{"ts":"Dec 4 2026 10:00:00","level":"info","msg":"mail delivered to log","mail_kind":"invite","link":"https://10.9.8.7:8443/invite/lax%s"}\n' "$M" >>"$FAKE_DIR/server-log"
run deploy.sh
expect_rc 0
printf '%s\n%s\n' "$(mail_line "$ts" "invite/kept$M")" "$(mail_line "$ts" "invite/new$M")" >"$T/want"
diff -u "$T/want" "$T/home/state/mail-links.log" \
  || fail "the saved file is not the two fresh lines, old one pruned: $(saved)"
[ "$(stat -c %a "$T/home/state/mail-links.log")" = 600 ] \
  || fail "saved file mode is $(stat -c %a "$T/home/state/mail-links.log"), want 600"
grep -qF "old$M" "$T/home/state/mail-links.log" && fail "a line older than the invite TTL survived"
grep -qF "lax$M" "$T/home/state/mail-links.log" && fail "a line with a non-RFC3339 ts survived"
teardown

setup "a failed merge keeps the saved mail links byte-identical"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
( umask 077
  mail_line "$ts" "invite/kept$M" >"$T/home/state/mail-links.log" )
mail_line "$ts" "invite/new$M" >>"$FAKE_DIR/server-log"
cp "$T/home/state/mail-links.log" "$T/kept-before"
failing awk # the fake awk dies at once, so the merge pipeline fails before it writes anything
run deploy.sh
expect_rc 0; expect_state current-sha "$C"
cmp -s "$T/kept-before" "$T/home/state/mail-links.log" \
  || fail "the kept file changed when the merge failed: $(saved)"
grep -q "warning: could not save mail links" "$T/out" \
  || fail "no warning for the failed merge: $(tail -3 "$T/out")"
[ ! -e "$T/home/state/.mail-links.new" ] || fail "the failed merge left .mail-links.new behind"
grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
teardown

setup "a write error inside the merge keeps the saved mail links byte-identical"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
( umask 077
  mail_line "$ts" "invite/kept$M" >"$T/home/state/mail-links.log" )
mail_line "$ts" "invite/new$M" >>"$FAKE_DIR/server-log"
mail_line "2026-01-01T00:00:00.000Z" "invite/old$M" >>"$FAKE_DIR/server-log"
# .mail-links.new pointed at /dev/full: every write in the merge loop fails, and the stream's last
# line is a dropped one, so a loop whose status is only its last command's would report success
# and the mv would still replace the kept file with a truncated one.
ln -s /dev/full "$T/home/state/.mail-links.new"
cp "$T/home/state/mail-links.log" "$T/kept-before"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"
# No $(saved) in the messages: on the buggy code the kept file may be the /dev/full link, and
# reading that never ends.
cmp -s "$T/kept-before" "$T/home/state/mail-links.log" \
  || fail "the kept file changed when a merge write failed"
grep -q "warning: could not save mail links" "$T/out" \
  || fail "no warning for the failed merge: $(tail -3 "$T/out")"
[ ! -e "$T/home/state/.mail-links.new" ] || fail "the failed merge left .mail-links.new behind"
grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
teardown

setup "a failed rename keeps the saved mail links byte-identical"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
( umask 077
  mail_line "$ts" "invite/kept$M" >"$T/home/state/mail-links.log" )
mail_line "$ts" "invite/new$M" >>"$FAKE_DIR/server-log"
cp "$T/home/state/mail-links.log" "$T/kept-before"
failing mv-mail-links # the merge succeeds, but the rename never replaces the kept file
run deploy.sh
expect_rc 0; expect_state current-sha "$C"
cmp -s "$T/kept-before" "$T/home/state/mail-links.log" \
  || fail "the kept file changed when the rename failed: $(saved)"
grep -q "warning: could not save mail links" "$T/out" \
  || fail "no warning for the failed rename: $(tail -3 "$T/out")"
[ ! -e "$T/home/state/.mail-links.new" ] || fail "the failed rename left .mail-links.new behind"
grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
teardown

setup "an unreadable kept file fails the merge and keeps the old links"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
( umask 077
  mail_line "$ts" "invite/kept$M" >"$T/home/state/mail-links.log" )
mail_line "$ts" "invite/new$M" >>"$FAKE_DIR/server-log"
if [ "$(id -u)" -eq 0 ]; then
  skip "root reads a 000 file anyway, so the read failure cannot be exercised"
else
  cp "$T/home/state/mail-links.log" "$T/kept-before"
  chmod 000 "$T/home/state/mail-links.log"
  run deploy.sh
  expect_rc 0; expect_state current-sha "$C"
  chmod 600 "$T/home/state/mail-links.log" # back to readable, so cmp can compare the kept bytes
  cmp -s "$T/kept-before" "$T/home/state/mail-links.log" \
    || fail "the kept file changed when it could not be read: $(saved)"
  grep -q "warning: could not save mail links" "$T/out" \
    || fail "no warning for the unreadable kept file: $(tail -3 "$T/out")"
  [ ! -e "$T/home/state/.mail-links.new" ] || fail "the failed merge left .mail-links.new behind"
  grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
fi
teardown

setup "a save keeps the mail line out of every command argv the fake records"
ts="$(recent_ts)"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
mail_line "$ts" "invite/$M" >>"$FAKE_DIR/server-log"
# The harness check: planted calls prove every fake wrapper really records argv, so the assertion
# below cannot pass because recording silently broke.
PATH="$T/fakebin:$PATH" grep -qF argv-probe-grep "$FAKE_DIR/server-log" || :
PATH="$T/fakebin:$PATH" sed -n 's/argv-probe-sed/x/p' "$FAKE_DIR/server-log" >/dev/null
PATH="$T/fakebin:$PATH" awk '/argv-probe-awk/' "$FAKE_DIR/server-log" >/dev/null
PATH="$T/fakebin:$PATH" date -d argv-probe-date +%s >/dev/null 2>&1 || :
: >"$T/argv-probe-cat"
PATH="$T/fakebin:$PATH" cat "$T/argv-probe-cat" >/dev/null
for probe in argv-probe-grep argv-probe-sed argv-probe-awk argv-probe-date argv-probe-cat; do
  grep -qF "$probe" "$FAKE_DIR/argv" || fail "the fake recorder missed $probe in: $(cat "$FAKE_DIR/argv")"
done
run deploy.sh
expect_rc 0
[ "$(saved)" = "$(mail_line "$ts" "invite/$M")" ] || fail "the mail line was not saved: $(saved)"
for f in "$FAKE_DIR/argv" "$FAKE_DIR/log" "$FAKE_DIR/psql-argv"; do
  [ -e "$f" ] || continue
  grep -qF "$M" "$f" && fail "a mail link reached a command argv in $f: $(grep -F "$M" "$f")"
done
grep -qF "$M" "$T/out" && fail "the deploy output carries a link"
teardown

# --- firewall.sh -----------------------------------------------------------------------------

fw_env() { # the settings an existing host has in staging.env, iface included
  printf 'ACHILLES_LAN_IFACE=eth0\nACHILLES_LAN_CIDR=192.168.18.0/24\n' >>"$T/etc/staging.env"
}
fw_jump_lines() { grep -E -- '^-A DOCKER-USER .*-j ACHILLES-STAGING$' "$FAKE_DIR/iptables" || true; }

setup "the firewall jump covers every interface, not only the LAN NIC"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh
expect_rc 0
j="$(fw_jump_lines)"
[ "$(printf '%s\n' "$j" | wc -l)" -eq 1 ] || fail "want exactly one jump rule, got: $(printf '%s' "$j" | tr '\n' '|')"
grep -q -- '-i eth0' <<<"$j" && fail "the jump is scoped to the LAN interface: $j"
grep -q -- '-d 10.203.71.10' <<<"$j" || fail "the jump does not target caddy: $j"
grep -q -- '--dports 8443,8444' <<<"$j" || fail "the jump does not target only the published ports: $j"
grep -qF -- '-A ACHILLES-STAGING -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN' "$FAKE_DIR/iptables" \
  || fail "established/related traffic is not returned: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
grep -qF -- '-A ACHILLES-STAGING -s 192.168.18.0/24 -j RETURN' "$FAKE_DIR/iptables" \
  || fail "the LAN CIDR is not returned: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
grep -qF -- '-A ACHILLES-STAGING -s 10.203.71.0/24 -j RETURN' "$FAKE_DIR/iptables" \
  || fail "the compose network subnet is not returned: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
grep -qF -- '-A ACHILLES-STAGING -j DROP' "$FAKE_DIR/iptables" \
  || fail "everything else is not dropped: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
teardown

setup "the firewall replaces a jump scoped to the LAN interface"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -i eth0 -d 10.203.71.10 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh
expect_rc 0
j="$(fw_jump_lines)"
[ "$(printf '%s\n' "$j" | wc -l)" -eq 1 ] || fail "want exactly one jump rule, got: $(printf '%s' "$j" | tr '\n' '|')"
grep -q -- '-i eth0' <<<"$j" && fail "the scoped jump survived: $j"
teardown

setup "--check rejects the scoped jump until apply reconciles it"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -i eth0 -d 10.203.71.10 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n-N ACHILLES-STAGING\n-A ACHILLES-STAGING -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN\n-A ACHILLES-STAGING -s 192.168.18.0/24 -j RETURN\n-A ACHILLES-STAGING -j DROP\n' >"$FAKE_DIR/iptables"
fw_env
run firewall.sh --check; expect_rc_nonzero
run firewall.sh; expect_rc 0
run firewall.sh --check; expect_rc 0
teardown

# --- rollback.sh -----------------------------------------------------------------------------

setup "rollback after a failed migrate returns to current-sha and keeps failed-sha"
deployed "$B" "$A"; printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$C" >"$T/home/state/release.env"
echo "$C" >"$T/home/state/failed-sha"
run rollback.sh
expect_rc 0; expect_release "$B"; expect_state current-sha "$B"; expect_state failed-sha "$C"
expect_state previous-sha "$A"
[ "$(state pinned)" != "<absent>" ] || fail "rollback did not pin"
has "up sha-$B"; lacks "^migrate"; has "checkout $B"
teardown

setup "a rollback saves the mail lines before it recreates the server"
ts="$(recent_ts)"
deployed "$C" "$B"
mail_line "$ts" "invite/$M" >>"$FAKE_DIR/server-log"
run rollback.sh
expect_rc 0; expect_release "$B"
has "logs server"; before "logs server" "up sha-$B"
[ "$(saved)" = "$(mail_line "$ts" "invite/$M")" ] || fail "the mail line was not saved: $(saved)"
grep -qF "$M" "$T/out" && fail "the rollback output carries a link"
teardown

setup "rollback after a completed deploy returns to previous-sha"
deployed "$C" "$B"; run rollback.sh
expect_rc 0; expect_release "$B"; expect_state current-sha "$B"; expect_state previous-sha "$C"
[ "$(state pinned)" != "<absent>" ] || fail "rollback did not pin"
has "up sha-$B"; lacks "^migrate"
teardown

setup "rollback to a named SHA"
deployed "$C" "$B"; run rollback.sh "$A"
expect_rc 0; expect_release "$A"; expect_state current-sha "$A"; has "pull ghcr.io/rantai-dev/achilles-web:sha-$A"
lacks "^migrate"
teardown

setup "rollback from a completed deploy marks it failed, so unpinning does not redeploy it"
deployed "$C" "$B"; ancestor "$B" "$C"; revision "$C"; run rollback.sh
expect_rc 0; expect_state failed-sha "$C"
run deploy.sh --unpin; : >"$FAKE_DIR/log"; run deploy.sh
expect_rc 0; expect_state current-sha "$B"; expect_release "$B"; lacks "^migrate"; lacks "^up "
teardown

setup "rollback that cannot start the target puts the running release back and does not pin"
deployed "$C" "$B"; failing up; run rollback.sh
expect_rc_nonzero; expect_release "$C"; expect_state current-sha "$C"; expect_state previous-sha "$B"
expect_state pinned "<absent>"
[ "$(cat "$FAKE_DIR/checkout" 2>/dev/null)" = "$C" ] || fail "repo not checked out at the running release again"
teardown

setup "rollback with nothing to go back to fails"
deployed "$C"; run rollback.sh
expect_rc_nonzero; expect_release "$C"; lacks "^up "
teardown

echo "deploy_test: $passed passed, $skipped skipped, $failures failed"
[ "$failures" -eq 0 ]
