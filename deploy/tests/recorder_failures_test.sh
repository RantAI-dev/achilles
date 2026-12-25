#!/usr/bin/env bash
# Round-3 failure-path tests for the standalone staging recorder scripts: failing docker ps /
# inspect / psql calls, second-up RestartCount handling, settle validation, restore.sh rollback
# and signal trap, install.sh xtrace on filled key, recorder.sh status and locks.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
STG_DIR="$REPO_ROOT/deploy/staging"
BIN="$STG_DIR/bin"
FAKE="$STG_DIR/tests/fakebin/fake"

REAL_GREP="$(command -v grep)"
REAL_DATE="$(command -v date)"
REAL_SED="$(command -v sed)"
REAL_AWK="$(command -v awk)"
REAL_CAT="$(command -v cat)"
REAL_MV="$(command -v mv)"
REAL_INSTALL="$(command -v install)"
REAL_JQ="$(command -v jq)"
REAL_PYTHON3="$(command -v python3)"
REAL_CURL="$(command -v curl)"

B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
SAMPLE_KEY="AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8="
REC_PROJECT="achilles-staging-recorder"
REC_IMG_ID="sha256:2222222222222222222222222222222222222222222222222222222222222222"

failures=0; passed=0; case_name=""; case_ok=1
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2 ACHILLES_PROBE_TIMEOUT_SECONDS=4
  export ACHILLES_SYSTEMD_DIR="$T/systemd"
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/.git" \
    "$T/home/repo/deploy/staging/edge" "$T/home/state" "$T/backups"
  : >"$FAKE_DIR/log"; : >"$FAKE_DIR/ancestors"
  for n in docker git curl id iptables grep date sed awk cat mv install chown systemctl ufw ip jq python3; do
    ln -s "$FAKE" "$T/fakebin/$n"
  done
  export FAKE_REAL_GREP="$REAL_GREP" FAKE_REAL_DATE="$REAL_DATE" FAKE_REAL_SED="$REAL_SED" \
    FAKE_REAL_AWK="$REAL_AWK" FAKE_REAL_CAT="$REAL_CAT" FAKE_REAL_MV="$REAL_MV" \
    FAKE_REAL_INSTALL="$REAL_INSTALL" FAKE_REAL_JQ="$REAL_JQ" FAKE_REAL_PYTHON3="$REAL_PYTHON3" \
    FAKE_REAL_CURL="$REAL_CURL"
  cat >"$T/etc/staging.env" <<EOF
ACHILLES_STAGING_HOST=10.9.8.7
ACHILLES_APP_PORT=8443
ACHILLES_S3_PORT=8444
POSTGRES_PASSWORD=pg0000000000000000000000000000000000000000000000000000000000000000
ACHILLES_S3_ACCESS_KEY_ID=s3id0000000000000000000000000000
ACHILLES_S3_SECRET_ACCESS_KEY=s3secret00000000000000000000000000000000000000000000000000000000
ACHILLES_S3_BUCKET=achilles-staging
ACHILLES_S3_REGION=us-east-1
ACHILLES_WEB_ORIGIN=https://10.9.8.7:8443
ACHILLES_S3_PUBLIC_ENDPOINT=https://10.9.8.7:8444
ACHILLES_LAN_CIDR=192.168.18.0/24
ACHILLES_LAN_IFACE=eth0
ACHILLES_SEAWEEDFS_UID=10002
ACHILLES_LIVEKIT_API_KEY=API0123456789abcdef01234567
ACHILLES_LIVEKIT_API_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
ACHILLES_LIVEKIT_UID=10003
ACHILLES_RECORDER_IMAGE=achilles-recorder:local
ACHILLES_RECORDING_LOG_KEY=$SAMPLE_KEY
EOF
  printf 'services:\n  caddy:\n  livekit:\n  seaweedfs:\n' >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'services:\n  recorder-capture:\n  recorder-compose:\n' >"$T/home/repo/deploy/staging/recorder.compose.yaml"
  printf '{\n\tadmin 127.0.0.1:2019\n}\n' >"$T/home/repo/deploy/staging/edge/Caddyfile"
  echo "$B" >"$T/home/state/current-sha"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$B" >"$T/home/state/release.env"
  install_wrapper
}

