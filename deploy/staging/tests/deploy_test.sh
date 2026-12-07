#!/usr/bin/env bash
# Acceptance tests for the staging updater, rollback, firewall and installer re-run (plan W1-10,
# items E1-E3, F1; W3-0b; W3-0c). Runs the scripts against fake docker, git, curl, iptables, systemctl and
# ufw (tests/fakebin/fake) in a temporary directory, and checks the state files and the order of
# steps. No Docker and no root needed.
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

# The DOCKER-USER jumps firewall.sh keeps, in order: Caddy's two published TCP ports, then LiveKit's
# TCP and UDP media ports on its fixed compose address.
FW_CADDY='-d 10.203.71.10 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING'
FW_LK_TCP='-d 10.203.71.240 -p tcp -m multiport --dports 7881 -j ACHILLES-STAGING'
FW_LK_UDP='-d 10.203.71.240 -p udp -m multiport --dports 7882 -j ACHILLES-STAGING'
fw_want_jumps() { printf -- '-A DOCKER-USER %s\n' "$FW_CADDY" "$FW_LK_TCP" "$FW_LK_UDP"; }
# The first three DOCKER-USER rules must be exactly the three jumps, in order, and no other rule in
# DOCKER-USER may jump to the chain.
fw_expect_jumps() {
  local first
  first="$(grep -E -- '^-A DOCKER-USER( |$)' "$FAKE_DIR/iptables" | head -n3)"
  [ "$first" = "$(fw_want_jumps)" ] \
    || fail "DOCKER-USER does not start with the three jumps: $(grep -E -- '^-A DOCKER-USER' "$FAKE_DIR/iptables" | tr '\n' '|')"
  [ "$(fw_jump_lines | wc -l)" -eq 3 ] || fail "want exactly three jump rules, got: $(fw_jump_lines | tr '\n' '|')"
  grep -q -- '-i ' <<<"$(fw_jump_lines)" && fail "a jump is scoped to an interface: $(fw_jump_lines | tr '\n' '|')"
}

setup "the firewall jumps cover every interface, Caddy first, then LiveKit TCP and UDP"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh
expect_rc 0
fw_expect_jumps
grep -qF -- '-A ACHILLES-STAGING -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN' "$FAKE_DIR/iptables" \
  || fail "established/related traffic is not returned: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
grep -qF -- '-A ACHILLES-STAGING -s 192.168.18.0/24 -j RETURN' "$FAKE_DIR/iptables" \
  || fail "the LAN CIDR is not returned: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
grep -qF -- '-A ACHILLES-STAGING -s 10.203.71.0/24 -j RETURN' "$FAKE_DIR/iptables" \
  || fail "the compose network subnet is not returned: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
grep -qF -- '-A ACHILLES-STAGING -j DROP' "$FAKE_DIR/iptables" \
  || fail "everything else is not dropped: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
[ "$(grep -c -- '^-A ACHILLES-STAGING ' "$FAKE_DIR/iptables")" -eq 4 ] \
  || fail "the chain has rules beyond the four expected: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
teardown

setup "the firewall replaces a jump scoped to the LAN interface"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -i eth0 -d 10.203.71.10 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh
expect_rc 0
fw_expect_jumps
teardown

setup "--check rejects the scoped jump until apply reconciles it"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -i eth0 -d 10.203.71.10 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n-N ACHILLES-STAGING\n-A ACHILLES-STAGING -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN\n-A ACHILLES-STAGING -s 192.168.18.0/24 -j RETURN\n-A ACHILLES-STAGING -j DROP\n' >"$FAKE_DIR/iptables"
fw_env
run firewall.sh --check; expect_rc_nonzero
run firewall.sh; expect_rc 0
run firewall.sh --check; expect_rc 0
teardown

setup "a host with only the Caddy jump fails --check until apply adds the LiveKit jumps"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -d 10.203.71.10/32 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n-N ACHILLES-STAGING\n-A ACHILLES-STAGING -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN\n-A ACHILLES-STAGING -s 192.168.18.0/24 -j RETURN\n-A ACHILLES-STAGING -s 10.203.71.0/24 -j RETURN\n-A ACHILLES-STAGING -j DROP\n' >"$FAKE_DIR/iptables"
fw_env
run firewall.sh --check; expect_rc_nonzero
run firewall.sh; expect_rc 0
fw_expect_jumps
grep -q -- '-A DOCKER-USER -j RETURN$' "$FAKE_DIR/iptables" || fail "Docker's own RETURN rule was removed"
run firewall.sh --check; expect_rc 0
teardown

