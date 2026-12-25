#!/usr/bin/env bash
# Tests for the standalone staging recorder compose project (recorder.compose.yaml, recorder.sh),
# app-side recording config checks, live-session counting, restore/recreate-network hooks,
# livekit.yaml advertise_internal_ip, and object-backup.sh --verify state filtering.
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

A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
C=cccccccccccccccccccccccccccccccccccccccc
SAMPLE_KEY="AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8="
REC_PROJECT="achilles-staging-recorder"
REC_IMG_ID="sha256:1111111111111111111111111111111111111111111111111111111111111111"

failures=0; passed=0; case_name=""; case_ok=1
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_OBJECT_LOCK="$T/object.lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2 ACHILLES_PROBE_TIMEOUT_SECONDS=4
  export ACHILLES_SYSTEMD_DIR="$T/systemd"
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/.git" \
    "$T/home/repo/deploy/staging/edge" "$T/home/state" "$T/backups" "$T/spool"
  : >"$FAKE_DIR/log"; : >"$FAKE_DIR/ancestors"
  for n in docker git curl id iptables grep date sed awk cat mv install chown systemctl ufw ip jq python3; do
    ln -s "$FAKE" "$T/fakebin/$n"
  done
  export FAKE_REAL_GREP="$REAL_GREP" FAKE_REAL_DATE="$REAL_DATE" FAKE_REAL_SED="$REAL_SED" \
    FAKE_REAL_AWK="$REAL_AWK" FAKE_REAL_CAT="$REAL_CAT" FAKE_REAL_MV="$REAL_MV" \
    FAKE_REAL_INSTALL="$REAL_INSTALL" FAKE_REAL_JQ="$REAL_JQ" FAKE_REAL_PYTHON3="$REAL_PYTHON3" \
    FAKE_REAL_CURL="$REAL_CURL"
  cat >"$T/etc/staging.env" <<'EOF'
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
EOF
  printf 'services:\n  caddy:\n  livekit:\n  seaweedfs:\n' >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'services:\n  recorder-capture:\n  recorder-compose:\n' >"$T/home/repo/deploy/staging/recorder.compose.yaml"
  printf '{\n\tadmin 127.0.0.1:2019\n}\n' >"$T/home/repo/deploy/staging/edge/Caddyfile"
}

teardown() {
  if [ -n "${STUB_PID:-}" ]; then kill "$STUB_PID" 2>/dev/null || true; wait "$STUB_PID" 2>/dev/null || true; unset STUB_PID; fi
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}

run() { PATH="$T/fakebin:$PATH" bash "$BIN/$1" "${@:2}" >"$T/out" 2>&1; echo $? >"$T/rc"; }
rc() { cat "$T/rc"; }
state() { [ -f "$T/home/state/$1" ] && cat "$T/home/state/$1" || echo "<absent>"; }
deployed() {
  echo "$1" >"$T/home/state/current-sha"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$1" >"$T/home/state/release.env"
  [ -n "${2:-}" ] && echo "$2" >"$T/home/state/previous-sha"
  return 0
}
revision() { echo "$1" >"$FAKE_DIR/revision"; }
ancestor() { echo "$1 $2" >>"$FAKE_DIR/ancestors"; }
expect_rc() { [ "$(rc)" = "$1" ] || fail "exit $(rc), want $1; output: $(tail -10 "$T/out")"; }
expect_rc_nonzero() { [ "$(rc)" != 0 ] || fail "exit 0, want non-zero; output: $(tail -5 "$T/out")"; }
has() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "no step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lacks() { ! grep -qE -- "$1" "$FAKE_DIR/log" || fail "unexpected step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lk_yaml() { jq -r "$1" "$T/etc/livekit.yaml"; }