teardown() { [ "$case_ok" -eq 1 ] && passed=$((passed + 1)); rm -rf "$T"; }
run() { PATH="$T/fakebin:$PATH" ACHILLES_RECORDER_SETTLE_SECONDS="${SETTLE:-0}" bash "$BIN/$1" "${@:2}" >"$T/out" 2>&1; echo $? >"$T/rc"; }
expect_rc() { [ "$(cat "$T/rc")" = "$1" ] || fail "exit $(cat "$T/rc"), want $1; out: $(tail -10 "$T/out")"; }
expect_nonzero() { [ "$(cat "$T/rc")" != 0 ] || fail "exit 0, want non-zero; out: $(tail -6 "$T/out")"; }
lacks() { ! grep -qE -- "$1" "$FAKE_DIR/log" || fail "unexpected '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
has_re() { grep -qE -- "$1" "$FAKE_DIR/log" || fail "missing '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }

install_wrapper() {
  mkdir -p "$T/real"; mv "$T/fakebin/docker" "$T/real/docker"
  cat >"$T/fakebin/docker" <<WRAPPER
#!/usr/bin/env bash
args=" \$* "
if [ "\${1:-}" = "compose" ] && [[ "\$args" == *"-p $REC_PROJECT"* ]]; then
  if [[ "\$args" == *" up "* ]]; then
    printf 'rec-up\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/up-creates-new" ] && { cp "$FAKE_DIR/up-creates-new" "$FAKE_DIR/cap-cid"; }
    if [ -f "$FAKE_DIR/signal-during-rec-up" ]; then
      rm -f "$FAKE_DIR/signal-during-rec-up"
      kill -TERM "\$PPID" 2>/dev/null || true
      sleep 1
    fi
    if [ -f "$FAKE_DIR/up-fail-msg" ]; then cat "$FAKE_DIR/up-fail-msg" >&2; exit 1; fi
    exit 0
  fi
  if [[ "\$args" == *" down "* ]]; then
    printf 'rec-down\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-down-fail" ] && exit 1
    exit 0
  fi
  if [[ "\$args" == *" logs "* ]]; then
    printf 'rec-logs\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-logs-fail" ] && exit 1
    cat "$FAKE_DIR/rec-logs" 2>/dev/null || true; exit 0
  fi
  if [[ "\$args" == *" ps --services --status running --status restarting"* ]]; then
    printf 'rec-ps-running-restarting\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-ps-fail" ] && exit 1
    cat "$FAKE_DIR/rec-running-svcs" 2>/dev/null || true; exit 0
  fi
  if [[ "\$args" == *" ps --all "* ]]; then
    printf 'rec-ps-all\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-ps-fail" ] && exit 1
    cat "$FAKE_DIR/rec-ps-all" 2>/dev/null || true; exit 0
  fi
  if [[ "\$args" == *" stop "* ]]; then
    printf 'rec-stop %s\n' "\$*" >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-stop-fail" ] && exit 1
    exit 0
  fi
  if [[ "\$args" == *" start "* ]]; then
    printf 'rec-start %s\n' "\$*" >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-start-fail" ] && exit 1
    exit 0
  fi
fi
if [ "\${1:-}" = "compose" ] && [[ "\$args" == *" ps -q server "* ]]; then
  [ -f "$FAKE_DIR/server-ps-fail" ] && exit 1
  [ -f "$FAKE_DIR/server-running" ] && echo "srv-cid"
  exit 0
fi
if [ "\${1:-}" = "compose" ] && [[ "\$args" == *" stop server "* ]]; then
  printf 'stop server\n' >>"$FAKE_DIR/log"
  if [ -f "$FAKE_DIR/signal-during-stop-server" ]; then
    rm -f "$FAKE_DIR/signal-during-stop-server"
    kill -TERM "\$PPID" 2>/dev/null || true
    sleep 1
  fi
  [ -f "$FAKE_DIR/server-stop-fail" ] && exit 1
  exit 0
fi
if [ "\${1:-}" = "compose" ] && [[ "\$args" == *" up -d --wait server "* ]]; then
  printf 'up server\n' >>"$FAKE_DIR/log"
  if [ -f "$FAKE_DIR/signal-during-recovery" ] && [ -f "$FAKE_DIR/restore-pgid" ]; then
    rm -f "$FAKE_DIR/signal-during-recovery"
    rpgid="\$(cat "$FAKE_DIR/restore-pgid")"
    mypgid="\$(ps -o pgid= -p \$\$ | tr -d ' ')"
    [ "\$mypgid" != "\$rpgid" ] && printf 'recovery-isolated-pgroup\n' >>"$FAKE_DIR/log"
    kill -TERM "-\$rpgid" 2>/dev/null || true
    sleep 1
  fi
  [ -f "$FAKE_DIR/server-up-fail" ] && exit 1
  exit 0
fi
if [ "\${1:-}" = "volume" ] && [ "\${2:-}" = "rm" ]; then
  printf 'volume-rm\n' >>"$FAKE_DIR/log"
  [ -f "$FAKE_DIR/volume-rm-fail" ] && exit 1
  exit 0
fi
if [ "\${1:-}" = "network" ] && [ "\${2:-}" = "inspect" ]; then
  [ -f "$FAKE_DIR/net-missing" ] && exit 1
  [ -f "$FAKE_DIR/live-network.json" ] && cat "$FAKE_DIR/live-network.json"
  exit 0
fi
if [ "\${1:-}" = "image" ] && [ "\${2:-}" = "inspect" ]; then
  [ -f "$FAKE_DIR/rec-image-missing" ] && [[ "\$args" == *" achilles-recorder:"* ]] && exit 1
  [[ "\$args" == *" achilles-recorder:"* ]] && { echo "$REC_IMG_ID"; exit 0; }
fi
if [ "\${1:-}" = "ps" ]; then
  if [[ "\$args" == *"com.docker.compose.project=$REC_PROJECT"* ]]; then
    [ -f "$FAKE_DIR/rec-docker-ps-fail" ] && exit 1
    if [[ "\$args" == *"com.docker.compose.service=recorder-capture"* ]]; then
      if [ -f "$FAKE_DIR/rec-svc-ps-fail-before-up" ] && ! grep -qx 'rec-up' "$FAKE_DIR/log"; then exit 1; fi
      if [ -f "$FAKE_DIR/rec-svc-ps-fail-after-up" ] && grep -qx 'rec-up' "$FAKE_DIR/log"; then exit 1; fi
      if [ -f "$FAKE_DIR/cap-change-during-settle" ] && grep -qx 'rec-up' "$FAKE_DIR/log"; then
        scf="$FAKE_DIR/cap-ps-after-up"; sn=0; [ -f "\$scf" ] && sn="\$(cat "\$scf")"
        sn=\$((sn + 1)); echo "\$sn" >"\$scf"
        [ "\$sn" -ge 2 ] && { echo "cap-changed-settle"; exit 0; }
      fi
      cat "$FAKE_DIR/cap-cid" 2>/dev/null || true; exit 0
    fi
    if [[ "\$args" == *"com.docker.compose.service=recorder-compose"* ]]; then
      if [ -f "$FAKE_DIR/rec-cmp-ps-fail-after-up" ] && grep -qx 'rec-up' "$FAKE_DIR/log"; then exit 1; fi
      cat "$FAKE_DIR/cmp-cid" 2>/dev/null || true; exit 0
    fi
    [ -f "$FAKE_DIR/rec-exists" ] || [ -f "$FAKE_DIR/rec-running" ] && echo "cid-rec-cap"
    exit 0
  fi
  if [[ "\$args" == *"com.docker.compose.service=livekit"* ]]; then
    [ -f "$FAKE_DIR/lk-ps-fail" ] && exit 1
    [ -f "$FAKE_DIR/lk-running" ] && echo "cid-lk"
    exit 0
  fi
  if [[ "\$args" == *"com.docker.compose.service=postgres"* ]]; then
    [ -f "$FAKE_DIR/pg-ps-fail" ] && exit 1
    [ -f "$FAKE_DIR/pg-missing" ] && exit 0
    echo "cid-pg"; exit 0
  fi
fi
if [ "\${1:-}" = "inspect" ]; then
  if [[ "\$args" == *"RestartCount"* ]]; then
    cnt_file="$FAKE_DIR/insp-count"; n=0; [ -f "\$cnt_file" ] && n="\$(cat "\$cnt_file")"
    echo "\$((n + 1))" >"\$cnt_file"
    if [ -f "$FAKE_DIR/cap-inspect-fail" ] && [[ "\$args" == *" cap-"* ]]; then exit 1; fi
    if [[ "\$args" == *" cap-"* ]]; then
      cap_cnt_file="$FAKE_DIR/cap-insp-count"; cn=0; [ -f "\$cap_cnt_file" ] && cn="\$(cat "\$cap_cnt_file")"
      cn=\$((cn + 1)); echo "\$cn" >"\$cap_cnt_file"
      if [ -f "$FAKE_DIR/cap-inspect-fail-after-settle" ] && [ "\$cn" -ge 2 ]; then exit 1; fi
    fi
    if [[ "\$args" == *" cap-"* ]] && [ -f "$FAKE_DIR/cap-state-seq" ]; then
      sed -n "\$((n + 1))p" "$FAKE_DIR/cap-state-seq"
      [ -s "$FAKE_DIR/cap-state-seq" ] && exit 0
    fi
    echo "true 0"; exit 0
  fi
  if [[ "\$args" == *"com.docker.compose.project"* ]]; then
    [ -f "$FAKE_DIR/rec-inspect-fail" ] && exit 1
    echo "$REC_PROJECT"; exit 0
  fi
  if [[ "\$args" == *"{{.Image}}"* ]]; then
    [ -f "$FAKE_DIR/rec-image-inspect-fail" ] && exit 1
    echo "$REC_IMG_ID"; exit 0
  fi
fi
if [[ "\$args" == *" psql "* ]]; then
  if [[ "\$args" == *"DROP DATABASE IF EXISTS "* ]]; then
    printf 'psql-drop-scratch\n' >>"$FAKE_DIR/log"
    exit 0
  fi
  if [[ "\$args" == *"SELECT datname FROM pg_database WHERE datname IN"* ]]; then
    printf 'psql-inspect-swap\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/swap-inspect-fail" ] && exit 1
    if [ -f "$FAKE_DIR/swap-prev-name" ]; then
      pv="\$(cat "$FAKE_DIR/swap-prev-name")"
      if [ -f "$FAKE_DIR/swap-did-rename" ]; then
        printf 'achilles\n%s\n' "\$pv"
      else
        printf 'achilles\nachilles_restore\n'
      fi
    fi
    exit 0
  fi
  if [[ "\$args" == *"SELECT datname FROM pg_database WHERE datname LIKE"* ]]; then
    if [ -f "$FAKE_DIR/signal-during-old-prevs" ]; then
      rm -f "$FAKE_DIR/signal-during-old-prevs"
      if [ -f "$FAKE_DIR/restore-pgid" ]; then
        kill -TERM "-\$(cat "$FAKE_DIR/restore-pgid")" 2>/dev/null || true
      else
        kill -TERM "\$PPID" 2>/dev/null || true
      fi
      sleep 1
    fi
    exit 0
  fi
  if [[ "\$args" == *"ALTER DATABASE achilles RENAME TO "*"ALTER DATABASE achilles_restore RENAME TO achilles"* ]]; then
    printf 'psql-atomic-swap\n' >>"$FAKE_DIR/log"
    pv="\$(printf '%s' "\$args" | "$REAL_SED" -n 's/.*ALTER DATABASE achilles RENAME TO \([a-z0-9_]*\).*/\1/p')"
    [ -n "\$pv" ] && printf '%s\n' "\$pv" >"$FAKE_DIR/swap-prev-name"
    if [ -f "$FAKE_DIR/swap-exit-130-after" ]; then
      : >"$FAKE_DIR/swap-did-rename"; : >"$FAKE_DIR/db-achilles-exists"; exit 130
    fi
    if [ -f "$FAKE_DIR/swap-exit-130-before" ]; then
      rm -f "$FAKE_DIR/swap-did-rename"; : >"$FAKE_DIR/db-achilles-exists"; exit 130
    fi
    if [ -f "$FAKE_DIR/swap-fail-unknown" ]; then
      rm -f "$FAKE_DIR/db-achilles-exists"; exit 1
    fi
    : >"$FAKE_DIR/swap-did-rename"; : >"$FAKE_DIR/db-achilles-exists"
    if [ -f "$FAKE_DIR/signal-during-swap" ] && [ -f "$FAKE_DIR/restore-pgid" ]; then
      rm -f "$FAKE_DIR/signal-during-swap"
      kill -TERM "-\$(cat "$FAKE_DIR/restore-pgid")" 2>/dev/null || true
      sleep 1
    fi
    exit 0
  fi
  if [[ "\$args" == *"ALTER DATABASE achilles RENAME TO "* ]]; then
    printf 'psql-rename-achilles-away\n' >>"$FAKE_DIR/log"
    rm -f "$FAKE_DIR/db-achilles-exists"
    if [ -f "$FAKE_DIR/signal-during-rename1" ]; then
      rm -f "$FAKE_DIR/signal-during-rename1"
      kill -TERM "\$PPID" 2>/dev/null || true
      sleep 1
    fi
    exit 0
  fi
  if [[ "\$args" == *"ALTER DATABASE "*" RENAME TO achilles"* ]]; then
    printf 'psql-rename-to-achilles\n' >>"$FAKE_DIR/log"
    : >"$FAKE_DIR/db-achilles-exists"
    exit 0
  fi
  if [[ "\$args" == *"meeting_recording_consents"* ]]; then
    [ -f "$FAKE_DIR/consents-psql-fail" ] && exit 1
    echo 1; exit 0
  fi
  if [[ "\$args" == *"meeting_recordings"* ]]; then
    [ -f "$FAKE_DIR/rust-psql-fail" ] && exit 1
    echo 0; exit 0
  fi
fi
if [[ "\$args" == *" pg_restore --exit-on-error "* ]] && [ -f "$FAKE_DIR/signal-during-restore" ]; then
  rm -f "$FAKE_DIR/signal-during-restore"
  if [ -f "$FAKE_DIR/restore-pgid" ]; then
    kill -TERM "-\$(cat "$FAKE_DIR/restore-pgid")" 2>/dev/null || true
  else
    kill -TERM "\$PPID" 2>/dev/null || true
  fi
  sleep 2
  exit 1
fi
exec "$T/real/docker" "\$@"
WRAPPER
  chmod +x "$T/fakebin/docker"
}

# --- Point 1: failing docker ps gives 2 / unknown / refuses -----------------------------------

setup "failing docker ps fails closed in media.sh, restore.sh, recreate-network.sh, install.sh and recorder.sh"
# media.sh: recorder docker ps failure -> unknown
: >"$FAKE_DIR/rec-docker-ps-fail"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "unknown" ] || fail "media.sh returned '$got' on failing recorder docker ps"
# restore.sh: recorder docker ps failure stops before stopping server
: >"$FAKE_DIR/server-running"; printf 'FAKEDUMP\n' >"$T/dump"
run restore.sh "$T/dump"; expect_nonzero; lacks '^stop server$'
# recreate-network.sh: recorder docker ps failure refuses
cat >"$FAKE_DIR/live-network.json" <<'JSON'
[{"IPAM":{"Config":[{"Subnet":"10.203.71.0/24","IPRange":"10.203.71.0/24","Gateway":"10.203.71.1"}]},"Containers":{}}]
JSON
cat >"$FAKE_DIR/compose-config.json" <<'JSON'
{"networks":{"achilles":{"name":"achilles-staging_achilles","ipam":{"config":[{"subnet":"10.203.71.0/24","ip_range":"10.203.71.64/26","gateway":"10.203.71.1"}]}}},"services":{}}
JSON
run recreate-network.sh; expect_nonzero; lacks '^down '
# install.sh: recorder docker ps failure stops before writing files
rm -f "$T/etc/livekit.yaml"
run install.sh; expect_nonzero
[ ! -e "$T/etc/livekit.yaml" ] || fail "install.sh wrote livekit.yaml on failing recorder docker ps"
# recorder.sh up: answer 2 refuses and touches no volume (Point 2)
: >"$FAKE_DIR/log"; run recorder.sh up; expect_nonzero; lacks '^volume-rm$'; lacks '^rec-up$'
rm -f "$FAKE_DIR/rec-docker-ps-fail"

# media.sh: failing LiveKit docker ps -> unknown
: >"$FAKE_DIR/lk-ps-fail"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "unknown" ] || fail "media.sh returned '$got' on failing livekit docker ps"
rm -f "$FAKE_DIR/lk-ps-fail"