setup "the firewall never leaves DOCKER-USER without a jump while it reconciles"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -d 10.203.71.10/32 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh
expect_rc 0
first_insert="$(grep -n -- '^iptables -I DOCKER-USER' "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
first_delete="$(grep -n -- '^iptables -D DOCKER-USER' "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
[ -n "$first_insert" ] || fail "no jump was inserted: $(tr '\n' '|' <"$FAKE_DIR/log")"
if [ -n "$first_delete" ] && [ -n "$first_insert" ] && [ "$first_delete" -lt "$first_insert" ]; then
  fail "a jump was deleted before the new jumps were in place: $(tr '\n' '|' <"$FAKE_DIR/log")"
fi
fw_expect_jumps
teardown

setup "a chain rewrite keeps a final DROP in the chain at every step"
# An old chain without the compose-subnet RETURN, already jumped to from DOCKER-USER: a flush, or a
# DROP appended last, would let every source through until the rewrite finished (or for good, if a
# later command failed).
printf -- '-N DOCKER-USER\n-A DOCKER-USER -d 10.203.71.10/32 -p tcp -m multiport --dports 8443,8444 -j ACHILLES-STAGING\n-A DOCKER-USER -j RETURN\n-N ACHILLES-STAGING\n-A ACHILLES-STAGING -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN\n-A ACHILLES-STAGING -s 192.168.18.0/24 -j RETURN\n-A ACHILLES-STAGING -j DROP\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh
expect_rc 0
lacks '^iptables -F ACHILLES-STAGING'
first_chain_step="$(grep -E -- '^iptables -[AIDF] ACHILLES-STAGING' "$FAKE_DIR/log" | head -1)"
[ "$first_chain_step" = "iptables -I ACHILLES-STAGING 1 -j DROP" ] \
  || fail "the rewrite does not start by putting DROP first: $(tr '\n' '|' <"$FAKE_DIR/log")"
printf -- '-A ACHILLES-STAGING %s\n' '-m conntrack --ctstate RELATED,ESTABLISHED -j RETURN' \
  '-s 192.168.18.0/24 -j RETURN' '-s 10.203.71.0/24 -j RETURN' '-j DROP' >"$T/want-chain"
grep -E -- '^-A ACHILLES-STAGING ' "$FAKE_DIR/iptables" | diff -u "$T/want-chain" - \
  || fail "the rewritten chain is not the four expected rules in order"
teardown

setup "a second apply on a reconciled host changes no rule"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh; expect_rc 0
: >"$FAKE_DIR/log"; cp "$FAKE_DIR/iptables" "$T/rules-before"
run firewall.sh; expect_rc 0
lacks '^iptables -[NFXAID] '
cmp -s "$T/rules-before" "$FAKE_DIR/iptables" || fail "the rules changed on a second apply"
teardown

setup "firewall.sh --print lists every target"
run firewall.sh --print --cidr 192.168.18.0/24
expect_rc 0
for want in "$FW_CADDY" "$FW_LK_TCP" "$FW_LK_UDP"; do
  grep -qF -- "$want" <<<"$(grep -E -- '^iptables -w -I DOCKER-USER [0-9]+ ' "$T/out")" \
    || fail "--print has no insert for '$want': $(tr '\n' '|' <"$T/out")"
done
teardown