# Wrapper over fakebin/docker modeling the standalone recorder project, app network, postgres
# queries (consents table + rust counts), image inspect, and pg_restore.
install_docker_wrapper() {
  mkdir -p "$T/real"
  mv "$T/fakebin/docker" "$T/real/docker"
  cat >"$T/fakebin/docker" <<WRAPPER
#!/usr/bin/env bash
args=" \$* "
if [ "\${1:-}" = "compose" ] && [[ "\$args" == *"-p $REC_PROJECT"* ]]; then
  if [[ "\$args" == *" up "* ]]; then
    printf 'rec-up %s\n' "\$*" >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rec-up-fail" ] && exit 1
    exit 0
  fi
  if [[ "\$args" == *" logs "* ]]; then
    printf 'rec-logs %s\n' "\$*" >>"$FAKE_DIR/log"
    cat "$FAKE_DIR/rec-logs" 2>/dev/null || true
    exit 0
  fi
  if [[ "\$args" == *" down "* ]]; then
    printf 'rec-down %s\n' "\$*" >>"$FAKE_DIR/log"
    exit 0
  fi
  if [[ "\$args" == *" stop "* ]]; then
    printf 'rec-stop %s\n' "\$*" >>"$FAKE_DIR/log"
    exit 0
  fi
  if [[ "\$args" == *" start "* ]]; then
    printf 'rec-start %s\n' "\$*" >>"$FAKE_DIR/log"
    exit 0
  fi
  if [[ "\$args" == *" ps --services --status running"* ]]; then
    [ -f "$FAKE_DIR/rec-ps-fail" ] && exit 1
    cat "$FAKE_DIR/rec-running-svcs" 2>/dev/null || true
    exit 0
  fi
  if [[ "\$args" == *" ps --all "* ]]; then
    cat "$FAKE_DIR/rec-ps-all" 2>/dev/null || true
    exit 0
  fi
fi
if [ "\${1:-}" = "network" ] && [ "\${2:-}" = "inspect" ]; then
  [ -f "$FAKE_DIR/net-missing" ] && exit 1
  if [ -f "$FAKE_DIR/live-network.json" ]; then cat "$FAKE_DIR/live-network.json"; fi
  exit 0
fi
if [ "\${1:-}" = "volume" ] && [ "\${2:-}" = "rm" ]; then
  printf 'volume-rm %s\n' "\${*: -1}" >>"$FAKE_DIR/log"
  [ -f "$FAKE_DIR/volume-rm-fail" ] && exit 1
  exit 0
fi
if [ "\${1:-}" = "image" ] && [ "\${2:-}" = "inspect" ]; then
  if [ -f "$FAKE_DIR/rec-image-missing" ] && [[ "\$args" == *" achilles-recorder:"* ]]; then exit 1; fi
  if [[ "\$args" == *" achilles-recorder:"* ]]; then echo "$REC_IMG_ID"; exit 0; fi
fi
if [ "\${1:-}" = "ps" ]; then
  if [[ "\$args" == *"com.docker.compose.project=$REC_PROJECT"* ]]; then
    if [[ "\$args" == *"com.docker.compose.service=recorder-compose"* ]]; then
      echo "cid-rec-cmp"; exit 0
    fi
    if [[ "\$args" == *"com.docker.compose.service=recorder-capture"* ]]; then
      if { [ -f "$FAKE_DIR/rec-restarted" ] || [ -f "$FAKE_DIR/rec-up-fail" ]; } && grep -q '^rec-up ' "$FAKE_DIR/log"; then
        echo "cid-rec-cap-new"
      else
        echo "cid-rec-cap"
      fi
      exit 0
    fi
    if [[ "\$args" == *" -q "* ]]; then
      [ -f "$FAKE_DIR/rec-running" ] && echo "cid-rec-cap"
    else
      [ -f "$FAKE_DIR/rec-exists" ] || [ -f "$FAKE_DIR/rec-running" ] && echo "cid-rec-cap"
    fi
    exit 0
  fi
  if [[ "\$args" == *"com.docker.compose.service=postgres"* ]]; then
    [ -f "$FAKE_DIR/pg-missing" ] && exit 0
    echo "cid-postgres"; exit 0
  fi
fi
if [ "\${1:-}" = "inspect" ] && [[ "\$args" == *" cid-rec-cap"* || "\$args" == *" cid-rec-cmp "* ]]; then
  if [[ "\$args" == *"RestartCount"* ]]; then
    if [ -f "$FAKE_DIR/rec-restarted" ] && [[ "\$args" == *" cid-rec-cap-new "* ]]; then
      echo "true 1"; exit 0
    fi
    echo "true 0"; exit 0
  fi
  [ -f "$FAKE_DIR/rec-inspect-fail" ] && exit 1
  if [[ "\$args" == *"com.docker.compose.project"* ]]; then echo "$REC_PROJECT"; exit 0; fi
  if [[ "\$args" == *"{{.Image}}"* ]]; then echo "$REC_IMG_ID"; exit 0; fi
fi
if [ "\${1:-}" = "ps" ] && [ -f "$FAKE_DIR/lk-missing" ] && [[ "\$args" == *"com.docker.compose.service=livekit"* ]]; then
  exit 0
fi
if [[ "\$args" == *" psql "* ]]; then
  if [[ "\$args" == *"meeting_recording_consents"* ]]; then
    printf 'psql-consents\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/consents-missing" ] && { echo 0; exit 0; }
    echo 1; exit 0
  fi
  if [[ "\$args" == *"meeting_recordings"* ]]; then
    printf 'psql-rust-count\n' >>"$FAKE_DIR/log"
    [ -f "$FAKE_DIR/rust-psql-fail" ] && exit 1
    # Pin both the backend predicate and the exact status sets so narrower queries fail.
    if [[ "\$args" != *"recorder_backend = 'rust'"* ]]; then
      printf 'BAD-QUERY missing recorder_backend\n' >>"$FAKE_DIR/log"
      exit 1
    fi
    if [[ "\$args" == *"status IN ('starting', 'recording', 'stopping')"* ]]; then
      printf 'psql-rust-active\n' >>"$FAKE_DIR/log"
      cat "$FAKE_DIR/rust-active-count" 2>/dev/null || echo 0
    elif [[ "\$args" == *"status NOT IN ('ready', 'failed')"* ]]; then
      printf 'psql-rust-unfinished\n' >>"$FAKE_DIR/log"
      cat "$FAKE_DIR/rust-unfinished-count" 2>/dev/null || echo 0
    else
      printf 'BAD-QUERY unexpected status predicate\n' >>"$FAKE_DIR/log"
      exit 1
    fi
    exit 0
  fi
fi
if [[ "\$args" == *" pg_restore "* ]] && [ -f "$FAKE_DIR/dump-sql" ]; then
  cat "$FAKE_DIR/dump-sql"
  exit 0
fi
exec "$T/real/docker" "\$@"
WRAPPER
  chmod +x "$T/fakebin/docker"
}