# restore.sh: failing server docker compose ps stops before stopping anything
: >"$FAKE_DIR/server-ps-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero; lacks '^stop server$'; lacks '^rec-stop '
rm -f "$FAKE_DIR/server-ps-fail"

# recorder.sh up: failing postgres docker ps / consents psql / network inspect refuse
: >"$FAKE_DIR/pg-ps-fail"; run recorder.sh up; expect_nonzero; lacks '^rec-up$'; rm -f "$FAKE_DIR/pg-ps-fail"
: >"$FAKE_DIR/consents-psql-fail"; run recorder.sh up; expect_nonzero; lacks '^rec-up$'; rm -f "$FAKE_DIR/consents-psql-fail"

# lib.sh: stg_rust_recordings_count failing postgres docker ps -> unknown / refused
: >"$FAKE_DIR/rec-running"; : >"$FAKE_DIR/pg-ps-fail"; : >"$FAKE_DIR/log"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "unknown" ] || fail "media.sh returned '$got' on failing postgres docker ps in stg_rust_recordings_count"
run recorder.sh down; expect_nonzero; lacks '^rec-down$'
grep -qF "unknown unfinished rust recording" "$T/out" || fail "recorder.sh down missing unknown message: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-running" "$FAKE_DIR/pg-ps-fail"
teardown

