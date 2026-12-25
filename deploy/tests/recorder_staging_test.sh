#!/usr/bin/env bash
# Tests for the optional staging recorder services (recorder-capture and recorder-compose),
# ACHILLES_RECORDER_ENABLED, ACHILLES_RECORDING_LOG_KEY, live-media deploy deferral, livekit.yaml
# advertise_internal_ip, and object-backup.sh --verify state filtering.
# Uses deploy/staging/tests/fakebin/fake read-only plus small local wrappers; no root or network.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
STG_DIR="$REPO_ROOT/deploy/staging"
BIN="$STG_DIR/bin"
FAKE="$STG_DIR/tests/fakebin/fake"
BASE_COMMIT="${RECORDER_TEST_BASE:-6a94f5419}"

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

# Standard base64 of 32 bytes that contains '+', '/' and trailing '=' padding.
SAMPLE_KEY="AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8="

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
  printf 'services:\n  caddy:\n  livekit:\n  seaweedfs:\n  recorder-capture:\n  recorder-compose:\n' \
    >"$T/home/repo/deploy/staging/compose.yaml"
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
has_re() { grep -qE -- "$1" "$FAKE_DIR/log" || fail "no step matching '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lacks() { ! grep -qE -- "$1" "$FAKE_DIR/log" || fail "unexpected step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
before() {
  local i j
  i="$(grep -nx -- "$1" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  j="$(grep -nx -- "$2" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  { [ -n "$i" ] && [ -n "$j" ] && [ "$i" -lt "$j" ]; } || fail "'$1' should come before '$2' in: $(tr '\n' '|' <"$FAKE_DIR/log")"
}
lk_yaml() { jq -r "$1" "$T/etc/livekit.yaml"; }

compose_env() {
  env ACHILLES_IMAGE_TAG=sha-check ACHILLES_STAGING_HOST=192.0.2.10 ACHILLES_WEB_ORIGIN=https://192.0.2.10 \
    ACHILLES_S3_PUBLIC_ENDPOINT=https://192.0.2.10:8444 ACHILLES_S3_ACCESS_KEY_ID=check \
    ACHILLES_S3_SECRET_ACCESS_KEY=check POSTGRES_PASSWORD=check "$@"
}

# Wraps fakebin/docker so ps queries for postgres/recorder-capture and psql/pg_restore calls
# behave according to $FAKE_DIR/rust-active-count, $FAKE_DIR/rust-psql-fail, $FAKE_DIR/pg-missing,
# and $FAKE_DIR/dump-sql.
install_docker_wrapper() {
  mkdir -p "$T/real"
  mv "$T/fakebin/docker" "$T/real/docker"
  cat >"$T/fakebin/docker" <<WRAPPER
#!/usr/bin/env bash
args=" \$* "
if [ "\${1:-}" = "compose" ] && [[ "\$args" == *" --profile recorder "* ]]; then
  printf 'compose-profile recorder\n' >>"$FAKE_DIR/log"
fi
if [ "\${1:-}" = "ps" ]; then
  if [[ "\$args" == *"com.docker.compose.service=postgres"* ]]; then
    [ -f "$FAKE_DIR/pg-missing" ] && exit 0
    echo "cid-postgres"; exit 0
  fi
  if [[ "\$args" == *"com.docker.compose.service=recorder-capture"* ]]; then
    grep -q ' recorder-capture ' "$FAKE_DIR/media-ps" 2>/dev/null && echo "cid-rec-cap"
    exit 0
  fi
fi
if [ "\${1:-}" = "image" ] && [ "\${2:-}" = "inspect" ]; then
  [ -f "$FAKE_DIR/recorder-image-missing" ] && [[ "\$args" == *" achilles-recorder:"* ]] && exit 1
fi
if [ "\${1:-}" = "inspect" ] && [[ "\$args" == *"com.docker.compose.service"* ]] && [[ "\$args" == *" cid-rec-cap "* ]]; then
  echo "recorder-capture"; exit 0
fi
if [[ "\$args" == *" psql "* ]] && [[ "\$args" == *"meeting_recordings"* ]]; then
  printf 'psql-rust-active\n' >>"$FAKE_DIR/log"
  [ -f "$FAKE_DIR/rust-psql-fail" ] && exit 1
  cat "$FAKE_DIR/rust-active-count" 2>/dev/null || echo 0
  exit 0
fi
if [[ "\$args" == *" pg_restore "* ]]; then
  cat "$FAKE_DIR/dump-sql" 2>/dev/null || true
  exit 0
fi
exec "$T/real/docker" "\$@"
WRAPPER
  chmod +x "$T/fakebin/docker"
}

# --- 1. compose.yaml: off matches base, on matches contract -----------------------------------

setup "rendered compose with everything unset matches base except two empty server recording env vars"
git -C "$REPO_ROOT" show "$BASE_COMMIT:deploy/staging/compose.yaml" >"$T/base-compose.yaml"
compose_env docker compose -f "$T/base-compose.yaml" --project-directory "$STG_DIR" config --format json >"$T/base.json" \
  || fail "base compose config failed"
compose_env docker compose -f "$STG_DIR/compose.yaml" --project-directory "$STG_DIR" config --format json >"$T/cur.json" \
  || fail "current compose config failed"
# The only intended difference with everything unset is the two empty server env keys.
jq -e '.services.server.environment.ACHILLES_RECORDING_BACKEND == "" and .services.server.environment.ACHILLES_RECORDING_LOG_KEY == ""' "$T/cur.json" >/dev/null \
  || fail "server missing empty ACHILLES_RECORDING_BACKEND / ACHILLES_RECORDING_LOG_KEY"
jq -S 'del(.services.server.environment.ACHILLES_RECORDING_BACKEND, .services.server.environment.ACHILLES_RECORDING_LOG_KEY)' "$T/cur.json" >"$T/cur-norm.json"
jq -S '.' "$T/base.json" >"$T/base-norm.json"
diff -u "$T/base-norm.json" "$T/cur-norm.json" || fail "rendered compose differed from base with everything unset"
teardown

setup "compose recorder profile defines hardened services, limits, scratch volume, and scopes master key"
cat >"$T/compose-test.env" <<EOF
ACHILLES_IMAGE_TAG=sha-check
ACHILLES_STAGING_HOST=192.0.2.10
ACHILLES_WEB_ORIGIN=https://192.0.2.10
ACHILLES_S3_PUBLIC_ENDPOINT=https://192.0.2.10:8444
ACHILLES_S3_ACCESS_KEY_ID=check
ACHILLES_S3_SECRET_ACCESS_KEY=check
POSTGRES_PASSWORD=check
ACHILLES_RECORDER_IMAGE=achilles-recorder:local
ACHILLES_RECORDING_BACKEND=rust
ACHILLES_RECORDING_LOG_KEY=$SAMPLE_KEY
EOF
docker compose -f "$STG_DIR/compose.yaml" --profile egress --profile recorder --profile seaweedfs \
  --env-file "$T/compose-test.env" config --format json >"$T/on.json" || fail "recorder compose config failed"

jq -e --arg key "$SAMPLE_KEY" '
  (.services["recorder-capture"] as $cap | .services["recorder-compose"] as $cmp |
   $cap.image == "achilles-recorder:local" and
   $cap.pull_policy == "never" and
   $cap.command == ["capture"] and
   $cap.user == "10005:10005" and
   $cap.cpus == 1 and
   $cap.mem_limit == "402653184" and
   $cap.memswap_limit == "402653184" and
   $cap.read_only == true and
   $cap.cap_drop == ["ALL"] and
   ($cap.security_opt | index("no-new-privileges:true") != null) and
   $cap.ulimits.core == 1 and
   $cap.pids_limit == 128 and
   ($cap | has("healthcheck") | not) and
   (($cap.ports // []) | length == 0) and
   $cap.restart == "unless-stopped" and
   $cap.stop_grace_period == "30s" and
   $cap.environment.ACHILLES_RECORDING_LOG_KEY == $key and
   ($cap.environment | has("ACHILLES_RECORDING_BACKEND") | not) and

   $cmp.image == "achilles-recorder:local" and
   $cmp.pull_policy == "never" and
   $cmp.command == ["compose"] and
   $cmp.user == "10005:10005" and
   $cmp.cpus == 3 and
   $cmp.cpu_shares == 256 and
   $cmp.mem_limit == "1610612736" and
   $cmp.memswap_limit == "1610612736" and
   $cmp.read_only == true and
   $cmp.cap_drop == ["ALL"] and
   ($cmp.security_opt | index("no-new-privileges:true") != null) and
   $cmp.ulimits.core == 1 and
   $cmp.pids_limit == 128 and
   ($cmp | has("healthcheck") | not) and
   (($cmp.ports // []) | length == 0) and
   $cmp.restart == "unless-stopped" and
   $cmp.stop_grace_period == "30s" and
   ($cmp.volumes | map(.source == "recorder-compose-scratch" and .target == "/tmp") | any) and
   $cmp.environment.ACHILLES_RECORDING_LOG_KEY == $key and
   ($cmp.environment | has("ACHILLES_RECORDING_BACKEND") | not) and

   .services.server.environment.ACHILLES_RECORDING_BACKEND == "rust" and
   .services.server.environment.ACHILLES_RECORDING_LOG_KEY == $key and

   ([.services | to_entries[] | select((.value.environment // {}) | has("ACHILLES_RECORDING_LOG_KEY")) | .key] | sort)
     == ["recorder-capture", "recorder-compose", "server"] and
   ([.services | to_entries[] | select((.value.environment // {}) | keys | any(startswith("RFF_") or startswith("RS_H264_") or startswith("RUSTY_")))] | length == 0)
  )
' "$T/on.json" >/dev/null || fail "recorder compose contract check failed: $(jq '.services | {cap: .["recorder-capture"], cmp: .["recorder-compose"]}' "$T/on.json")"

# Changing ACHILLES_IMAGE_TAG must not change recorder service config hashes.
h1="$(docker compose -f "$STG_DIR/compose.yaml" --profile recorder --env-file "$T/compose-test.env" config --hash recorder-capture 2>/dev/null)"
h1c="$(docker compose -f "$STG_DIR/compose.yaml" --profile recorder --env-file "$T/compose-test.env" config --hash recorder-compose 2>/dev/null)"
sed -i 's/^ACHILLES_IMAGE_TAG=.*/ACHILLES_IMAGE_TAG=sha-other/' "$T/compose-test.env"
h2="$(docker compose -f "$STG_DIR/compose.yaml" --profile recorder --env-file "$T/compose-test.env" config --hash recorder-capture 2>/dev/null)"
h2c="$(docker compose -f "$STG_DIR/compose.yaml" --profile recorder --env-file "$T/compose-test.env" config --hash recorder-compose 2>/dev/null)"
[ "$h1" = "$h2" ] || fail "recorder-capture hash changed with ACHILLES_IMAGE_TAG: $h1 vs $h2"
[ "$h1c" = "$h2c" ] || fail "recorder-compose hash changed with ACHILLES_IMAGE_TAG: $h1c vs $h2c"
teardown

# --- 2. lib.sh switch, prerequisites, and leftover cleanup -----------------------------------

setup "stg_compose passes --profile recorder iff ACHILLES_RECORDER_ENABLED is true"
deployed "$C"
install_docker_wrapper
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_compose config >/dev/null"
lacks "compose-profile recorder"
printf 'ACHILLES_RECORDER_ENABLED=false\n' >>"$T/etc/staging.env"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_compose config >/dev/null"
lacks "compose-profile recorder"
sed -i 's/^ACHILLES_RECORDER_ENABLED=false$/ACHILLES_RECORDER_ENABLED=true/' "$T/etc/staging.env"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_compose config >/dev/null"
has "compose-profile recorder"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_compose_all_profiles config >/dev/null"
has "compose-profile recorder"
teardown

setup "stg_up removes leftover recorder containers when off and checks image/backend prerequisites"
deployed "$C"
install_docker_wrapper
printf 'ACHILLES_RECORDER_ENABLED=false\n' >>"$T/etc/staging.env"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_up -d --wait --remove-orphans"
before "up sha-$C" "compose-profile recorder"
before "compose-profile recorder" "rm -sf recorder-capture recorder-compose"

# Switch on without image must fail before touching logs or up.
sed -i 's/^ACHILLES_RECORDER_ENABLED=false$/ACHILLES_RECORDER_ENABLED=true/' "$T/etc/staging.env"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_up -d --wait" >"$T/out" 2>&1 && fail "stg_up succeeded without ACHILLES_RECORDER_IMAGE"
grep -qF "ACHILLES_RECORDER_IMAGE" "$T/out" || fail "missing image error message: $(cat "$T/out")"
lacks "^up "

# With image set, stg_up succeeds and keeps recorder running.
printf 'ACHILLES_RECORDER_IMAGE=achilles-recorder:local\n' >>"$T/etc/staging.env"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_up -d --wait --remove-orphans"
has "compose-profile recorder"
has "up sha-$C"
lacks "^rm "

# Backend=rust without key must fail before up.
printf 'ACHILLES_RECORDING_BACKEND=rust\n' >>"$T/etc/staging.env"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_up -d --wait" >"$T/out" 2>&1 && fail "stg_up succeeded with rust backend and no key"
grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "missing key error message: $(cat "$T/out")"
lacks "^up "

# Backend=rust with key succeeds.
printf 'ACHILLES_RECORDING_LOG_KEY=%s\n' "$SAMPLE_KEY" >>"$T/etc/staging.env"
: >"$FAKE_DIR/log"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_up -d --wait" || fail "stg_up failed with valid rust backend config"
has "up sha-$C"
grep -qF "$SAMPLE_KEY" "$T/out" && fail "key leaked in stg_up output"
teardown

# --- 3. install.sh: key generation, parsers, livekit.yaml, scratch volume, refusals -----------

setup "install.sh refuses recorder without image and rust backend without switch or key"
printf 'ACHILLES_RECORDER_ENABLED=true\n' >>"$T/etc/staging.env"
run install.sh
expect_rc_nonzero
grep -qF "ACHILLES_RECORDER_IMAGE" "$T/out" || fail "missing ACHILLES_RECORDER_IMAGE message: $(cat "$T/out")"
[ ! -e "$T/etc/livekit.yaml" ] || fail "rendered livekit.yaml despite missing image"

sed -i 's/^ACHILLES_RECORDER_ENABLED=true$/ACHILLES_RECORDER_ENABLED=false/' "$T/etc/staging.env"
printf 'ACHILLES_RECORDER_IMAGE=achilles-recorder:local\nACHILLES_RECORDING_BACKEND=rust\n' >>"$T/etc/staging.env"
run install.sh
expect_rc_nonzero
grep -qF "ACHILLES_RECORDER_ENABLED=true" "$T/out" || fail "missing switch message: $(cat "$T/out")"
[ ! -e "$T/etc/livekit.yaml" ] || fail "rendered livekit.yaml despite disabled switch"

sed -i 's/^ACHILLES_RECORDER_ENABLED=false$/ACHILLES_RECORDER_ENABLED=true/' "$T/etc/staging.env"
run install.sh
expect_rc_nonzero
grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "missing key message: $(cat "$T/out")"
[ ! -e "$T/etc/livekit.yaml" ] || fail "rendered livekit.yaml despite missing key"
teardown

setup "install.sh generates log key once, preserves special base64 chars, never prints it, and sets scratch volume"
printf 'ACHILLES_RECORDER_ENABLED=true\nACHILLES_RECORDER_IMAGE=achilles-recorder:local\n' >>"$T/etc/staging.env"
printf 'achilles-staging_seaweedfs-data\nachilles-staging_caddy-data\nachilles-staging_caddy-config\nachilles-staging_recorder-compose-scratch\n' >"$FAKE_DIR/missing-volumes"
run install.sh --dry-run
expect_rc 0
grep -qF "recorder-compose-scratch" "$T/out" || fail "dry-run omitted scratch volume: $(cat "$T/out")"
grep -qF "10005:10005" "$T/out" || fail "dry-run omitted recorder uid: $(cat "$T/out")"

PATH="$T/fakebin:$PATH" bash -x "$BIN/install.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0
key1="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && env_get ACHILLES_RECORDING_LOG_KEY")"
[ -n "$key1" ] || fail "ACHILLES_RECORDING_LOG_KEY was not generated"
python3 - "$key1" <<'PY' || fail "generated key is not standard padded base64 of 32 bytes"
import base64, sys
k = sys.argv[1]
assert k.endswith("="), "missing padding"
raw = base64.b64decode(k.encode("ascii"), validate=True)
assert len(raw) == 32, f"got {len(raw)} bytes"
assert base64.b64encode(raw).decode("ascii") == k, "not canonical standard base64"
PY
grep -qF -- "$key1" "$T/out" && fail "generated key leaked in install.sh output (bash -x)"
grep -qF -- "$key1" "$FAKE_DIR/argv" 2>/dev/null && fail "generated key leaked in argv"
has_re 'docker volume create .*achilles-staging_recorder-compose-scratch$'
has_re 'docker run .*recorder-compose-scratch:/data.*10005:10005.*chmod 700'

# Replace with SAMPLE_KEY containing '+', '/' and '=' and verify re-run keeps it and parsers preserve it.
sed -i '/^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
printf 'ACHILLES_RECORDING_LOG_KEY=%s\n' "$SAMPLE_KEY" >>"$T/etc/staging.env"
run install.sh
expect_rc 0
key2="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && env_get ACHILLES_RECORDING_LOG_KEY")"
[ "$key2" = "$SAMPLE_KEY" ] || fail "env_get altered key: got '$key2'"
py_key="$(STG_ENV_FILE="$T/etc/staging.env" python3 - <<'PY'
import os
vals = {}
with open(os.environ["STG_ENV_FILE"], "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.rstrip("\r\n")
        if "=" in line:
            k, _, v = line.partition("=")
            if k not in vals:
                vals[k] = v
print(vals.get("ACHILLES_RECORDING_LOG_KEY", ""), end="")
PY
)"
[ "$py_key" = "$SAMPLE_KEY" ] || fail "python partition parser altered key: got '$py_key'"
grep -qF -- "$SAMPLE_KEY" "$T/out" && fail "existing key leaked in install.sh output"
teardown

setup "install.sh sets advertise_internal_ip when recorder is on and egress is off, leaves file unchanged when both off"
# Both off: no advertise_internal_ip, no redis.
run install.sh; expect_rc 0
[ "$(lk_yaml '.rtc | has("advertise_internal_ip")')" = "false" ] || fail "advertise_internal_ip set with both off"
[ "$(lk_yaml '.redis // "absent"')" = "absent" ] || fail "redis set with both off"
cp "$T/etc/livekit.yaml" "$T/lk-off"

# Recorder on, Egress off: advertise_internal_ip true, no redis, no valkey/egress files, no egress S3 identity.
printf 'ACHILLES_RECORDER_ENABLED=true\nACHILLES_RECORDER_IMAGE=achilles-recorder:local\n' >>"$T/etc/staging.env"
run install.sh; expect_rc 0
[ "$(lk_yaml '.rtc.advertise_internal_ip')" = "true" ] || fail "advertise_internal_ip missing when recorder is on"
[ "$(lk_yaml '.redis // "absent"')" = "absent" ] || fail "redis set when egress is off"
[ ! -e "$T/etc/valkey.conf" ] && [ ! -e "$T/etc/egress.yaml" ] || fail "egress config files created for recorder"
[ "$(jq '.identities | length' "$T/etc/seaweedfs-s3.json")" = 1 ] || fail "seaweedfs-s3.json modified for recorder"

# Recorder back off, Egress off: file matches original byte-for-byte.
sed -i 's/^ACHILLES_RECORDER_ENABLED=true$/ACHILLES_RECORDER_ENABLED=false/' "$T/etc/staging.env"
run install.sh; expect_rc 0
cmp -s "$T/lk-off" "$T/etc/livekit.yaml" || fail "livekit.yaml did not revert when recorder turned off"
teardown

# --- 4. Deploys and live recordings -----------------------------------------------------------

media_recorder_setup() {
  setup "$1"
  local cap_target="${2:-h_cap}" cmp_target="${3:-h_cmp}"
  deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
  printf 'ACHILLES_RECORDER_ENABLED=true\nACHILLES_RECORDER_IMAGE=achilles-recorder:local\n' >>"$T/etc/staging.env"
  cat >"$FAKE_DIR/media-ps" <<'EOF'
cid-caddy caddy h_cad
cid-livekit livekit h_lk
cid-seaweedfs seaweedfs h_sw
cid-rec-cap recorder-capture h_cap
cid-rec-cmp recorder-compose h_cmp
EOF
  cat >"$FAKE_DIR/running-hashes" <<'EOF'
caddy h_cad
livekit h_lk
seaweedfs h_sw
recorder-capture h_cap
recorder-compose h_cmp
EOF
  cat >"$FAKE_DIR/target-hashes" <<EOF
caddy h_cad
livekit h_lk
seaweedfs h_sw
recorder-capture $cap_target
recorder-compose $cmp_target
server s_new
web w_new
EOF
  printf 'postgres\nseaweedfs\nseaweedfs-init\nserver\nweb\ncaddy\nlivekit\nrecorder-capture\nrecorder-compose\n' >"$FAKE_DIR/target-services"
  : >"$FAKE_DIR/livekit-running"
  echo "true healthy" >"$FAKE_DIR/livekit-state"
  echo '{"rooms":[]}' >"$FAKE_DIR/twirp-rooms.json"
  install_docker_wrapper
}

media_recorder_setup "recorder-capture change defers on active rust recording even when LiveKit rooms list is empty" h_cap_new h_cmp
echo 1 >"$FAKE_DIR/rust-active-count"
run deploy.sh
expect_rc 0
[ "$(state current-sha)" = "$B" ] || fail "deploy proceeded during active rust recording"
lacks '^migrate'; lacks '^up '
has 'psql-rust-active'
grep -qF "recorder-capture" "$T/out" || fail "defer log did not name recorder-capture: $(cat "$T/out")"
teardown

media_recorder_setup "recorder-compose change defers when meeting or rust recording is active" h_cap h_cmp_new
echo 1 >"$FAKE_DIR/rust-active-count"
run deploy.sh
expect_rc 0
[ "$(state current-sha)" = "$B" ] || fail "deploy recreated recorder-compose during active recording"
grep -qF "recorder-compose" "$T/out" || fail "defer log did not name recorder-compose: $(cat "$T/out")"
teardown

media_recorder_setup "postgres error while recorder is enabled reports unknown sessions and defers" h_cap_new h_cmp
: >"$FAKE_DIR/rust-psql-fail"
run deploy.sh
expect_rc 0
[ "$(state current-sha)" = "$B" ] || fail "deploy proceeded when postgres recording count failed"
grep -qF "unknown" "$T/out" || fail "defer log did not mention unknown: $(cat "$T/out")"
teardown

media_recorder_setup "routine app deploy with unchanged recorder services proceeds over active rust recording" h_cap h_cmp
echo 1 >"$FAKE_DIR/rust-active-count"
run deploy.sh
expect_rc 0
[ "$(state current-sha)" = "$C" ] || fail "routine deploy was blocked by unchanged recorder services"
has "up sha-$C"
teardown

media_recorder_setup "disabling recorder while active rust recording exists defers removal" h_cap h_cmp
sed -i 's/^ACHILLES_RECORDER_ENABLED=true$/ACHILLES_RECORDER_ENABLED=false/' "$T/etc/staging.env"
# With the recorder profile off, compose config --services omits both recorder services.
printf 'postgres\nseaweedfs\nseaweedfs-init\nserver\nweb\ncaddy\nlivekit\n' >"$FAKE_DIR/target-services"
echo 1 >"$FAKE_DIR/rust-active-count"
run deploy.sh
expect_rc 0
[ "$(state current-sha)" = "$B" ] || fail "deploy removed recorder-capture during active rust recording"
grep -qF "recorder-capture" "$T/out" || fail "defer log did not name removed recorder-capture: $(cat "$T/out")"
teardown

# --- 4b. Early prereq checks, local image check, key format, rollback guard -------------------

media_recorder_setup "early recorder prereq check stops deploy, reconcile, rollback and restore before changes" h_cap h_cmp
printf 'ACHILLES_RECORDING_BACKEND=rust\n' >>"$T/etc/staging.env"

# deploy.sh: no pull, dump, checkout or migrate.
: >"$FAKE_DIR/log"
run deploy.sh
expect_rc_nonzero
grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "deploy.sh missing key error: $(cat "$T/out")"
lacks '^pull '; lacks '^dump '; lacks '^checkout '; lacks '^migrate '; lacks '^up '

# reconcile: no compose up.
: >"$FAKE_DIR/log"
run deploy.sh --reconcile
expect_rc_nonzero
grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "reconcile missing key error: $(cat "$T/out")"
lacks '^up '

# rollback.sh: no fetch, checkout or up.
: >"$FAKE_DIR/log"
run rollback.sh "$A"
expect_rc_nonzero
grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "rollback missing key error: $(cat "$T/out")"
lacks '^fetch'; lacks '^checkout '; lacks '^up '

# restore.sh: no postgres start, validate, stop server or restore.
printf 'FAKEDUMP\n' >"$T/dump"
echo running >"$FAKE_DIR/server-running"
: >"$FAKE_DIR/log"
run restore.sh "$T/dump"
expect_rc_nonzero
grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "restore missing key error: $(cat "$T/out")"
lacks '^up-postgres '; lacks '^validate '; lacks '^stop server'; lacks '^restore '

# Inside stg_up, a failing prereq check returns non-zero instead of exiting so `|| ...` runs.
handler_ran="$(PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; stg_up -d || echo CAUGHT" 2>/dev/null)"
[ "$handler_ran" = "CAUGHT" ] || fail "stg_up exited instead of returning non-zero: '$handler_ran'"
teardown

media_recorder_setup "missing local recorder image stops deploy and stg_up with docker load hint" h_cap h_cmp
: >"$FAKE_DIR/recorder-image-missing"
: >"$FAKE_DIR/log"
run deploy.sh
expect_rc_nonzero
grep -qF "docker load" "$T/out" || fail "missing docker load hint: $(cat "$T/out")"
lacks '^pull '; lacks '^dump '; lacks '^migrate '; lacks '^up '
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh'; stg_up -d" >"$T/out" 2>&1 && fail "stg_up succeeded with missing recorder image"
grep -qF "docker load" "$T/out" || fail "stg_up missing docker load hint: $(cat "$T/out")"
teardown

setup "malformed ACHILLES_RECORDING_LOG_KEY is refused even when backend is not rust and never printed"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
# Invalid: non-canonical trailing bits (9 instead of 8), missing '=', wrong length, url-safe chars, surrounding space.
for bad_key in \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr9=" \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8" \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr==" \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdvr8A=" \
  "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwd-r8=" \
  " $SAMPLE_KEY" \
  "$SAMPLE_KEY "; do
  sed -i '/^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
  printf 'ACHILLES_RECORDING_LOG_KEY=%s\n' "$bad_key" >>"$T/etc/staging.env"
  trimmed="${bad_key# }"; trimmed="${trimmed% }"
  PATH="$T/fakebin:$PATH" bash -x "$BIN/install.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
  expect_rc_nonzero
  grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "install.sh did not name variable for bad key"
  grep -qF -- "$trimmed" "$T/out" && fail "install.sh leaked bad key value under bash -x"
  : >"$FAKE_DIR/log"
  PATH="$T/fakebin:$PATH" bash -x "$BIN/deploy.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
  expect_rc_nonzero
  grep -qF "ACHILLES_RECORDING_LOG_KEY" "$T/out" || fail "deploy.sh did not name variable for bad key"
  grep -qF -- "$trimmed" "$T/out" && fail "deploy.sh leaked bad key value under bash -x"
  lacks '^pull '; lacks '^dump '; lacks '^migrate '; lacks '^up '
done
# Canonical padded key with '+' and '/' passes even with backend unset.
sed -i '/^ACHILLES_RECORDING_LOG_KEY=/d' "$T/etc/staging.env"
printf 'ACHILLES_RECORDING_LOG_KEY=%s\n' "$SAMPLE_KEY" >>"$T/etc/staging.env"
PATH="$T/fakebin:$PATH" bash -c ". '$BIN/lib.sh' && stg_check_recording_log_key" || fail "valid SAMPLE_KEY rejected"
teardown

media_recorder_setup "rollback refuses a pre-recorder commit when ACHILLES_RECORDER_ENABLED=true and restores running release" h_cap h_cmp
printf 'services:\n  caddy:\n  livekit:\n  seaweedfs:\n' >"$T/home/repo/deploy/staging/compose.yaml"
: >"$FAKE_DIR/log"
run rollback.sh "$A"
expect_rc_nonzero
lacks '^up '
[ "$(state current-sha)" = "$B" ] || fail "current-sha changed to '$(state current-sha)'"
[ "$(sed -n 's/^ACHILLES_IMAGE_TAG=sha-//p' "$T/home/state/release.env")" = "$B" ] || fail "release.env was not restored to $B"
[ "$(cat "$FAKE_DIR/checkout" 2>/dev/null)" = "$B" ] || fail "checkout was not restored to $B"
grep -qF "ACHILLES_RECORDING_BACKEND=egress" "$T/out" || fail "missing backend reset instruction: $(cat "$T/out")"
grep -qF "ACHILLES_RECORDER_ENABLED=false" "$T/out" || fail "missing disable instruction: $(cat "$T/out")"
grep -qF "install.sh" "$T/out" || fail "missing install.sh instruction: $(cat "$T/out")"
teardown

# --- 5. object-backup.sh: state filtering and recording-logs/ exclusion -----------------------

start_s3_stub() {
  ln -sf "$REAL_CURL" "$T/fakebin/curl"
  cat >"$T/s3stub.py" <<'PYEOF'
import base64, os, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.sax.saxutils import escape

data = {}
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.rstrip("\n")
        if not line: continue
        side, key, b64 = line.split("\t")
        data[(side, key)] = base64.b64decode(b64)

port_file = sys.argv[2]
put_log = sys.argv[3]

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, body=b"", ctype="application/xml"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)
    def _parse(self):
        p = urllib.parse.urlsplit(self.path)
        parts = p.path.lstrip("/").split("/", 1)
        side = parts[0]
        key = urllib.parse.unquote(parts[1]) if len(parts) > 1 else ""
        q = urllib.parse.parse_qs(p.query, keep_blank_values=True)
        return side, key, q
    def do_GET(self):
        side, key, q = self._parse()
        if "list-type" in q:
            prefix = q.get("prefix", [""])[0]
            items = []
            for (s, k), v in sorted(data.items()):
                if s == side and k.startswith(prefix):
                    items.append(f"<Contents><Key>{escape(k)}</Key><Size>{len(v)}</Size></Contents>")
            body = f'<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>{"".join(items)}</ListBucketResult>'.encode("utf-8")
            self._send(200, body); return
        val = data.get((side, key))
        if val is None: self._send(404); return
        self._send(200, val, "application/octet-stream")
    def do_HEAD(self):
        side, key, _ = self._parse()
        val = data.get((side, key))
        if val is None: self._send(404); return
        self._send(200, b" " * len(val), "application/octet-stream")
    def do_PUT(self):
        side, key, _ = self._parse()
        n = int(self.headers.get("Content-Length", "0"))
        data[(side, key)] = self.rfile.read(n)
        with open(put_log, "a", encoding="utf-8") as fh:
            fh.write(f"{side} {key}\n")
        self._send(200, b"")

srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(port_file, "w", encoding="utf-8") as fh:
    fh.write(str(srv.server_address[1]))
srv.serve_forever()
PYEOF
  touch "$T/objs.tsv"
  : >"$T/puts.log"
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
deployed "$B"
printf 'FAKEDUMP\n' >"$T/backups/achilles-20261224T023000Z.dump"
cat >"$FAKE_DIR/dump-sql" <<'SQL'
COPY public.meeting_recordings (id, org_id, status, storage_key) FROM stdin;
r1	o1	starting	egress/o1/r1.mp4
r2	o1	recording	egress/o1/r2.mp4
r3	o1	stopping	egress/o1/r3.mp4
r4	o1	composing	egress/o1/r4.mp4
r5	o1	failed	egress/o1/r5.mp4
\.
SQL
install_docker_wrapper
start_s3_stub
PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" --verify >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0
grep -qF "keys=0 missing=0" "$T/out" || fail "expected keys=0 missing=0, got: $(cat "$T/out")"

for st in ready processing weird_state '\N'; do
  cat >"$FAKE_DIR/dump-sql" <<SQL
COPY public.meeting_recordings (id, org_id, status, storage_key) FROM stdin;
r9	o1	$st	egress/o1/r9.mp4
\\.
SQL
  PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" --verify >"$T/out" 2>&1; echo $? >"$T/rc"
  expect_rc_nonzero
  grep -qF "keys=1 missing=1" "$T/out" || fail "state '$st' was not checked: $(cat "$T/out")"
done

# Legacy dump without a status column stays checked.
cat >"$FAKE_DIR/dump-sql" <<'SQL'
COPY public.meeting_recordings (id, org_id, storage_key) FROM stdin;
r9	o1	egress/o1/r9.mp4
\.
SQL
PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" --verify >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc_nonzero
grep -qF "keys=1 missing=1" "$T/out" || fail "statusless dump row was not checked: $(cat "$T/out")"
teardown

setup "object-backup never copies objects under recording-logs/"
backup_obj src "blobs/o1/b1" "BLOB"
backup_obj src "egress/o1/r1.mp4" "MOVIE"
backup_obj src "recording-logs/o1/r1/0000000001-000000.mlog" "SECRET_LOG"
start_s3_stub
PATH="$T/fakebin:$PATH" ACHILLES_BACKUP_TMPDIR="$T/spool" bash "$BIN/object-backup.sh" >"$T/out" 2>&1; echo $? >"$T/rc"
expect_rc 0
grep -qx "dst blobs/o1/b1" "$T/puts.log" || fail "blob not copied: $(cat "$T/puts.log")"
grep -qx "dst egress/o1/r1.mp4" "$T/puts.log" || fail "egress object not copied: $(cat "$T/puts.log")"
grep -q "recording-logs/" "$T/puts.log" && fail "recording-logs object was copied: $(cat "$T/puts.log")"
grep -qF "copied=2" "$T/out" || fail "expected copied=2, got: $(cat "$T/out")"
teardown

echo "recorder_staging_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