recorder_env() {
  cat >>"$T/etc/staging.env" <<EOF
ACHILLES_RECORDER_IMAGE=achilles-recorder:local
ACHILLES_RECORDING_LOG_KEY=$SAMPLE_KEY
EOF
}

# --- 1. Compose separation and contract -------------------------------------------------------

setup "app compose.yaml has no recorder services or volume and exposes two empty server env vars"
env ACHILLES_IMAGE_TAG=sha-check ACHILLES_STAGING_HOST=192.0.2.10 ACHILLES_WEB_ORIGIN=https://192.0.2.10 \
  ACHILLES_S3_PUBLIC_ENDPOINT=https://192.0.2.10:8444 ACHILLES_S3_ACCESS_KEY_ID=check \
  ACHILLES_S3_SECRET_ACCESS_KEY=check POSTGRES_PASSWORD=check \
  docker compose -f "$STG_DIR/compose.yaml" --profile egress --profile seaweedfs config --format json >"$T/app.json" \
  || fail "app compose config failed"
jq -e '
  (.services | has("recorder-capture") | not) and
  (.services | has("recorder-compose") | not) and
  (.volumes | has("recorder-compose-scratch") | not) and
  .services.server.environment.ACHILLES_RECORDING_BACKEND == "" and
  .services.server.environment.ACHILLES_RECORDING_LOG_KEY == ""
' "$T/app.json" >/dev/null || fail "app compose.yaml did not separate recorder cleanly"
teardown

setup "recorder.compose.yaml defines hardened services on external app network and scopes master key"
cat >"$T/rec.env" <<EOF
ACHILLES_S3_ACCESS_KEY_ID=check
ACHILLES_S3_SECRET_ACCESS_KEY=check
POSTGRES_PASSWORD=check
ACHILLES_RECORDER_IMAGE=achilles-recorder:local
ACHILLES_RECORDING_LOG_KEY=$SAMPLE_KEY
EOF
docker compose -p "$REC_PROJECT" -f "$STG_DIR/recorder.compose.yaml" --env-file "$T/rec.env" \
  config --format json >"$T/rec.json" || fail "recorder.compose.yaml config failed"