# --- Points 3, 4, 10, 11: second up RestartCount, settle validation, up output, volume rm -----

setup "recorder.sh up handles existing RestartCount, new restarted container, running!=true, settle check and up output"
# Healthy second up with existing RestartCount=2 succeeds and does not stop recorder.
: >"$FAKE_DIR/rec-exists"; echo "cap-1" >"$FAKE_DIR/cap-cid"; echo "cmp-1" >"$FAKE_DIR/cmp-cid"
printf 'true 2\ntrue 0\ntrue 2\ntrue 0\n' >"$FAKE_DIR/cap-state-seq"
run recorder.sh up; expect_rc 0; lacks '^rec-down$'

# Second up where existing unchanged container fails during settle leaves it running.
rm -f "$FAKE_DIR/insp-count"; : >"$FAKE_DIR/log"
printf 'true 2\ntrue 0\ntrue 3\ntrue 0\n' >"$FAKE_DIR/cap-state-seq"
run recorder.sh up; expect_nonzero; lacks '^rec-down$'
grep -qF "did not stop the existing recorder" "$T/out" || fail "did not keep existing recorder: $(cat "$T/out")"

# New container that already restarted before first note fails and cleans up.
rm -f "$FAKE_DIR/insp-count" "$FAKE_DIR/rec-exists"; echo "cap-old" >"$FAKE_DIR/cap-cid"; echo "cap-new" >"$FAKE_DIR/up-creates-new"
: >"$FAKE_DIR/log"; printf 'true 1\ntrue 0\n' >"$FAKE_DIR/cap-state-seq"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
rm -f "$FAKE_DIR/up-creates-new"