# The firewall unit's Exec lines as commands against this checkout's scripts.
fw_unit="$here/../systemd/achilles-staging-firewall.service"
fw_unit_runs=0
fw_unit_run() { # runs every line of the unit whose key is $1, in order; counts them in fw_unit_runs
  local line cmd argv
  fw_unit_runs=0
  while IFS= read -r line; do
    # systemd's command prefixes (- @ : + !) change how a failure counts, not what runs.
    cmd="$(sed -E 's/^[-@:+!]+//' <<<"${line#*=}")"
    case "$cmd" in
      /opt/achilles-staging/bin/*) cmd="${cmd#/opt/achilles-staging/bin/}" ;;
      *) fail "the unit runs '$cmd' as $1, which this test cannot model"; continue ;;
    esac
    read -r -a argv <<<"$cmd"
    run "${argv[@]}"
    fw_unit_runs=$((fw_unit_runs + 1))
  done < <(grep -E "^$1=" "$fw_unit")
}
fw_expect_closed() { # the three jumps lead DOCKER-USER and the chain still ends in DROP
  fw_expect_jumps
  [ "$(grep -E -- '^-A ACHILLES-STAGING ' "$FAKE_DIR/iptables" | tail -n1)" = '-A ACHILLES-STAGING -j DROP' ] \
    || fail "$1: the chain does not end in DROP: $(tr '\n' '|' <"$FAKE_DIR/iptables")"
}

setup "a docker restart keeps the chain closed while docker is down and after it is back"
printf -- '-N DOCKER-USER\n-A DOCKER-USER -j RETURN\n' >"$FAKE_DIR/iptables"
fw_env; run firewall.sh; expect_rc 0
for want in 'PartOf=docker.service' 'After=docker.service' 'WantedBy=docker.service'; do
  grep -qx "$want" "$fw_unit" || fail "the unit lost $want, so nothing re-applies the rules after docker starts"
done
# `systemctl restart docker` stops this unit first (PartOf=), which runs its ExecStop and
# ExecStopPost lines, and starts it again once docker is back. Docker keeps the DOCKER-USER rules
# across its own restart.
fw_unit_run ExecStop; fw_unit_run ExecStopPost
fw_expect_closed "while docker restarts"
rm -f "$T/rc"
fw_unit_run ExecStart
[ "$fw_unit_runs" -ge 1 ] || fail "the unit has no ExecStart that applies the rules"
[ "$fw_unit_runs" -ge 1 ] && expect_rc 0
fw_expect_closed "after docker is back"
teardown

# --- install.sh, re-run on an installed VM -----------------------------------------------------

LK_NAMES="ACHILLES_LIVEKIT_API_KEY ACHILLES_LIVEKIT_API_SECRET ACHILLES_LIVEKIT_UID"
REAL_INSTALL="$(command -v install)"
REAL_JQ="$(command -v jq)"
# The staging.env an installed VM has from before this change: no LiveKit names.
installed_env() {
  cat >"$T/etc/staging.env" <<'EOF'
POSTGRES_PASSWORD=pg0000000000000000000000000000000000000000000000000000000000000000
ACHILLES_S3_ACCESS_KEY_ID=s3id0000000000000000000000000000
ACHILLES_S3_SECRET_ACCESS_KEY=s3secret00000000000000000000000000000000000000000000000000000000
ACHILLES_S3_BUCKET=achilles-staging
ACHILLES_S3_REGION=us-east-1
ACHILLES_STAGING_HOST=192.168.18.171
ACHILLES_APP_PORT=8443
ACHILLES_S3_PORT=8444
ACHILLES_WEB_ORIGIN=https://192.168.18.171:8443
ACHILLES_S3_PUBLIC_ENDPOINT=https://192.168.18.171:8444
ACHILLES_LAN_CIDR=192.168.18.0/24
ACHILLES_LAN_IFACE=eth0
ACHILLES_SEAWEEDFS_UID=10002
EOF
  chmod 600 "$T/etc/staging.env"
}
install_setup() {
  setup "$1"
  for n in install chown systemctl ufw ip jq; do ln -s "$here/fakebin/fake" "$T/fakebin/$n"; done
  export FAKE_REAL_INSTALL="$REAL_INSTALL" FAKE_REAL_JQ="$REAL_JQ" ACHILLES_SYSTEMD_DIR="$T/systemd"
  installed_env
}
env_val() { sed -n "s/^$1=//p" "$T/etc/staging.env"; }
env_count() { grep -c -- "^$1=" "$T/etc/staging.env"; }
lk_yaml() { jq -r "$1" "$T/etc/livekit.yaml"; }

install_setup "a re-run keeps every existing env byte and appends the LiveKit names once"
cp "$T/etc/staging.env" "$T/env-before"
run install.sh
expect_rc 0
size="$(stat -c %s "$T/env-before")"
cmp -s "$T/env-before" <(head -c "$size" "$T/etc/staging.env") || fail "the existing env bytes changed"
for n in $LK_NAMES; do [ "$(env_count "$n")" = 1 ] || fail "$n appears $(env_count "$n") times, want 1"; done
[ "$(tail -n +14 "$T/etc/staging.env" | wc -l)" -eq 3 ] || fail "more than the three LiveKit lines were added: $(tail -n +14 "$T/etc/staging.env")"
[[ "$(env_val ACHILLES_LIVEKIT_API_KEY)" =~ ^API[0-9a-f]{24}$ ]] || fail "API key is not API + 24 hex: $(env_val ACHILLES_LIVEKIT_API_KEY)"
[[ "$(env_val ACHILLES_LIVEKIT_API_SECRET)" =~ ^[0-9a-f]{64}$ ]] || fail "API secret is not 64 hex chars"
[ "$(env_val ACHILLES_LIVEKIT_UID)" = 10003 ] || fail "LiveKit uid is '$(env_val ACHILLES_LIVEKIT_UID)', want 10003"
[ "$(stat -c %a "$T/etc/staging.env")" = 600 ] || fail "staging.env mode is $(stat -c %a "$T/etc/staging.env"), want 600"
teardown

install_setup "a second re-run leaves staging.env byte-identical"
run install.sh; expect_rc 0
cp "$T/etc/staging.env" "$T/env-first"
run install.sh; expect_rc 0
cmp -s "$T/env-first" "$T/etc/staging.env" || fail "the second run changed staging.env: $(diff "$T/env-first" "$T/etc/staging.env")"
teardown

install_setup "a re-run keeps an existing LiveKit key and appends only the missing names"
printf 'ACHILLES_LIVEKIT_API_KEY=APIexisting\n' >>"$T/etc/staging.env"
run install.sh
expect_rc 0
[ "$(env_val ACHILLES_LIVEKIT_API_KEY)" = APIexisting ] || fail "the existing key changed to $(env_val ACHILLES_LIVEKIT_API_KEY)"
for n in $LK_NAMES; do [ "$(env_count "$n")" = 1 ] || fail "$n appears $(env_count "$n") times, want 1"; done
teardown

install_setup "an env file without a final newline gets the names on lines of their own"
printf 'ACHILLES_EXTRA=kept' >>"$T/etc/staging.env"
run install.sh
expect_rc 0
[ "$(env_val ACHILLES_EXTRA)" = kept ] || fail "the last line without a newline was changed: $(tail -4 "$T/etc/staging.env")"
for n in $LK_NAMES; do [ "$(env_count "$n")" = 1 ] || fail "$n is not on a line of its own: $(tail -4 "$T/etc/staging.env")"; done
teardown

install_setup "an empty LiveKit secret line stops the install and changes nothing"
printf 'ACHILLES_LIVEKIT_API_SECRET=\n' >>"$T/etc/staging.env"
cp "$T/etc/staging.env" "$T/env-before"
run install.sh
expect_rc_nonzero
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "staging.env changed although the install failed"
[ ! -e "$T/etc/livekit.yaml" ] || fail "livekit.yaml was rendered with an empty secret"
teardown

install_setup "a failed env check installs no script, so new scripts never sit beside old units"
printf 'ACHILLES_LIVEKIT_API_SECRET=\n' >>"$T/etc/staging.env"
run install.sh
expect_rc_nonzero
dir_has "$T/home/bin" '\.sh$' && fail "scripts were installed although the install failed: $(ls "$T/home/bin")"
teardown

install_setup "livekit.yaml is rendered from staging.env, mode 600, owned by the LiveKit uid"
run install.sh
expect_rc 0
[ -f "$T/etc/livekit.yaml" ] || fail "no livekit.yaml"
[ "$(stat -c %a "$T/etc/livekit.yaml" 2>/dev/null)" = 600 ] || fail "livekit.yaml mode is $(stat -c %a "$T/etc/livekit.yaml" 2>/dev/null), want 600"
key="$(env_val ACHILLES_LIVEKIT_API_KEY)"; secret="$(env_val ACHILLES_LIVEKIT_API_SECRET)"
[ "$(lk_yaml .rtc.node_ip)" = 192.168.18.171 ] || fail "rtc.node_ip is $(lk_yaml .rtc.node_ip)"
[ "$(lk_yaml .rtc.use_external_ip)" = false ] || fail "rtc.use_external_ip is $(lk_yaml .rtc.use_external_ip)"
[ "$(lk_yaml .rtc.tcp_port)" = 7881 ] || fail "rtc.tcp_port is $(lk_yaml .rtc.tcp_port)"
[ "$(lk_yaml .rtc.udp_port)" = 7882 ] || fail "rtc.udp_port is $(lk_yaml .rtc.udp_port)"
[ "$(lk_yaml '.keys | keys | length')" = 1 ] || fail "keys does not hold exactly one pair"
[ "$(jq -r --arg k "$key" '.keys[$k]' "$T/etc/livekit.yaml")" = "$secret" ] || fail "keys does not map the env key to the env secret"
[ "$(lk_yaml .webhook.api_key)" = "$key" ] || fail "webhook.api_key is not the env key"
[ "$(jq -c .webhook.urls "$T/etc/livekit.yaml")" = '["http://server:8080/internal/webhooks/livekit"]' ] \
  || fail "webhook.urls is $(jq -c .webhook.urls "$T/etc/livekit.yaml")"
grep -qE -- '^chown 10003:10003 .*livekit\.yaml' "$FAKE_DIR/log" || fail "livekit.yaml was not given to uid 10003: $(grep chown "$FAKE_DIR/log" | tr '\n' '|')"
teardown

install_setup "the LiveKit secret never reaches a command line or the output"
run install.sh
expect_rc 0
secret="$(env_val ACHILLES_LIVEKIT_API_SECRET)"
[ -n "$secret" ] || fail "no secret was generated"
if [ -n "$secret" ]; then
  # The harness check: the jq wrapper really records argv.
  PATH="$T/fakebin:$PATH" jq -n 'argv-probe-jq' >/dev/null 2>&1 || :
  grep -qF argv-probe-jq "$FAKE_DIR/argv" || fail "the fake recorder missed jq"
  for f in "$FAKE_DIR/argv" "$FAKE_DIR/log" "$T/out"; do
    grep -qF -- "$secret" "$f" && fail "the LiveKit secret is in $f"
  done
fi
teardown

install_setup "a re-run re-applies the firewall without removing it first"
run install.sh
expect_rc 0
has "systemctl enable achilles-staging-firewall.service"
has "systemctl reload-or-restart achilles-staging-firewall.service"
before "systemctl daemon-reload" "systemctl reload-or-restart achilles-staging-firewall.service"
before "systemctl enable achilles-staging-firewall.service" "systemctl reload-or-restart achilles-staging-firewall.service"
lacks "^systemctl enable --now achilles-staging-firewall"
lacks "^systemctl restart achilles-staging-firewall"
grep -qx 'ExecReload=/opt/achilles-staging/bin/firewall.sh' "$T/systemd/achilles-staging-firewall.service" \
  || fail "the installed firewall unit has no ExecReload that applies the rules"
teardown

install_setup "a re-run allows the LiveKit ports from the LAN in ufw"
run install.sh
expect_rc 0
has "ufw allow from 192.168.18.0/24 to any port 8443,8444 proto tcp"
has "ufw allow from 192.168.18.0/24 to any port 7881 proto tcp"
has "ufw allow from 192.168.18.0/24 to any port 7882 proto udp"
teardown

install_setup "a dry run on an installed VM writes nothing and names what it would do"
cp "$T/etc/staging.env" "$T/env-before"
run install.sh --dry-run
expect_rc 0
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "a dry run changed staging.env"
[ ! -e "$T/etc/livekit.yaml" ] || fail "a dry run wrote livekit.yaml"
for n in $LK_NAMES; do grep -qF -- "$n" "$T/out" || fail "the dry run does not name $n: $(tr '\n' '|' <"$T/out")"; done
grep -qF -- "livekit.yaml" "$T/out" || fail "the dry run does not mention livekit.yaml"
lacks "^systemctl"; lacks "^ufw"
teardown

install_setup "a dry run on a fresh host writes nothing and names the LiveKit settings"
rm -f "$T/etc/staging.env"
run install.sh --dry-run --host 192.168.18.171 --lan-cidr 192.168.18.0/24 --lan-iface eth0
expect_rc 0
[ ! -e "$T/etc/staging.env" ] || fail "a dry run wrote staging.env"
[ ! -e "$T/etc/livekit.yaml" ] || fail "a dry run wrote livekit.yaml"
for n in $LK_NAMES; do grep -qF -- "$n" "$T/out" || fail "the dry run does not name $n: $(tr '\n' '|' <"$T/out")"; done
grep -qF -- "livekit.yaml" "$T/out" || fail "the dry run does not mention livekit.yaml"
grep -qF -- "7882" "$T/out" || fail "the dry run does not show the ufw rule for 7882: $(tr '\n' '|' <"$T/out")"
teardown

install_setup "a fresh install writes the LiveKit names with the other secrets"
rm -f "$T/etc/staging.env"
run install.sh --host 192.168.18.171 --lan-cidr 192.168.18.0/24 --lan-iface eth0
expect_rc 0
for n in POSTGRES_PASSWORD $LK_NAMES; do [ "$(env_count "$n")" = 1 ] || fail "$n appears $(env_count "$n") times, want 1"; done
[ "$(lk_yaml .rtc.node_ip)" = 192.168.18.171 ] || fail "rtc.node_ip is $(lk_yaml .rtc.node_ip)"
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