jq -e --arg key "$SAMPLE_KEY" '
  (.services["recorder-capture"] as $cap | .services["recorder-compose"] as $cmp |
   (.services | keys | sort) == ["recorder-capture", "recorder-compose"] and
   .networks.achilles.external == true and
   .networks.achilles.name == "achilles-staging_achilles" and

   $cap.image == "achilles-recorder:local" and $cap.pull_policy == "never" and
   $cap.command == ["capture"] and $cap.user == "10005:10005" and
   $cap.cpus == 1 and $cap.mem_limit == "402653184" and $cap.memswap_limit == "402653184" and
   $cap.read_only == true and $cap.cap_drop == ["ALL"] and
   ($cap.security_opt | index("no-new-privileges:true") != null) and
   $cap.ulimits.core == 1 and $cap.pids_limit == 128 and
   ($cap | has("healthcheck") | not) and (($cap.ports // []) | length == 0) and
   $cap.restart == "unless-stopped" and $cap.stop_grace_period == "30s" and
   $cap.environment.ACHILLES_RECORDING_LOG_KEY == $key and
   $cap.environment.ACHILLES_DB_MAX_CONNECTIONS == "4" and
   ($cap.environment | has("ACHILLES_RECORDING_BACKEND") | not) and

   $cmp.image == "achilles-recorder:local" and $cmp.pull_policy == "never" and
   $cmp.command == ["compose"] and $cmp.user == "10005:10005" and
   $cmp.cpus == 3 and $cmp.cpu_shares == 256 and
   $cmp.mem_limit == "1610612736" and $cmp.memswap_limit == "1610612736" and
   $cmp.read_only == true and $cmp.cap_drop == ["ALL"] and
   ($cmp.security_opt | index("no-new-privileges:true") != null) and
   $cmp.ulimits.core == 1 and $cmp.pids_limit == 128 and
   ($cmp | has("healthcheck") | not) and (($cmp.ports // []) | length == 0) and
   $cmp.restart == "unless-stopped" and $cmp.stop_grace_period == "30s" and
   ($cmp.volumes | map(.source == "recorder-compose-scratch" and .target == "/tmp") | any) and
   $cmp.environment.ACHILLES_RECORDING_LOG_KEY == $key and
   $cmp.environment.ACHILLES_DB_MAX_CONNECTIONS == "4" and
   ($cmp.environment | has("ACHILLES_RECORDING_BACKEND") | not) and

   ([.services | to_entries[] | select((.value.environment // {}) | keys | any(startswith("RFF_") or startswith("RS_H264_") or startswith("RUSTY_")))] | length == 0)
  )
' "$T/rec.json" >/dev/null || fail "recorder.compose.yaml contract check failed"
teardown

# --- 2. recorder.sh up|down|status ------------------------------------------------------------

setup "recorder.sh up validates key, image, memory, cpus, uid, network, postgres and consents table"
deployed "$B"; recorder_env; install_docker_wrapper
check_up_refused() {
  local want="$1"
  : >"$FAKE_DIR/log"
  run recorder.sh up
  expect_rc_nonzero
  grep -qF "$want" "$T/out" || fail "missing '$want' in: $(cat "$T/out")"
  lacks '^rec-up '
}
# Missing image
: >"$FAKE_DIR/rec-image-missing"; check_up_refused "docker load"; rm -f "$FAKE_DIR/rec-image-missing"
# Bad memory
printf 'ACHILLES_RECORDER_CAPTURE_MEM_LIMIT=384mb\n' >>"$T/etc/staging.env"
check_up_refused "ACHILLES_RECORDER_CAPTURE_MEM_LIMIT"
sed -i '/^ACHILLES_RECORDER_CAPTURE_MEM_LIMIT=/d' "$T/etc/staging.env"
# Bad CPUs (above host cores)
printf 'ACHILLES_RECORDER_COMPOSE_CPUS=9999\n' >>"$T/etc/staging.env"
check_up_refused "ACHILLES_RECORDER_COMPOSE_CPUS"
sed -i '/^ACHILLES_RECORDER_COMPOSE_CPUS=/d' "$T/etc/staging.env"
# UID 0
printf 'ACHILLES_RECORDER_UID=0\n' >>"$T/etc/staging.env"
check_up_refused "ACHILLES_RECORDER_UID"
sed -i '/^ACHILLES_RECORDER_UID=/d' "$T/etc/staging.env"
# Missing app network
: >"$FAKE_DIR/net-missing"; check_up_refused "network"; rm -f "$FAKE_DIR/net-missing"
# Missing postgres
: >"$FAKE_DIR/pg-missing"; check_up_refused "postgres"; rm -f "$FAKE_DIR/pg-missing"
# Missing consents table
: >"$FAKE_DIR/consents-missing"; check_up_refused "is missing; run the server migrations"; rm -f "$FAKE_DIR/consents-missing"
# Missing key
sed -i '/^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
check_up_refused "ACHILLES_RECORDING_LOG_KEY"
teardown

setup "recorder.sh up/down gate on unfinished recordings, manage scratch volume, rollback failed up, and print status safely"
deployed "$B"; recorder_env; install_docker_wrapper

# Unfinished recordings block up and down unless --force.
echo 2 >"$FAKE_DIR/rust-unfinished-count"
run recorder.sh up; expect_rc_nonzero; lacks '^rec-up '
run recorder.sh down; expect_rc_nonzero; lacks '^rec-down '
ACHILLES_RECORDER_SETTLE_SECONDS=0 run recorder.sh up --force; expect_rc 0
grep -qF "2" "$T/out" || fail "--force did not print count: $(cat "$T/out")"
grep -qF "$REC_IMG_ID" "$T/out" || fail "up did not print image ID: $(cat "$T/out")"
vi="$(grep -n '^volume-rm ' "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
ui="$(grep -n '^rec-up ' "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
{ [ -n "$vi" ] && [ -n "$ui" ] && [ "$vi" -lt "$ui" ]; } || fail "up should wipe volume before rec-up: $(tr '\n' '|' <"$FAKE_DIR/log")"
has_re_wait=0; grep -qE '^rec-up .*--wait --wait-timeout 60' "$FAKE_DIR/log" && has_re_wait=1
[ "$has_re_wait" -eq 1 ] || fail "up missing --wait --wait-timeout 60: $(cat "$FAKE_DIR/log")"

# Unknown count also blocks unless --force.
: >"$FAKE_DIR/rust-psql-fail"; : >"$FAKE_DIR/log"
run recorder.sh down; expect_rc_nonzero; lacks '^rec-down '
rm -f "$FAKE_DIR/rust-psql-fail"; echo 0 >"$FAKE_DIR/rust-unfinished-count"

# Failed up stops recorder again (without -f/--env-file) and warns if volume removal fails.
# Mark rec-exists so up proceeds past the stale-volume gate (Point 11) and reaches cleanup_failed_up.
: >"$FAKE_DIR/rec-exists"; : >"$FAKE_DIR/rec-up-fail"; : >"$FAKE_DIR/volume-rm-fail"; : >"$FAKE_DIR/log"
ACHILLES_RECORDER_SETTLE_SECONDS=0 run recorder.sh up; expect_rc_nonzero
grep -qE '^rec-down ' "$FAKE_DIR/log" || fail "failed up did not stop recorder: $(cat "$FAKE_DIR/log")"
grep -qE '^rec-down .* -f ' "$FAKE_DIR/log" && fail "failed up down passed -f: $(cat "$FAKE_DIR/log")"
grep -qF "warning: failed to remove scratch volume" "$T/out" || fail "failed up missing volume warning: $(cat "$T/out")"
rm -f "$FAKE_DIR/rec-exists" "$FAKE_DIR/rec-up-fail" "$FAKE_DIR/volume-rm-fail"

# Container that restarts during settle triggers failure path and prints tail logs.
: >"$FAKE_DIR/rec-restarted"
printf 'line-one-no-secret\nline-two-crash\n' >"$FAKE_DIR/rec-logs"
: >"$FAKE_DIR/log"
ACHILLES_RECORDER_SETTLE_SECONDS=0 run recorder.sh up; expect_rc_nonzero
grep -qF "line-two-crash" "$T/out" || fail "restart failure missing tail log: $(cat "$T/out")"
grep -qE '^rec-down ' "$FAKE_DIR/log" || fail "restart failure did not stop recorder: $(cat "$FAKE_DIR/log")"
rm -f "$FAKE_DIR/rec-restarted" "$FAKE_DIR/rec-logs"

# down uses project name only (works without recorder.compose.yaml or image/key env) and removes volume.
rm -f "$T/home/repo/deploy/staging/recorder.compose.yaml"
sed -i '/^ACHILLES_RECORDER_IMAGE=/d; /^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
: >"$FAKE_DIR/log"
run recorder.sh down; expect_rc 0
grep -qE '^rec-down .*(-f |--env-file)' "$FAKE_DIR/log" && fail "down passed -f or --env-file: $(cat "$FAKE_DIR/log")"
di="$(grep -n '^rec-down ' "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
vi="$(grep -n '^volume-rm ' "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
{ [ -n "$di" ] && [ -n "$vi" ] && [ "$di" -lt "$vi" ]; } || fail "down should remove containers before volume"

# down fails loudly when scratch volume cannot be removed.
: >"$FAKE_DIR/volume-rm-fail"
run recorder.sh down; expect_rc_nonzero
grep -qF "failed to remove scratch volume" "$T/out" || fail "down missing volume failure message: $(cat "$T/out")"
rm -f "$FAKE_DIR/volume-rm-fail"

# status prints services, image ID, and count, never secrets (project-only ps).
recorder_env
printf 'recorder-capture running\nrecorder-compose running\n' >"$FAKE_DIR/rec-ps-all"
: >"$FAKE_DIR/rec-running"
: >"$FAKE_DIR/log"
run recorder.sh status; expect_rc 0
grep -qF "recorder-capture running" "$T/out" || fail "status missing service: $(cat "$T/out")"
grep -qF "$REC_IMG_ID" "$T/out" || fail "status missing image ID: $(cat "$T/out")"
grep -qF "unfinished_rust_recordings=0" "$T/out" || fail "status missing count: $(cat "$T/out")"
grep -qF -- "$SAMPLE_KEY" "$T/out" && fail "status leaked ACHILLES_RECORDING_LOG_KEY"
grep -qF -- "pg0000000000" "$T/out" && fail "status leaked POSTGRES_PASSWORD"
teardown

# --- 3. App-side checks and isolation ---------------------------------------------------------

setup "app refuses bad backend or bad key before changes and never prints the key"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
# Unknown backend refused before pull/dump/migrate.
printf 'ACHILLES_RECORDING_BACKEND=bogus\n' >>"$T/etc/staging.env"
: >"$FAKE_DIR/log"
run deploy.sh; expect_rc_nonzero
grep -qF "ACHILLES_RECORDING_BACKEND" "$T/out" || fail "missing backend error: $(cat "$T/out")"
lacks '^pull '; lacks '^dump '; lacks '^migrate '
# Malformed key refused even when backend is not rust, never printed even under bash -x.
sed -i '/^ACHILLES_RECORDING_BACKEND=/d' "$T/etc/staging.env"
for bad_key in \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr9=" \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8" \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwd-r8=" \
  " $SAMPLE_KEY"; do
  sed -i '/^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
  printf 'ACHILLES_RECORDING_LOG_KEY=%s\n' "$bad_key" >>"$T/etc/staging.env"
  trimmed="${bad_key# }"
  PATH="$T/fakebin:$PATH" bash -x "$BIN/deploy.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
  expect_rc_nonzero
  grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "deploy.sh did not name variable"
  grep -qF -- "$trimmed" "$T/out" && fail "deploy.sh leaked bad key under bash -x"
  lacks '^pull '; lacks '^dump '; lacks '^migrate '
done
# rust without key refused by deploy, rollback and restore before changes.
sed -i '/^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
printf 'ACHILLES_RECORDING_BACKEND=rust\n' >>"$T/etc/staging.env"
: >"$FAKE_DIR/log"; run rollback.sh "$A"; expect_rc_nonzero; lacks '^fetch'; lacks '^checkout '
printf 'FAKEDUMP\n' >"$T/dump"; echo running >"$FAKE_DIR/server-running"
: >"$FAKE_DIR/log"; run restore.sh "$T/dump"; expect_rc_nonzero; lacks '^stop server'; lacks '^up-postgres '
teardown

setup "routine app deploy, reconcile and rollback ignore missing recorder image and never touch recorder"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
printf 'ACHILLES_RECORDER_IMAGE=achilles-recorder:local\n' >>"$T/etc/staging.env"
: >"$FAKE_DIR/rec-image-missing"
install_docker_wrapper
run deploy.sh; expect_rc 0; lacks '^rec-'
run rollback.sh "$A"; expect_rc 0; lacks '^rec-'
teardown

# --- 4. Live sessions count active rust recordings even when LiveKit is unhealthy -------------

setup "stg_live_media_sessions counts active rust recordings when LiveKit is missing, stopped or unhealthy, and fails closed on inspect errors"
deployed "$B" "$A"; install_docker_wrapper
echo 1 >"$FAKE_DIR/rust-active-count"
printf 'ACHILLES_RECORDING_BACKEND=rust\n' >>"$T/etc/staging.env"
# Missing LiveKit container:
: >"$FAKE_DIR/lk-missing"; : >"$FAKE_DIR/log"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "1" ] || fail "expected 1 with backend=rust and missing LiveKit, got '$got'"
has 'psql-rust-active'
rm -f "$FAKE_DIR/lk-missing"
# Stopped LiveKit container:
: >"$FAKE_DIR/livekit-running"; echo "false none" >"$FAKE_DIR/livekit-state"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "1" ] || fail "expected 1 with backend=rust and stopped LiveKit, got '$got'"
# Unhealthy LiveKit container:
echo "true unhealthy" >"$FAKE_DIR/livekit-state"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "1" ] || fail "expected 1 with backend=rust and unhealthy LiveKit, got '$got'"
# Database outage gives unknown even when LiveKit is unhealthy:
: >"$FAKE_DIR/rust-psql-fail"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "unknown" ] || fail "expected unknown on postgres failure, got '$got'"
rm -f "$FAKE_DIR/rust-psql-fail"
# When backend is unset/egress and recorder project is running:
sed -i '/^ACHILLES_RECORDING_BACKEND=/d' "$T/etc/staging.env"
: >"$FAKE_DIR/rec-running"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "1" ] || fail "expected 1 with recorder running and unhealthy LiveKit, got '$got'"
# Failed docker inspect on recorder container gives unknown, never 0:
: >"$FAKE_DIR/rec-inspect-fail"
got="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; stg_live_media_sessions")"
[ "$got" = "unknown" ] || fail "expected unknown when recorder docker inspect fails, got '$got'"
rm -f "$FAKE_DIR/rec-inspect-fail"
teardown

setup "install.sh fills empty ACHILLES_RECORDING_LOG_KEY= without printing it and refuses UID 0"
install_docker_wrapper
printf 'ACHILLES_RECORDING_LOG_KEY=\n' >>"$T/etc/staging.env"
PATH="$T/fakebin:$PATH" bash -x "$BIN/install.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0
gen_key="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && env_get ACHILLES_RECORDING_LOG_KEY")"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_check_recording_log_key required" || fail "generated key failed validation"
grep -qF -- "$gen_key" "$T/out" && fail "install.sh leaked generated key under bash -x"
# Re-running keeps the generated key unchanged.
run install.sh; expect_rc 0
gen_key2="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && env_get ACHILLES_RECORDING_LOG_KEY")"
[ "$gen_key" = "$gen_key2" ] || fail "install.sh replaced existing key"
# UID 0 is refused before rendering.
printf 'ACHILLES_RECORDER_UID=0\n' >>"$T/etc/staging.env"
rm -f "$T/etc/livekit.yaml"
run install.sh; expect_rc_nonzero
grep -qF "ACHILLES_RECORDER_UID" "$T/out" || fail "missing UID error: $(cat "$T/out")"
[ ! -e "$T/etc/livekit.yaml" ] || fail "rendered livekit.yaml despite UID 0"
sed -i '/^ACHILLES_RECORDER_UID=/d' "$T/etc/staging.env"
# Failed docker inspect on recorder containers stops install.sh before writing any file.
: >"$FAKE_DIR/rec-exists"; : >"$FAKE_DIR/rec-inspect-fail"
run install.sh; expect_rc_nonzero
grep -qF "could not inspect recorder containers" "$T/out" || fail "missing inspect failure error: $(cat "$T/out")"
[ ! -e "$T/etc/livekit.yaml" ] || fail "rendered livekit.yaml despite failed recorder inspect"
rm -f "$FAKE_DIR/rec-exists" "$FAKE_DIR/rec-inspect-fail"
teardown