# running != true fails and cleans up (Point 12).
rm -f "$FAKE_DIR/insp-count" "$FAKE_DIR/cap-cid"; : >"$FAKE_DIR/log"
echo "cap-new" >"$FAKE_DIR/up-creates-new"
printf 'false 0\ntrue 0\n' >"$FAKE_DIR/cap-state-seq"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
rm -f "$FAKE_DIR/up-creates-new" "$FAKE_DIR/cap-state-seq"

# Bad ACHILLES_RECORDER_SETTLE_SECONDS rejected before up (Point 4).
for bad_s in -1 61 abc; do
  : >"$FAKE_DIR/log"
  SETTLE="$bad_s" run recorder.sh up; expect_nonzero; lacks '^rec-up$'
  grep -qF "ACHILLES_RECORDER_SETTLE_SECONDS" "$T/out" || fail "missing settle error for '$bad_s'"
done

# Failing ps inside check_started_services cleans up with message (Point 4).
: >"$FAKE_DIR/rec-svc-ps-fail-after-up"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
grep -qF "could not list" "$T/out" || fail "missing ps failure message: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-svc-ps-fail-after-up"

# Failed up prints last lines of up's own output (Point 10).
printf 'up-boom-detail\n' >"$FAKE_DIR/up-fail-msg"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
grep -qF "up-boom-detail" "$T/out" || fail "missing up output: $(cat "$T/out")"
# Failing cleanup down during failed up warns and still runs volume-rm (recorder.sh:100).
: >"$FAKE_DIR/rec-down-fail"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'; has_re '^volume-rm$'
grep -qF "warning: failed to stop recorder after failure" "$T/out" || fail "missing cleanup down warning: $(cat "$T/out")"
rm -f "$FAKE_DIR/up-fail-msg" "$FAKE_DIR/rec-down-fail"

# Failing first docker inspect in check_started_services cleans up with message (recorder.sh:137).
rm -f "$FAKE_DIR/insp-count" "$FAKE_DIR/cap-insp-count" "$FAKE_DIR/cap-cid" "$FAKE_DIR/rec-exists"
echo "cap-new" >"$FAKE_DIR/up-creates-new"; echo "cmp-1" >"$FAKE_DIR/cmp-cid"
: >"$FAKE_DIR/cap-inspect-fail"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
grep -qF "could not inspect recorder-capture container" "$T/out" || fail "missing first inspect error: $(cat "$T/out")"
rm -f "$FAKE_DIR/cap-inspect-fail"

# Failing docker inspect after settle in check_started_services cleans up with message (recorder.sh:164).
rm -f "$FAKE_DIR/insp-count" "$FAKE_DIR/cap-insp-count" "$FAKE_DIR/cap-cid"
: >"$FAKE_DIR/cap-inspect-fail-after-settle"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
grep -qF "could not inspect recorder-capture container after settle" "$T/out" || fail "missing settle inspect error: $(cat "$T/out")"
rm -f "$FAKE_DIR/cap-inspect-fail-after-settle" "$FAKE_DIR/up-creates-new" "$FAKE_DIR/cap-cid" "$FAKE_DIR/cmp-cid"