# --- 5. install.sh livekit.yaml advertise_internal_ip -----------------------------------------

setup "install.sh sets advertise_internal_ip for backend=rust or recorder containers without redis"
install_docker_wrapper
run install.sh; expect_rc 0
[ "$(lk_yaml '.rtc | has("advertise_internal_ip")')" = "false" ] || fail "set with both off"
[ "$(lk_yaml '.redis // "absent"')" = "absent" ] || fail "redis set with both off"

: >"$FAKE_DIR/rec-exists"
run install.sh; expect_rc 0
[ "$(lk_yaml '.rtc.advertise_internal_ip')" = "true" ] || fail "missing when recorder containers exist"
[ "$(lk_yaml '.redis // "absent"')" = "absent" ] || fail "redis set when egress is off"
rm -f "$FAKE_DIR/rec-exists"

printf 'ACHILLES_RECORDING_BACKEND=rust\nACHILLES_RECORDING_LOG_KEY=%s\n' "$SAMPLE_KEY" >>"$T/etc/staging.env"
run install.sh; expect_rc 0
[ "$(lk_yaml '.rtc.advertise_internal_ip')" = "true" ] || fail "missing when backend=rust"
[ "$(lk_yaml '.redis // "absent"')" = "absent" ] || fail "redis set when egress is off"
teardown

setup "recorder.sh up warns when livekit.yaml does not advertise the internal address"
deployed "$B"
install_docker_wrapper
printf 'ACHILLES_RECORDING_LOG_KEY=%s\nACHILLES_RECORDER_IMAGE=achilles-recorder:local\n' "$SAMPLE_KEY" >>"$T/etc/staging.env"
warned() { grep -qF 'does not advertise the internal address' "$T/out"; }
for rendered in absent '{"rtc":{}}' '{"rtc":{"advertise_internal_ip":false}}' 'not json'; do
  rm -f "$T/etc/livekit.yaml"
  [ "$rendered" = absent ] || printf '%s\n' "$rendered" >"$T/etc/livekit.yaml"
  ACHILLES_RECORDER_SETTLE_SECONDS=0 run recorder.sh up; expect_rc 0
  warned || fail "no warning with livekit.yaml '$rendered': $(cat "$T/out")"
  grep -q '^recorder up image=' "$T/out" || fail "did not report the image with livekit.yaml '$rendered'"
done
echo ACHILLES_MEDIA_SERVER=achilles >>"$T/etc/staging.env"
ACHILLES_RECORDER_SETTLE_SECONDS=0 run recorder.sh up; expect_rc 0
! warned || fail "warned about livekit.yaml with our own media server: $(cat "$T/out")"
sed -i '/^ACHILLES_MEDIA_SERVER=/d' "$T/etc/staging.env"
: >"$FAKE_DIR/rec-exists"
run install.sh; expect_rc 0
ACHILLES_RECORDER_SETTLE_SECONDS=0 run recorder.sh up; expect_rc 0
! warned || fail "warned after install.sh rendered the internal address: $(cat "$T/out")"
teardown