# Unremovable old scratch volume stops up when no containers exist (Point 11).
: >"$FAKE_DIR/volume-rm-fail"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; lacks '^rec-up$'

# recorder.sh down failure exits non-zero.
rm -f "$FAKE_DIR/volume-rm-fail"; : >"$FAKE_DIR/rec-down-fail"
run recorder.sh down; expect_nonzero
teardown

# --- Point 5 & 8: restore.sh rollback, restarting status and signal trap ----------------------

setup "restore.sh stops restarting recorder, restores both on partial failure and on SIGTERM"
: >"$FAKE_DIR/server-running"; : >"$FAKE_DIR/rec-running"; echo "recorder-capture" >"$FAKE_DIR/rec-running-svcs"
printf 'FAKEDUMP\n' >"$T/dump"

# Recorder stop fails after server stopped -> server is started back up.
: >"$FAKE_DIR/rec-stop-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero
has_re '^rec-ps-running-restarting$'
has_re '^up server$'
rm -f "$FAKE_DIR/rec-stop-fail"

# Server fails to start after swap -> recorder is STILL started back up and failure named.
: >"$FAKE_DIR/server-up-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero
has_re '^rec-start .* recorder-capture$'
grep -qF "server failed to start" "$T/out" || fail "missing server start warning: $(cat "$T/out")"
rm -f "$FAKE_DIR/server-up-fail"

# Recorder fails to start after swap -> server is STILL started back up and failure named (restore.sh:61).
: >"$FAKE_DIR/rec-start-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero
has_re '^up server$'
grep -qF "recorder failed to start" "$T/out" || fail "missing recorder start warning: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-start-fail"

# Server stop fails -> restore_failed drops scratch and starts server back up (restore.sh:95).
: >"$FAKE_DIR/server-stop-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero
has_re '^psql-drop-scratch$'
has_re '^up server$'
grep -qF "failed to stop server" "$T/out" || fail "missing server stop error: $(cat "$T/out")"
rm -f "$FAKE_DIR/server-stop-fail"

# Signal mid-restore -> scratch DB is dropped and both server and recorder are started back up.
: >"$FAKE_DIR/signal-during-restore"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero
grep -q '^psql-drop-scratch$' < <(sed -n '/^create-database achilles_restore$/,$p' "$FAKE_DIR/log") \
  || fail "on_signal did not drop scratch DB after restore: $(tr '\n' '|' <"$FAKE_DIR/log")"
has_re '^up server$'
has_re '^rec-start .* recorder-capture$'

# Signal during the first rename of the swap -> ignored until swap finishes; achilles exists and services run.
: >"$FAKE_DIR/db-achilles-exists"; : >"$FAKE_DIR/signal-during-swap"; : >"$FAKE_DIR/log"
setsid bash -c "echo \$\$ >'$FAKE_DIR/restore-pgid'; PATH='$T/fakebin:$PATH' exec bash '$BIN/restore.sh' '$T/dump'" >"$T/out" 2>&1; echo $? >"$T/rc"
rm -f "$FAKE_DIR/restore-pgid"
expect_rc 0
[ -f "$FAKE_DIR/db-achilles-exists" ] || fail "achilles database missing after SIGTERM during swap"
has_re '^psql-atomic-swap$'
has_re '^up server$'
has_re '^rec-start .* recorder-capture$'
grep -qF "restored data is live" "$T/out" || fail "missing 'restored data is live': $(cat "$T/out")"

# Swap renamed both DBs then exited 130 -> inspects pg_database, drops nothing, starts services, says live.
: >"$FAKE_DIR/swap-exit-130-after"; : >"$FAKE_DIR/log"; rm -f "$FAKE_DIR/swap-prev-name"
run restore.sh "$T/dump"; expect_rc 0
has_re '^psql-inspect-swap$'
! grep -q '^psql-drop-scratch$' < <(sed -n '/^psql-atomic-swap$/,$p' "$FAKE_DIR/log") \
  || fail "dropped scratch DB after swap succeeded"
has_re '^up server$'
has_re '^rec-start .* recorder-capture$'
grep -qF "restored data is live" "$T/out" || fail "130-after missing 'restored data is live': $(cat "$T/out")"
rm -f "$FAKE_DIR/swap-exit-130-after"

# Swap exited 130 without renaming -> inspects pg_database, drops scratch, restarts services, exits 1.
: >"$FAKE_DIR/swap-exit-130-before"; : >"$FAKE_DIR/log"; rm -f "$FAKE_DIR/swap-prev-name"
run restore.sh "$T/dump"; expect_nonzero
has_re '^psql-inspect-swap$'
grep -q '^psql-drop-scratch$' < <(sed -n '/^psql-atomic-swap$/,$p' "$FAKE_DIR/log") \
  || fail "did not drop scratch DB when swap did not happen"
has_re '^up server$'
grep -qF "untouched" "$T/out" || fail "130-before missing untouched message: $(cat "$T/out")"
rm -f "$FAKE_DIR/swap-exit-130-before"