# --- 6. restore.sh and recreate-network.sh ----------------------------------------------------

setup "restore.sh stops running recorder services and restarts only what ran before on success and failure"
deployed "$B"; printf 'FAKEDUMP\n' >"$T/dump"
echo running >"$FAKE_DIR/server-running"
: >"$FAKE_DIR/rec-running"
echo "recorder-capture" >"$FAKE_DIR/rec-running-svcs"
install_docker_wrapper
# Success path: stops and starts recorder-capture (not recorder-compose).
: >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_rc 0
grep -qE '^rec-stop .* recorder-capture$' "$FAKE_DIR/log" || fail "did not stop recorder-capture: $(cat "$FAKE_DIR/log")"
grep -qE '^rec-start .* recorder-capture$' "$FAKE_DIR/log" || fail "did not restart recorder-capture: $(cat "$FAKE_DIR/log")"
grep -qE 'recorder-compose' "$FAKE_DIR/log" && fail "touched recorder-compose which was not running"
# Failure path: still restarts recorder-capture.
echo restore >"$FAKE_DIR/fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_rc_nonzero
grep -qE '^rec-start .* recorder-capture$' "$FAKE_DIR/log" || fail "failure path did not restart recorder-capture"
rm -f "$FAKE_DIR/fail"
# Project-only stop/start: works without recorder.compose.yaml.
rm -f "$T/home/repo/deploy/staging/recorder.compose.yaml"
: >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_rc 0
grep -qE '^rec-(stop|start) .*(-f |--env-file)' "$FAKE_DIR/log" && fail "restore passed -f or --env-file: $(cat "$FAKE_DIR/log")"
# Failed recorder inspect or ps stops restore before stopping server.
: >"$FAKE_DIR/rec-inspect-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_rc_nonzero
lacks '^stop server'
rm -f "$FAKE_DIR/rec-inspect-fail"
: >"$FAKE_DIR/rec-ps-fail"; : >"$FAKE_DIR/log"
run restore.sh "$T/dump"; expect_rc_nonzero
lacks '^stop server'
rm -f "$FAKE_DIR/rec-ps-fail"
teardown

setup "recreate-network.sh refuses while recorder project has containers (under stg_lock) and names recorder.sh down"
deployed "$B"; : >"$FAKE_DIR/rec-exists"
cat >"$FAKE_DIR/live-network.json" <<'JSON'
[{"IPAM":{"Config":[{"Subnet":"10.203.71.0/24","IPRange":"10.203.71.0/24","Gateway":"10.203.71.1"}]},"Containers":{}}]
JSON
install_docker_wrapper
cat >"$FAKE_DIR/compose-config.json" <<'JSON'
{"networks":{"achilles":{"name":"achilles-staging_achilles","ipam":{"config":[{"subnet":"10.203.71.0/24","ip_range":"10.203.71.64/26","gateway":"10.203.71.1"}]}}},"services":{}}
JSON
# While the lock is held, recreate-network.sh must wait/time out on the lock rather than checking recorder first.
flock "$T/lock" bash -c "PATH='$T/fakebin:$PATH' ACHILLES_STAGING_LOCK_WAIT_SECONDS=1 bash '$BIN/recreate-network.sh'" >"$T/out" 2>&1
grep -qF "timed out waiting for" "$T/out" || fail "recreate-network.sh checked recorder before taking stg_lock: $(cat "$T/out")"
run recreate-network.sh; expect_rc_nonzero
grep -qF "recorder.sh down" "$T/out" || fail "missing recorder.sh down hint: $(cat "$T/out")"
lacks '^down '
teardown

# --- 7. object-backup.sh: state filtering and recording-logs/ exclusion -----------------------

start_s3_stub() {
  ln -sf "$REAL_CURL" "$T/fakebin/curl"
  cat >"$T/s3stub.py" <<'PYEOF'
import base64, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.sax.saxutils import escape

data = {}
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.rstrip("\n")
        if not line: continue
        side, key, b64 = line.split("\t")
        data[(side, key)] = base64.b64decode(b64)
port_file, put_log = sys.argv[2], sys.argv[3]

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body=b"", ctype="application/xml"):
        self.send_response(code); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body))); self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)
    def _parse(self):
        p = urllib.parse.urlsplit(self.path)
        parts = p.path.lstrip("/").split("/", 1)
        return parts[0], (urllib.parse.unquote(parts[1]) if len(parts) > 1 else ""), urllib.parse.parse_qs(p.query, keep_blank_values=True)
    def do_GET(self):
        side, key, q = self._parse()
        if "list-type" in q:
            prefix = q.get("prefix", [""])[0]
            items = [f"<Contents><Key>{escape(k)}</Key><Size>{len(v)}</Size></Contents>"
                     for (s, k), v in sorted(data.items()) if s == side and k.startswith(prefix)]
            self._send(200, f'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>{"".join(items)}</ListBucketResult>'.encode()); return
        val = data.get((side, key))
        self._send(200, val, "application/octet-stream") if val is not None else self._send(404)
    def do_HEAD(self):
        side, key, _ = self._parse(); val = data.get((side, key))
        self._send(200, b" " * len(val), "application/octet-stream") if val is not None else self._send(404)
    def do_PUT(self):
        side, key, _ = self._parse()
        data[(side, key)] = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        with open(put_log, "a", encoding="utf-8") as fh: fh.write(f"{side} {key}\n")
        self._send(200, b"")

srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(port_file, "w", encoding="utf-8") as fh: fh.write(str(srv.server_address[1]))
srv.serve_forever()
PYEOF
  touch "$T/objs.tsv"; : >"$T/puts.log"
  python3 "$T/s3stub.py" "$T/objs.tsv" "$T/stub.port" "$T/puts.log" &
  STUB_PID=$!
  for _ in $(seq 1 50); do [ -s "$T/stub.port" ] && break; sleep 0.1; done
  STUB_PORT="$(cat "$T/stub.port")"
  sed -i '/^ACHILLES_S3_BUCKET=/d; /^ACHILLES_S3_ENDPOINT=/d' "$T/etc/staging.env"
  cat >>"$T/etc/staging.env" <<EOF
ACHILLES_S3_ENDPOINT=http://127.0.0.1:$STUB_PORT
ACHILLES_S3_BUCKET=src
ACHILLES_BACKUP_S3_ENDPOINT=http://127.0.0.1:$STUB_PORT
ACHILLES_BACKUP_S3_BUCKET=dst
ACHILLES_BACKUP_S3_REGION=us-east-1
ACHILLES_BACKUP_S3_ACCESS_KEY_ID=bkey
ACHILLES_BACKUP_S3_SECRET_ACCESS_KEY=bsec
EOF
}

backup_obj() { printf '%s\t%s\t%s\n' "$1" "$2" "$(printf '%s' "$3" | base64 -w0)" >>"$T/objs.tsv"; }

setup "object-backup --verify skips starting/recording/stopping/composing/failed and checks processing/ready/unknown"
deployed "$B"; printf 'FAKEDUMP\n' >"$T/backups/achilles-20261224T023000Z.dump"
cat >"$FAKE_DIR/dump-sql" <<'SQL'
COPY public.meeting_recordings (id, org_id, status, storage_key) FROM stdin;
r1	o1	starting	egress/o1/r1.mp4
r2	o1	recording	egress/o1/r2.mp4
r3	o1	stopping	egress/o1/r3.mp4
r4	o1	composing	egress/o1/r4.mp4
r5	o1	failed	egress/o1/r5.mp4
\.
SQL
install_docker_wrapper; start_s3_stub
PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" --verify >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0; grep -qF "keys=0 missing=0" "$T/out" || fail "expected keys=0 missing=0, got: $(cat "$T/out")"
for st in ready processing weird_state '\N'; do
  printf 'COPY public.meeting_recordings (id, org_id, status, storage_key) FROM stdin;\nr9\to1\t%s\tegress/o1/r9.mp4\n\\.\n' "$st" >"$FAKE_DIR/dump-sql"
  PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" --verify >"$T/out" 2>&1; echo $? >"$T/rc"
  expect_rc_nonzero; grep -qF "keys=1 missing=1" "$T/out" || fail "state '$st' not checked: $(cat "$T/out")"
done
teardown

setup "object-backup never copies objects under recording-logs/"
backup_obj src "blobs/o1/b1" "BLOB"
backup_obj src "egress/o1/r1.mp4" "MOVIE"
backup_obj src "recording-logs/o1/r1/0000000001-000000.mlog" "SECRET_LOG"
start_s3_stub
PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0
grep -qx "dst blobs/o1/b1" "$T/puts.log" || fail "blob not copied"
grep -qx "dst egress/o1/r1.mp4" "$T/puts.log" || fail "egress object not copied"
grep -q "recording-logs/" "$T/puts.log" && fail "recording-logs object copied"
grep -qF "copied=2" "$T/out" || fail "expected copied=2, got: $(cat "$T/out")"
teardown

echo "recorder_staging_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