# Swap failed and pg_database cannot be read -> drops nothing, names exact DBs on last line, exits 1.
: >"$FAKE_DIR/swap-fail-unknown"; : >"$FAKE_DIR/swap-inspect-fail"; : >"$FAKE_DIR/log"; rm -f "$FAKE_DIR/swap-prev-name"
run restore.sh "$T/dump"; expect_nonzero
! grep -q '^psql-drop-scratch$' < <(sed -n '/^psql-atomic-swap$/,$p' "$FAKE_DIR/log") \
  || fail "dropped scratch DB when swap outcome is unknown"
lacks '^up server$'
last_line="$(tail -n 1 "$T/out")"
for dbn in achilles achilles_prev_ achilles_restore; do
  grep -qF "$dbn" <<<"$last_line" || fail "unknown swap last line missing '$dbn': $last_line"
done
rm -f "$FAKE_DIR/swap-fail-unknown" "$FAKE_DIR/swap-inspect-fail"

# Double SIGTERM to whole process group (during pg_restore, then during up server recovery).
: >"$FAKE_DIR/signal-during-restore"; : >"$FAKE_DIR/signal-during-recovery"; : >"$FAKE_DIR/log"
setsid bash -c "echo \$\$ >'$FAKE_DIR/restore-pgid'; PATH='$T/fakebin:$PATH' exec bash '$BIN/restore.sh' '$T/dump'" >"$T/out" 2>&1; echo $? >"$T/rc"
rm -f "$FAKE_DIR/restore-pgid"
expect_nonzero
has_re '^recovery-isolated-pgroup$'
has_re '^up server$'
has_re '^rec-start .* recorder-capture$'
grep -qF "restore interrupted" "$T/out" || fail "missing interrupted message on double TERM: $(cat "$T/out")"

# Signal during redirected `stop server >/dev/null 2>&1` still prints on original stderr (fd 3).
: >"$FAKE_DIR/signal-during-stop-server"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_nonzero
grep -qF "restore interrupted" "$T/out" || fail "signal during redirected stop server was silent: $(cat "$T/out")"

# Signal after swap (during old_prevs cleanup) says restored data is live and drops nothing.
: >"$FAKE_DIR/signal-during-old-prevs"; : >"$FAKE_DIR/log"
setsid bash -c "echo \$\$ >'$FAKE_DIR/restore-pgid'; PATH='$T/fakebin:$PATH' exec bash '$BIN/restore.sh' '$T/dump'" >"$T/out" 2>&1; echo $? >"$T/rc"
rm -f "$FAKE_DIR/restore-pgid"
expect_nonzero
! grep -q '^psql-drop-scratch$' < <(sed -n '/^psql-atomic-swap$/,$p' "$FAKE_DIR/log") \
  || fail "dropped scratch DB on signal after swap"
grep -qF "restored data is live" "$T/out" || fail "post-swap signal missing 'restored data is live': $(cat "$T/out")"
teardown

# --- Point 6, 9, 12: install.sh xtrace, recorder.sh status & lock, reconcile/install config ---

setup "install.sh never prints a filled key under bash -x and validates backend/key before writing"
PATH="$T/fakebin:$PATH" bash -x "$BIN/install.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0
grep -qF -- "$SAMPLE_KEY" "$T/out" && fail "install.sh leaked filled ACHILLES_RECORDING_LOG_KEY under bash -x"
# Bad backend / bad key refused in both install.sh and deploy.sh --reconcile (Point 12).
printf 'ACHILLES_RECORDING_BACKEND=bogus\n' >>"$T/etc/staging.env"
rm -f "$T/etc/livekit.yaml"
run install.sh; expect_nonzero; [ ! -e "$T/etc/livekit.yaml" ] || fail "install.sh wrote file on bogus backend"
run deploy.sh --reconcile; expect_nonzero
grep -qF "ACHILLES_RECORDING_BACKEND" "$T/out" || fail "reconcile missing backend error"
teardown

setup "recorder.sh status fails on ps error, distinguishes configured_image, and honours stg_lock"
# Failing ps -> services=unknown and exit 1 (Point 9).
: >"$FAKE_DIR/rec-ps-fail"
run recorder.sh status; expect_nonzero
grep -qF "services=unknown" "$T/out" || fail "status missing services=unknown: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-ps-fail"

# No containers -> configured_image=, never image= (Point 9).
run recorder.sh status; expect_rc 0
grep -qF "configured_image=$REC_IMG_ID" "$T/out" || fail "status missing configured_image=: $(cat "$T/out")"
grep -qE '^image=' "$T/out" && fail "status printed image= with no containers: $(cat "$T/out")"

# Missing image with no containers -> configured_image=none and exit 0 (recorder.sh:261).
: >"$FAKE_DIR/rec-image-missing"
run recorder.sh status; expect_rc 0
grep -qF "configured_image=none" "$T/out" || fail "status missing configured_image=none: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-image-missing"

# Existing container with failing docker inspect '{{.Image}}' -> image=unknown and exit 1 (recorder.sh:250).
: >"$FAKE_DIR/rec-exists"; : >"$FAKE_DIR/rec-image-inspect-fail"
run recorder.sh status; expect_nonzero
grep -qF "image=unknown" "$T/out" || fail "status missing image=unknown: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-exists" "$FAKE_DIR/rec-image-inspect-fail"

# stg_lock blocks recorder.sh up, down and status (Point 12).
for sub in up down status; do
  flock "$T/lock" bash -c "PATH='$T/fakebin:$PATH' ACHILLES_STAGING_LOCK_WAIT_SECONDS=1 bash '$BIN/recorder.sh' $sub" >"$T/out" 2>&1
  grep -qF "timed out waiting for" "$T/out" || fail "recorder.sh $sub did not wait on stg_lock: $(cat "$T/out")"
done

# status exits 1 when unfinished count is unknown (Round 4 point 6).
: >"$FAKE_DIR/rust-psql-fail"
run recorder.sh status; expect_nonzero
grep -qF "unfinished_rust_recordings=unknown" "$T/out" || fail "status missing unknown count: $(cat "$T/out")"
rm -f "$FAKE_DIR/rust-psql-fail"

# status exits 1 and prints image=unknown when has_rc=2 (Round 4 point 7).
: >"$FAKE_DIR/rec-docker-ps-fail"
run recorder.sh status; expect_nonzero
grep -qF "image=unknown" "$T/out" || fail "status missing image=unknown on has_rc=2: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-docker-ps-fail"
teardown

setup "recorder.sh up handles signals, earlier-service changed, unknown post-fail ps, logs failure and settle change"
# service_cid failing before up aborts without touching volume (recorder.sh:189).
: >"$FAKE_DIR/rec-svc-ps-fail-before-up"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; lacks '^volume-rm$'; lacks '^rec-up$'
rm -f "$FAKE_DIR/rec-svc-ps-fail-before-up"

# recorder.sh up interrupted during up -> prints status/down guidance, no cleanup (Round 4 point 4).
: >"$FAKE_DIR/signal-during-rec-up"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; lacks '^rec-down$'
{ grep -qF "recorder.sh status" "$T/out" && grep -qF "recorder.sh down" "$T/out"; } \
  || fail "interrupted up missing guidance: $(cat "$T/out")"

# recorder.sh up interrupted during settle wait -> prints status/down guidance, no cleanup (Round 4 point 4).
echo "cap-new" >"$FAKE_DIR/up-creates-new"; echo "cmp-1" >"$FAKE_DIR/cmp-cid"; : >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" ACHILLES_RECORDER_SETTLE_SECONDS=5 bash "$BIN/recorder.sh" up >"$T/out" 2>&1 &
rpid=$!
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  grep -qx 'rec-up' "$FAKE_DIR/log" && break; sleep 0.1
done
sleep 0.3; kill -TERM "$rpid" 2>/dev/null || true
wait "$rpid"; echo $? >"$T/rc"
expect_nonzero; lacks '^rec-down$'
{ grep -qF "recorder.sh status" "$T/out" && grep -qF "recorder.sh down" "$T/out"; } \
  || fail "interrupted settle missing guidance: $(cat "$T/out")"
rm -f "$FAKE_DIR/up-creates-new" "$FAKE_DIR/cap-cid" "$FAKE_DIR/cmp-cid"

# capture replaced (changed=1) then compose service_cid fails -> cleans up (recorder.sh:134, Round 4 point 5).
: >"$FAKE_DIR/rec-exists"; echo "cap-old" >"$FAKE_DIR/cap-cid"; echo "cap-new" >"$FAKE_DIR/up-creates-new"
: >"$FAKE_DIR/rec-cmp-ps-fail-after-up"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
rm -f "$FAKE_DIR/rec-cmp-ps-fail-after-up"

# up fails after capture replaced, then service_cid fails -> does not say left running (recorder.sh:206, Round 4 point 5).
echo "cap-old" >"$FAKE_DIR/cap-cid"; printf 'up-boom\n' >"$FAKE_DIR/up-fail-msg"
: >"$FAKE_DIR/rec-svc-ps-fail-after-up"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero
grep -qF "did not stop the existing recorder" "$T/out" && fail "falsely claimed existing recorder was not stopped: $(cat "$T/out")"
{ grep -qF "recorder.sh status" "$T/out" && grep -qF "recorder.sh down" "$T/out"; } \
  || fail "unknown post-fail ps missing guidance: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-svc-ps-fail-after-up" "$FAKE_DIR/up-fail-msg" "$FAKE_DIR/rec-exists" "$FAKE_DIR/up-creates-new" "$FAKE_DIR/cap-cid"

# fail_started tolerates failing logs (|| true) and still cleans up with primary message (Round 4 point 7).
echo "cap-new" >"$FAKE_DIR/up-creates-new"; echo "cmp-1" >"$FAKE_DIR/cmp-cid"
: >"$FAKE_DIR/cap-inspect-fail"; : >"$FAKE_DIR/rec-logs-fail"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-logs$'; has_re '^rec-down$'
grep -qF "could not inspect recorder-capture container" "$T/out" || fail "logs failure hid primary error: $(cat "$T/out")"
rm -f "$FAKE_DIR/cap-inspect-fail" "$FAKE_DIR/rec-logs-fail"

# Container changed during settle wait -> cleans up with message (recorder.sh:162, Round 4 point 7).
rm -f "$FAKE_DIR/cap-cid" "$FAKE_DIR/cap-ps-after-up"
: >"$FAKE_DIR/cap-change-during-settle"; : >"$FAKE_DIR/log"
run recorder.sh up; expect_nonzero; has_re '^rec-down$'
grep -qF "container changed during settle" "$T/out" || fail "missing settle change message: $(cat "$T/out")"
rm -f "$FAKE_DIR/cap-change-during-settle" "$FAKE_DIR/up-creates-new" "$FAKE_DIR/cap-cid" "$FAKE_DIR/cmp-cid"
teardown

echo "recorder_failures_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
