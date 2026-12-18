#!/usr/bin/env bash
# Acceptance tests for external S3 on staging (W4-10): the seaweedfs compose profile, the
# lib.sh profile selection, install.sh in external mode, use-external-s3.sh, smoke-s3.sh in
# both modes, and migrate-s3.sh against two stub S3 servers. New file: the older suites in
# this directory are protected and stay untouched.
#
#   deploy/staging/tests/external_s3_test.sh    exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
BIN="$here/../bin"
REPO_ROOT="$(cd "$here/../../.." && pwd)"
REAL_JQ="$(command -v jq)"
REAL_INSTALL="$(command -v install)"

R2_ENDPOINT="https://<account-id>.r2.cloudflarestorage.com"
APP_KEY_ID="appkey000000000000000000000000"
APP_SECRET="appsecret0000000000000000000000000000000000000000000000"
R2_KEY_ID="r2key0000000000000000000000000"
R2_SECRET="r2secret000000000000000000000000000000000000000000000"
OLD_EGRESS_SECRET="oldegsecret00000000000000000000000000000000000000000"

failures=0; passed=0; skipped=0; case_name=""; case_ok=1
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }
skip() { echo "SKIP [$case_name] $*"; skipped=$((skipped + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake"
  export ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2
  STUB_CORS=ok; STUB_DISP=ok
  unset R2_S3_ENDPOINT STUB_INSPECT_ENDPOINT
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/.git" \
    "$T/home/repo/deploy/staging" "$T/home/state" "$T/stubbin"
  : >"$FAKE_DIR/log"; : >"$FAKE_DIR/ancestors"; : >"$FAKE_DIR/argv"
  for n in docker git curl id iptables grep date sed awk cat mv; do
    ln -s "$here/fakebin/fake" "$T/fakebin/$n"
  done
  FAKE_REAL_GREP="$(command -v grep)"; export FAKE_REAL_GREP
  FAKE_REAL_DATE="$(command -v date)"; export FAKE_REAL_DATE
  FAKE_REAL_SED="$(command -v sed)"; export FAKE_REAL_SED
  FAKE_REAL_AWK="$(command -v awk)"; export FAKE_REAL_AWK
  FAKE_REAL_CAT="$(command -v cat)"; export FAKE_REAL_CAT
  FAKE_REAL_MV="$(command -v mv)"; export FAKE_REAL_MV
  printf 'ACHILLES_STAGING_HOST=192.168.18.171\nACHILLES_APP_PORT=8443\nACHILLES_S3_PORT=8444\n' \
    >"$T/etc/staging.env"
  : >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'ACHILLES_IMAGE_TAG=sha-check\n' >"$T/home/state/release.env"
}
teardown() {
  stop_s3_stubs 2>/dev/null || true
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}
run() { PATH="$T/fakebin:$PATH" bash "$BIN/$1" "${@:2}" >"$T/out" 2>&1; echo $? >"$T/rc"; }
run_real() { bash "$BIN/$1" "${@:2}" >"$T/out" 2>&1; echo $? >"$T/rc"; }
rc() { cat "$T/rc"; }
expect_rc() { [ "$(rc)" = "$1" ] || fail "exit $(rc), want $1; output: $(tail -5 "$T/out")"; }
expect_rc_nonzero() { [ "$(rc)" != 0 ] || fail "exit 0, want non-zero; output: $(tail -5 "$T/out")"; }
env_val() { sed -n "s/^$1=//p" "$T/etc/staging.env" | head -n1; }
env_count() { grep -c -- "^$1=" "$T/etc/staging.env" || true; }
out_has() { grep -qF -- "$1" "$T/out" || fail "output lacks '$1': $(cat "$T/out")"; }
out_lacks() { ! grep -qF -- "$1" "$T/out" || fail "output contains '$1'"; }
secret_nowhere() {
  local secret="$1" f
  for f in "$T/out" "$FAKE_DIR/argv" "$FAKE_DIR/log"; do
    [ -f "$f" ] || continue
    grep -qF -- "$secret" "$f" && fail "secret leaked into $f"
  done
}

# A staging.env with external S3 already switched on (what use-external-s3.sh writes),
# plus the LiveKit names an installed VM has. $1 = egress flag line or empty.
external_env() {
  cat >"$T/etc/staging.env" <<EOF
POSTGRES_PASSWORD=pg0000000000000000000000000000000000000000000000000000000000000000
ACHILLES_S3_ENDPOINT=${R2_ENDPOINT}
ACHILLES_S3_PUBLIC_ENDPOINT=${R2_ENDPOINT}
ACHILLES_S3_BUCKET=achilles
ACHILLES_S3_REGION=auto
ACHILLES_S3_ACCESS_KEY_ID=${APP_KEY_ID}
ACHILLES_S3_SECRET_ACCESS_KEY=${APP_SECRET}
ACHILLES_STAGING_HOST=192.168.18.171
ACHILLES_APP_PORT=8443
ACHILLES_S3_PORT=8444
ACHILLES_WEB_ORIGIN=https://192.168.18.171:8443
ACHILLES_LAN_CIDR=192.168.18.0/24
ACHILLES_LAN_IFACE=eth0
ACHILLES_SEAWEEDFS_UID=10002
ACHILLES_LIVEKIT_API_KEY=APIexisting000000000000
ACHILLES_LIVEKIT_API_SECRET=lksecret0000000000000000000000000000000000000000000000000000
ACHILLES_LIVEKIT_UID=10003
${1:-}
EOF
  chmod 600 "$T/etc/staging.env"
}

# --- compose.yaml: profiles and server environment (real docker compose) --------------------

compose_json() { # $1 = profile args (may be empty), rest = extra env assignments
  local profile_args=()
  read -r -a profile_args <<<"$1"; shift
  env ACHILLES_IMAGE_TAG=sha-check ACHILLES_STAGING_HOST=192.0.2.10 \
    ACHILLES_WEB_ORIGIN=https://192.0.2.10 \
    ACHILLES_S3_ACCESS_KEY_ID=check ACHILLES_S3_SECRET_ACCESS_KEY=check \
    POSTGRES_PASSWORD=check "$@" \
    docker compose -f "$REPO_ROOT/deploy/staging/compose.yaml" \
    "${profile_args[@]}" config --format json
}

setup "compose local mode: seaweedfs profile on, server defaults to SeaweedFS"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  compose_json "--profile seaweedfs" "ACHILLES_S3_PUBLIC_ENDPOINT=https://192.0.2.10:8444" \
    >"$T/compose.json" 2>"$T/compose.err" \
    || fail "local compose config failed: $(cat "$T/compose.err")"
  jq -e '
    (.services | has("seaweedfs") and has("seaweedfs-init") and has("server")) and
    (.services.server.environment.ACHILLES_S3_ENDPOINT == "http://seaweedfs:8333") and
    (.services.server.environment.ACHILLES_S3_BUCKET == "achilles-staging") and
    (.services.server.environment.ACHILLES_S3_REGION == "us-east-1") and
    (.services.server.depends_on["seaweedfs-init"].condition == "service_completed_successfully") and
    (.services.server.depends_on["seaweedfs-init"].required == false)
  ' "$T/compose.json" >/dev/null || fail "local compose shape wrong: $(jq -c '.services.server.environment, .services.server.depends_on' "$T/compose.json" 2>/dev/null)"
else
  skip "docker compose not installed"
fi
teardown

setup "compose external mode: no SeaweedFS services, server and Egress take the external values"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  compose_json "--profile egress" \
    "ACHILLES_S3_ENDPOINT=${R2_ENDPOINT}" "ACHILLES_S3_BUCKET=achilles" \
    "ACHILLES_S3_REGION=auto" "ACHILLES_S3_PUBLIC_ENDPOINT=${R2_ENDPOINT}" \
    >"$T/compose.json" 2>"$T/compose.err" \
    || fail "external compose config failed: $(cat "$T/compose.err")"
  jq -e '
    (.services | has("seaweedfs") | not) and (.services | has("seaweedfs-init") | not) and
    (.services.server.environment.ACHILLES_S3_ENDPOINT == "'"$R2_ENDPOINT"'") and
    (.services.server.environment.ACHILLES_S3_BUCKET == "achilles") and
    (.services.server.environment.ACHILLES_S3_REGION == "auto") and
    (.services.server.depends_on["seaweedfs-init"].required != true) and
    (.services.egress.environment.ACHILLES_S3_ENDPOINT == "'"$R2_ENDPOINT"'") and
    (.services.egress.environment.ACHILLES_S3_BUCKET == "achilles") and
    (.services.egress.environment.ACHILLES_S3_REGION == "auto")
  ' "$T/compose.json" >/dev/null || fail "external compose shape wrong: $(jq -c '.services.server.environment, .services.server.depends_on, .services.egress.environment' "$T/compose.json" 2>/dev/null)"
else
  skip "docker compose not installed"
fi
teardown

# --- lib.sh: profile selection and leftover cleanup (recording docker stub) ------------------

recording_docker() {
  cat >"$T/stubbin/docker" <<'EOS'
#!/usr/bin/env bash
printf '%s\n' "docker $*" >>"$FAKE_DIR/docker-argv"
exit 0
EOS
  chmod +x "$T/stubbin/docker"
  : >"$FAKE_DIR/docker-argv"
}
lib_run() { # $1 = bash -c body using lib.sh
  PATH="$T/stubbin:$PATH" bash -c ". '$BIN/lib.sh'; $1" >"$T/out" 2>&1
  echo $? >"$T/rc"
}
argv_has() { grep -qF -- "$1" "$FAKE_DIR/docker-argv" || fail "docker argv lacks '$1': $(cat "$FAKE_DIR/docker-argv")"; }
argv_lacks() { ! grep -qF -- "$1" "$FAKE_DIR/docker-argv" || fail "docker argv has '$1': $(cat "$FAKE_DIR/docker-argv")"; }

setup "lib local mode (endpoint unset): stg_compose adds the seaweedfs profile"
recording_docker
lib_run "stg_compose config --services"
expect_rc 0
argv_has "--profile seaweedfs"
argv_lacks "--profile egress"
teardown

setup "lib local mode (endpoint is the SeaweedFS URL): still local"
recording_docker
printf 'ACHILLES_S3_ENDPOINT=http://seaweedfs:8333\n' >>"$T/etc/staging.env"
lib_run "stg_compose config --services"
expect_rc 0
argv_has "--profile seaweedfs"
teardown

setup "lib external mode: no seaweedfs profile, all-profiles still carries both"
recording_docker
external_env ""
lib_run "stg_compose config --services"
expect_rc 0
argv_lacks "--profile seaweedfs"
: >"$FAKE_DIR/docker-argv"
lib_run "stg_compose_all_profiles down --remove-orphans"
argv_has "--profile seaweedfs"
argv_has "--profile egress"
teardown

setup "lib external mode: stg_up removes leftover SeaweedFS containers"
recording_docker
external_env ""
printf 'services:\n  seaweedfs:\n  seaweedfs-init:\n' >"$T/home/repo/deploy/staging/compose.yaml"
lib_run "stg_up -d --wait --remove-orphans"
expect_rc 0
argv_has "rm -sf seaweedfs seaweedfs-init"
teardown

setup "lib local mode: stg_up does not remove SeaweedFS containers"
recording_docker
printf 'services:\n  seaweedfs:\n  seaweedfs-init:\n' >"$T/home/repo/deploy/staging/compose.yaml"
lib_run "stg_up -d --wait --remove-orphans"
expect_rc 0
argv_lacks "rm -sf seaweedfs"
teardown

# --- install.sh in external mode (protected fakebin) -----------------------------------------

install_setup() {
  setup "$1"
  for n in install chown systemctl ufw ip jq; do ln -s "$here/fakebin/fake" "$T/fakebin/$n"; done
  export FAKE_REAL_INSTALL="$REAL_INSTALL" FAKE_REAL_JQ="$REAL_JQ"
  export ACHILLES_SYSTEMD_DIR="$T/systemd"
}

install_setup "external install renders no seaweedfs-s3.json and no seaweedfs-data volume, Egress points at R2"
external_env "ACHILLES_LIVEKIT_EGRESS_ENABLED=true"
printf 'sentinel-keep-me\n' >"$T/etc/seaweedfs-s3.json"
run install.sh
expect_rc 0
[ "$(cat "$T/etc/seaweedfs-s3.json")" = "sentinel-keep-me" ] \
  || fail "seaweedfs-s3.json was re-rendered in external mode"
grep -q "seaweedfs-data" "$FAKE_DIR/log" && fail "seaweedfs-data volume was ensured in external mode: $(cat "$FAKE_DIR/log")"
[ -f "$T/etc/egress.yaml" ] || fail "egress.yaml missing"
jq -e '
  .storage.s3.endpoint == "'"$R2_ENDPOINT"'" and .storage.s3.bucket == "achilles" and
  .storage.s3.region == "auto" and .storage.s3.access_key == "'"$APP_KEY_ID"'" and
  .storage.s3.secret == "'"$APP_SECRET"'" and .storage.s3.force_path_style == true
' "$T/etc/egress.yaml" >/dev/null || fail "egress.yaml S3 block wrong: $(jq -c .storage.s3 "$T/etc/egress.yaml")"
[ -f "$T/etc/livekit.yaml" ] || fail "livekit.yaml missing"
secret_nowhere "$APP_SECRET"
teardown

install_setup "external install refuses a trailing slash in ACHILLES_S3_ENDPOINT"
external_env "ACHILLES_LIVEKIT_EGRESS_ENABLED=true"
grep -v '^ACHILLES_S3_ENDPOINT=' "$T/etc/staging.env" >"$T/etc/staging.env.tmp"
mv "$T/etc/staging.env.tmp" "$T/etc/staging.env"
printf 'ACHILLES_S3_ENDPOINT=%s/\n' "$R2_ENDPOINT" >>"$T/etc/staging.env"
run install.sh
expect_rc_nonzero
out_has "trailing slash"
[ ! -e "$T/etc/egress.yaml" ] || fail "egress.yaml rendered although install refused the endpoint"
teardown

install_setup "external install defaults missing Egress S3 keys to the app key pair, once"
external_env "ACHILLES_LIVEKIT_EGRESS_ENABLED=true"
run install.sh
expect_rc 0
[ "$(env_val ACHILLES_EGRESS_S3_ACCESS_KEY_ID)" = "$APP_KEY_ID" ] \
  || fail "egress key id not defaulted to the app key: $(env_val ACHILLES_EGRESS_S3_ACCESS_KEY_ID)"
[ "$(env_val ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY)" = "$APP_SECRET" ] \
  || fail "egress secret not defaulted to the app secret"
[ "$(env_count ACHILLES_EGRESS_S3_ACCESS_KEY_ID)" = 1 ] || fail "egress key id line duplicated"
cp "$T/etc/staging.env" "$T/env-first"
run install.sh
expect_rc 0
cmp -s "$T/env-first" "$T/etc/staging.env" || fail "second external install changed staging.env"
teardown

install_setup "external install refuses a missing bucket before touching anything"
external_env ""
grep -v '^ACHILLES_S3_BUCKET=' "$T/etc/staging.env" >"$T/etc/staging.env.tmp"
mv "$T/etc/staging.env.tmp" "$T/etc/staging.env"
cp "$T/etc/staging.env" "$T/env-before"
run install.sh
expect_rc_nonzero
out_has "ACHILLES_S3_BUCKET"
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "staging.env changed although install refused"
[ ! -e "$T/etc/livekit.yaml" ] || fail "livekit.yaml rendered although install refused"
[ ! -e "$T/etc/seaweedfs-s3.json" ] || fail "seaweedfs-s3.json rendered although install refused"
dir_has_no_scripts=0
for f in "$T/home/bin"/*; do [ -e "$f" ] && dir_has_no_scripts=1; done
[ "$dir_has_no_scripts" -eq 0 ] || fail "scripts installed although install refused"
secret_nowhere "$APP_SECRET"
teardown

install_setup "external dry run names the skip and writes nothing"
external_env ""
cp "$T/etc/staging.env" "$T/env-before"
run install.sh --dry-run
expect_rc 0
out_has "skip rendering"
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "dry run changed staging.env"
[ ! -e "$T/etc/seaweedfs-s3.json" ] || fail "dry run wrote seaweedfs-s3.json"
teardown

# --- use-external-s3.sh (real tools against a redirected $STG_ETC) ---------------------------

keys_file() { # $1 = mode
  printf 'R2_ACCESS_KEY_ID=%s\nR2_SECRET_ACCESS_KEY=%s\n' "$R2_KEY_ID" "$R2_SECRET" >"$T/r2.keys"
  chmod "$1" "$T/r2.keys"
}

setup "use-external-s3 writes the six values, keeps other lines, backs up once, and is idempotent"
export R2_S3_ENDPOINT="${R2_ENDPOINT}/"
keys_file 600
printf 'ACHILLES_S3_BUCKET=achilles-staging\nACHILLES_S3_REGION=us-east-1\nACHILLES_S3_PUBLIC_ENDPOINT=https://192.168.18.171:8444\nACHILLES_KEEP_ME=kept\n' \
  >>"$T/etc/staging.env"
cp "$T/etc/staging.env" "$T/env-before"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc 0
[ "$(env_val ACHILLES_S3_ENDPOINT)" = "$R2_ENDPOINT" ] || fail "endpoint wrong: $(env_val ACHILLES_S3_ENDPOINT)"
[ "$(env_val ACHILLES_S3_PUBLIC_ENDPOINT)" = "$R2_ENDPOINT" ] || fail "public endpoint wrong"
[ "$(env_val ACHILLES_S3_BUCKET)" = achilles ] || fail "bucket wrong"
[ "$(env_val ACHILLES_S3_REGION)" = auto ] || fail "region wrong"
[ "$(env_val ACHILLES_S3_ACCESS_KEY_ID)" = "$R2_KEY_ID" ] || fail "key id wrong"
[ "$(env_val ACHILLES_S3_SECRET_ACCESS_KEY)" = "$R2_SECRET" ] || fail "secret wrong"
[ "$(env_val ACHILLES_KEEP_ME)" = kept ] || fail "unrelated line lost"
for n in ACHILLES_S3_ENDPOINT ACHILLES_S3_PUBLIC_ENDPOINT ACHILLES_S3_BUCKET ACHILLES_S3_REGION \
  ACHILLES_S3_ACCESS_KEY_ID ACHILLES_S3_SECRET_ACCESS_KEY; do
  [ "$(env_count "$n")" = 1 ] || fail "$n appears $(env_count "$n") times"
done
[ -f "$T/etc/staging.env.pre-external" ] || fail "no staging.env.pre-external backup"
[ "$(stat -c %a "$T/etc/staging.env.pre-external")" = 600 ] \
  || fail "pre-external backup mode is $(stat -c %a "$T/etc/staging.env.pre-external"), want 600"
cmp -s "$T/etc/staging.env.pre-external" "$T/env-before" \
  || fail "pre-external backup does not hold the pre-switch env"
ls "$T/etc"/staging.env.bak-* >/dev/null 2>&1 && fail "a dated .bak backup still exists"
out_lacks "$R2_SECRET"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc 0
[ "$(env_count ACHILLES_S3_ENDPOINT)" = 1 ] || fail "second run duplicated the endpoint line"
[ "$(env_val ACHILLES_S3_SECRET_ACCESS_KEY)" = "$R2_SECRET" ] || fail "second run changed the secret"
cmp -s "$T/etc/staging.env.pre-external" "$T/env-before" \
  || fail "second run overwrote the pre-external backup"
teardown

setup "use-external-s3 updates existing Egress keys to the R2 pair"
export R2_S3_ENDPOINT="$R2_ENDPOINT"
keys_file 600
printf 'ACHILLES_LIVEKIT_EGRESS_ENABLED=true\nACHILLES_EGRESS_S3_ACCESS_KEY_ID=oldeg00000000000000000000000000\nACHILLES_EGRESS_S3_SECRET_ACCESS_KEY=%s\n' \
  "$OLD_EGRESS_SECRET" >>"$T/etc/staging.env"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc 0
[ "$(env_val ACHILLES_EGRESS_S3_ACCESS_KEY_ID)" = "$R2_KEY_ID" ] || fail "egress key id not updated"
[ "$(env_val ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY)" = "$R2_SECRET" ] || fail "egress secret not updated"
out_lacks "$OLD_EGRESS_SECRET"
teardown

setup "use-external-s3 rotation keeps bucket, region, public endpoint and endpoint when overrides are unset"
keys_file 600
cat >>"$T/etc/staging.env" <<EOF
ACHILLES_S3_ENDPOINT=${R2_ENDPOINT}
ACHILLES_S3_PUBLIC_ENDPOINT=https://pub.example.invalid
ACHILLES_S3_BUCKET=custom-bucket
ACHILLES_S3_REGION=custom-region
ACHILLES_S3_ACCESS_KEY_ID=oldkey00000000000000000000000000
ACHILLES_S3_SECRET_ACCESS_KEY=oldsecret00000000000000000000000000000000000000000000
EOF
run_real use-external-s3.sh "$T/r2.keys"
expect_rc 0
[ "$(env_val ACHILLES_S3_BUCKET)" = custom-bucket ] || fail "rotation reset the bucket: $(env_val ACHILLES_S3_BUCKET)"
[ "$(env_val ACHILLES_S3_REGION)" = custom-region ] || fail "rotation reset the region"
[ "$(env_val ACHILLES_S3_PUBLIC_ENDPOINT)" = "https://pub.example.invalid" ] || fail "rotation reset the public endpoint"
[ "$(env_val ACHILLES_S3_ENDPOINT)" = "$R2_ENDPOINT" ] || fail "rotation without R2_S3_ENDPOINT changed the endpoint"
[ "$(env_val ACHILLES_S3_ACCESS_KEY_ID)" = "$R2_KEY_ID" ] || fail "rotation did not update the key pair"
[ -e "$T/etc/staging.env.pre-external" ] && fail "rotation took a pre-external backup on an already-external env"
teardown

setup "use-external-s3 refuses a keys file without the secret and changes nothing"
export R2_S3_ENDPOINT="$R2_ENDPOINT"
printf 'R2_ACCESS_KEY_ID=%s\n' "$R2_KEY_ID" >"$T/r2.keys"; chmod 600 "$T/r2.keys"
cp "$T/etc/staging.env" "$T/env-before"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc_nonzero
out_has "R2_SECRET_ACCESS_KEY"
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "staging.env changed although the helper refused"
[ ! -e "$T/etc/staging.env.pre-external" ] || fail "a pre-external backup was taken although the helper refused"
teardown

setup "use-external-s3 refuses to run without R2_S3_ENDPOINT and changes nothing"
unset R2_S3_ENDPOINT
keys_file 600
cp "$T/etc/staging.env" "$T/env-before"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc_nonzero
out_has "R2_S3_ENDPOINT is required"
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "staging.env changed although the helper refused"
teardown

setup "use-external-s3 refuses a group-readable keys file"
export R2_S3_ENDPOINT="$R2_ENDPOINT"
keys_file 640
cp "$T/etc/staging.env" "$T/env-before"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc_nonzero
out_has "owner-only"
cmp -s "$T/env-before" "$T/etc/staging.env" || fail "staging.env changed although the helper refused"
teardown

# --- smoke-s3.sh in both modes (stub curl and docker) ----------------------------------------

stub_smoke_bin() {
  cat >"$T/stubbin/docker" <<'EOS'
#!/usr/bin/env bash
case " $* " in
  *" ps -q caddy "*) echo fake-caddy-id ;;
  *" cp "*) last="${*: -1}"; printf 'FAKECERT\n' >"$last" ;;
esac
exit 0
EOS
  cat >"$T/stubbin/curl" <<'EOS'
#!/usr/bin/env bash
# Records argv (secrets must not be there), then answers by URL and method.
printf '%s\n' "curl $*" >>"$FAKE_DIR/curl-argv"
: >"$FAKE_DIR/curl-stdin"
method=""; dest_file=""; write_out=""; origin=""; prev=""
for a in "$@"; do
  case "$prev" in
    -X) method="$a" ;;
    -D) dest_file="$a" ;;
    -w) write_out="$a" ;;
    -H) case "$a" in Origin:*) origin="${a#Origin: }"; origin="${origin#Origin:}";; esac ;;
    -K) [ "$a" = "-" ] && cat >"$FAKE_DIR/curl-stdin" ;;
  esac
  prev="$a"
done
url="${*: -1}"
# The presigned probe passes its URL as a curl config on stdin; use it when present.
stdin_url="$(sed -n 's/^url = "\(.*\)"$/\1/p' "$FAKE_DIR/curl-stdin" | head -n1)"
[ -n "$stdin_url" ] && url="$stdin_url"
if [ -n "$write_out" ]; then
  # Preflight probe: -w code plus a -D headers file.
  case "${STUB_CORS:-ok}" in
    ok)
      printf 'HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: %s\r\nAccess-Control-Allow-Methods: GET, PUT, HEAD\r\nAccess-Control-Allow-Headers: content-type, content-disposition, x-amz-checksum-sha256\r\n\r\n' "$origin" >"$dest_file"
      printf '204' ;;
    partial)
      printf 'HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: %s\r\nAccess-Control-Allow-Methods: GET, PUT, HEAD\r\nAccess-Control-Allow-Headers: content-type\r\n\r\n' "$origin" >"$dest_file"
      printf '204' ;;
    *)
      printf 'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n' >"$dest_file"
      printf '403' ;;
  esac
  exit 0
fi
case "$url" in
  */ready) printf '{"status":"ok"}'; exit 0 ;;
esac
if [ "$method" = OPTIONS ]; then exit 0; fi
case "$url" in
  *response-content-disposition*)
    disp="$(STUB_URL="$url" python3 -c '
import os, urllib.parse
q = urllib.parse.urlsplit(os.environ["STUB_URL"]).query
for k, v in urllib.parse.parse_qsl(q):
    if k == "response-content-disposition":
        print(v); break
')"
    if [ "${STUB_DISP:-ok}" = ok ]; then
      printf 'HTTP/1.1 200 OK\r\nContent-Disposition: %s\r\n\r\n' "$disp" >"$dest_file"
    else
      printf 'HTTP/1.1 200 OK\r\nContent-Disposition: inline; filename="smoke.txt"\r\n\r\n' >"$dest_file"
    fi
    exit 0 ;;
esac
case "$method" in
  PUT|DELETE) exit 0 ;;
  *)
    ts="$(printf '%s' "$url" | sed -n 's/.*_smoke\/\([0-9TZ]*\)\.txt.*/\1/p')"
    printf 'achilles-staging-smoke-%s' "$ts"
    ;;
esac
exit 0
EOS
  chmod +x "$T/stubbin/docker" "$T/stubbin/curl"
  : >"$FAKE_DIR/curl-argv"
}
smoke_env_local() {
  cat >>"$T/etc/staging.env" <<EOF
ACHILLES_S3_BUCKET=achilles-staging
ACHILLES_S3_REGION=us-east-1
ACHILLES_S3_ACCESS_KEY_ID=${APP_KEY_ID}
ACHILLES_S3_SECRET_ACCESS_KEY=${APP_SECRET}
ACHILLES_S3_PUBLIC_ENDPOINT=https://192.168.18.171:8444
ACHILLES_WEB_ORIGIN=https://192.168.18.171:8443
EOF
}
run_smoke() {
  PATH="$T/stubbin:$PATH" STUB_CORS="${STUB_CORS:-ok}" STUB_DISP="${STUB_DISP:-ok}" \
    FAKE_DIR="$FAKE_DIR" bash "$BIN/smoke-s3.sh" >"$T/out" 2>&1
  echo $? >"$T/rc"
}

setup "smoke local mode passes PUT/GET, CORS preflight, presigned disposition, DELETE"
stub_smoke_bin
smoke_env_local
run_smoke
expect_rc 0
grep -qF "https://192.168.18.171:8444/achilles-staging/_smoke/" "$FAKE_DIR/curl-argv" \
  || fail "local smoke did not use the Caddy :8444 origin: $(cat "$FAKE_DIR/curl-argv")"
out_has "cors preflight ok"
out_has "presigned GET Content-Disposition ok"
grep -qF "$APP_SECRET" "$FAKE_DIR/curl-argv" && fail "the app secret reached curl's argv"
teardown

setup "smoke external mode talks to the public endpoint without the Caddy CA"
stub_smoke_bin
external_env ""
run_smoke
expect_rc 0
grep -qF "${R2_ENDPOINT}/achilles/_smoke/" "$FAKE_DIR/curl-argv" \
  || fail "external smoke did not use the public endpoint: $(cat "$FAKE_DIR/curl-argv")"
[ "$(grep -c -- '--cacert' "$FAKE_DIR/curl-argv")" = 1 ] \
  || fail "external smoke used the Caddy CA beyond the /ready probe: $(cat "$FAKE_DIR/curl-argv")"
grep -qF "$APP_SECRET" "$FAKE_DIR/curl-argv" && fail "the app secret reached curl's argv"
grep -qF "X-Amz-Signature" "$FAKE_DIR/curl-argv" && fail "the presigned URL reached curl's argv"
teardown

setup "smoke external mode with only some CORS headers allowed fails naming the header"
stub_smoke_bin
external_env ""
STUB_CORS=partial run_smoke
expect_rc_nonzero
out_has "does not allow the content-disposition header"
teardown

setup "smoke external mode without bucket CORS fails with the CORS message"
stub_smoke_bin
external_env ""
STUB_CORS=missing run_smoke
expect_rc_nonzero
out_has "CORS not set on the bucket"
teardown

setup "smoke external mode fails when the presigned disposition is not honoured"
stub_smoke_bin
external_env ""
STUB_DISP=wrong run_smoke
expect_rc_nonzero
out_has "Content-Disposition mismatch"
teardown

# --- migrate-s3.sh against two stub S3 servers -----------------------------------------------

write_s3_stub() {
  cat >"$T/s3stub.py" <<'EOS'
import base64, json, os, sys, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

store_file, port_file = sys.argv[1], sys.argv[2]
with open(store_file, encoding="utf-8") as fh:
    seed = json.load(fh)
store = {
    k: (base64.b64decode(v["body"]), v["content_type"], v.get("content_disposition", ""))
    for k, v in seed.get("objects", {}).items()
}
fail_put = seed.get("fail_put", "")
forbid = bool(seed.get("forbid", False))


def xml_escape(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def key_of(self):
        path = urllib.parse.urlsplit(self.path).path
        parts = [urllib.parse.unquote(p) for p in path.split("/") if p]
        return "/".join(parts[1:]) if len(parts) > 1 else ""

    def do_GET(self):
        if forbid:
            self.send_error(403)
            return
        parsed = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        if "list-type" in query:
            items = "".join(
                f"<Contents><Key>{xml_escape(k)}</Key><Size>{len(v[0])}</Size></Contents>"
                for k, v in sorted(store.items())
            )
            body = (
                '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                f"{items}<IsTruncated>false</IsTruncated></ListBucketResult>"
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/xml")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        key = self.key_of()
        if key not in store:
            self.send_error(404)
            return
        data, ctype, disp = store[key]
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if disp:
            self.send_header("Content-Disposition", disp)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_HEAD(self):
        if forbid:
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        key = self.key_of()
        if key not in store:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        data, ctype, disp = store[key]
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        if disp:
            self.send_header("Content-Disposition", disp)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()

    def do_PUT(self):
        if forbid:
            self.send_error(403)
            return
        key = self.key_of()
        if fail_put and key == fail_put:
            self.send_error(500)
            return
        length = int(self.headers.get("Content-Length", "0"))
        data = self.rfile.read(length) if length else b""
        store[key] = (data, self.headers.get("Content-Type", "application/octet-stream"),
                      self.headers.get("Content-Disposition", ""))
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(port_file, "w", encoding="utf-8") as fh:
    fh.write(str(server.server_address[1]))
server.serve_forever()
EOS
}

S3_PIDS=""
start_s3_stubs() { # $1 = src seed json file, $2 = dst seed json file
  python3 "$T/s3stub.py" "$1" "$T/src.port" &
  S3_PIDS="$S3_PIDS $!"
  python3 "$T/s3stub.py" "$2" "$T/dst.port" &
  S3_PIDS="$S3_PIDS $!"
  local p
  for p in "$T/src.port" "$T/dst.port"; do
    for _ in $(seq 1 150); do [ -s "$p" ] && break; sleep 0.1; done
    [ -s "$p" ] || fail "stub server did not start ($p)"
  done
  SRC_PORT="$(cat "$T/src.port")"
  DST_PORT="$(cat "$T/dst.port")"
}
stop_s3_stubs() {
  local pid
  for pid in ${S3_PIDS:-}; do kill "$pid" 2>/dev/null || true; done
  S3_PIDS=""
}
seed_json() { # $1 = file, $2 = python expression building the seed dict
  SEED_EXPR="$2" python3 -c '
import json, os, sys
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(eval(os.environ["SEED_EXPR"]), fh)
' "$1"
}
obj() { # $1 = key, $2 = body, $3 = content type: one seed entry as shell text
  printf '"%s": {"body": "%s", "content_type": "%s"}' "$1" \
    "$(printf '%s' "$2" | base64 -w0)" "$3"
}
run_migrate() {
  ACHILLES_MIGRATE_SRC_ENDPOINT="http://127.0.0.1:${SRC_PORT}" \
  ACHILLES_MIGRATE_DEST_ENDPOINT="http://127.0.0.1:${DST_PORT}" \
  ACHILLES_MIGRATE_SRC_BUCKET=achilles-staging \
  ACHILLES_MIGRATE_DEST_BUCKET=achilles \
    bash "$BIN/migrate-s3.sh" "$T/r2.keys" >"$T/out" 2>&1
  echo $? >"$T/rc"
}
migrate_env() {
  keys_file 600
  cat >>"$T/etc/staging.env" <<EOF
ACHILLES_S3_BUCKET=achilles-staging
ACHILLES_S3_REGION=us-east-1
ACHILLES_S3_ACCESS_KEY_ID=${APP_KEY_ID}
ACHILLES_S3_SECRET_ACCESS_KEY=${APP_SECRET}
EOF
}
dst_get() { # $1 = key, $2 = content-type file, $3 = content-disposition file (optional)
  python3 - "$DST_PORT" "$1" "$2" "${3:-}" <<'PYEOF'
import sys, urllib.parse, urllib.request
port, key, ctype_file, disp_file = sys.argv[1:5]
url = f"http://127.0.0.1:{port}/achilles/" + urllib.parse.quote(key, safe="/")
with urllib.request.urlopen(url) as resp:
    with open(ctype_file, "w", encoding="utf-8") as fh:
        fh.write(resp.headers.get("Content-Type", ""))
    if disp_file:
        with open(disp_file, "w", encoding="utf-8") as fh:
            fh.write(resp.headers.get("Content-Disposition", ""))
    sys.stdout.buffer.write(resp.read())
PYEOF
}

setup "migrate copies every object with its content type and prints counts only"
write_s3_stub
migrate_env
seed_json "$T/src.json" "{\"objects\": {\"a.txt\": {\"body\": \"$(printf 'hello' | base64 -w0)\", \"content_type\": \"text/plain\", \"content_disposition\": \"attachment; filename=\\\"a.txt\\\"\"}, $(obj "dir/b.bin" "bindata" "application/octet-stream")}}"
seed_json "$T/dst.json" '{"objects": {}}'
start_s3_stubs "$T/src.json" "$T/dst.json"
run_migrate
expect_rc 0
out_has "total=2 copied=2 skipped=0 failed=0"
out_lacks "a.txt"
out_lacks "dir/b.bin"
out_lacks "hello"
out_lacks "$R2_SECRET"
out_lacks "$APP_SECRET"
[ "$(dst_get "a.txt" "$T/ct1" "$T/disp1")" = hello ] || fail "a.txt body wrong at the destination"
[ "$(cat "$T/ct1")" = "text/plain" ] || fail "a.txt content type wrong: $(cat "$T/ct1")"
[ "$(cat "$T/disp1")" = 'attachment; filename="a.txt"' ] || fail "a.txt content disposition wrong: $(cat "$T/disp1")"
[ "$(dst_get "dir/b.bin" "$T/ct2")" = bindata ] || fail "dir/b.bin body wrong at the destination"
[ "$(cat "$T/ct2")" = "application/octet-stream" ] || fail "dir/b.bin content type wrong"
teardown

setup "migrate skips an object already present with the same size"
write_s3_stub
migrate_env
seed_json "$T/src.json" "{\"objects\": {$(obj "a.txt" "hello" "text/plain"), $(obj "b.txt" "newbody" "text/plain")}}"
seed_json "$T/dst.json" "{\"objects\": {$(obj "a.txt" "HELLO" "text/plain")}}"
start_s3_stubs "$T/src.json" "$T/dst.json"
run_migrate
expect_rc 0
out_has "total=2 copied=1 skipped=1 failed=0"
[ "$(dst_get "a.txt" "$T/ct1")" = HELLO ] || fail "same-size object was overwritten instead of skipped"
[ "$(dst_get "b.txt" "$T/ct2")" = newbody ] || fail "b.txt was not copied"
teardown

setup "migrate exits non-zero and prints counts only when a PUT fails"
write_s3_stub
migrate_env
seed_json "$T/src.json" "{\"objects\": {$(obj "a.txt" "hello" "text/plain")}}"
seed_json "$T/dst.json" '{"objects": {}, "fail_put": "a.txt"}'
start_s3_stubs "$T/src.json" "$T/dst.json"
run_migrate
expect_rc_nonzero
out_has "total=1 copied=0 skipped=0 failed=1"
out_has "phase=dest-put HTTP 500"
out_lacks "a.txt"
teardown

setup "migrate rerun after a failed PUT copies only what is missing"
write_s3_stub
migrate_env
seed_json "$T/src.json" "{\"objects\": {$(obj "a.txt" "hello" "text/plain"), $(obj "b.txt" "newbody" "text/plain")}}"
seed_json "$T/dst.json" '{"objects": {}, "fail_put": "a.txt"}'
start_s3_stubs "$T/src.json" "$T/dst.json"
run_migrate
expect_rc_nonzero
out_has "total=2 copied=1 skipped=0 failed=1"
stop_s3_stubs
rm -f "$T/src.port" "$T/dst.port"
seed_json "$T/dst.json" "{\"objects\": {$(obj "b.txt" "newbody" "text/plain")}}"
start_s3_stubs "$T/src.json" "$T/dst.json"
# Second run takes the destination from R2_S3_ENDPOINT alone (no ACHILLES_MIGRATE_* name).
ACHILLES_MIGRATE_SRC_ENDPOINT="http://127.0.0.1:${SRC_PORT}" \
  R2_S3_ENDPOINT="http://127.0.0.1:${DST_PORT}" \
  ACHILLES_MIGRATE_SRC_BUCKET=achilles-staging \
  ACHILLES_MIGRATE_DEST_BUCKET=achilles \
  bash "$BIN/migrate-s3.sh" "$T/r2.keys" >"$T/out" 2>&1
echo $? >"$T/rc"
expect_rc 0
out_has "total=2 copied=1 skipped=1 failed=0"
[ "$(dst_get "a.txt" "$T/ct1")" = hello ] || fail "a.txt was not copied on the rerun"
teardown

setup "migrate aborts on a destination 403 before downloading anything"
write_s3_stub
migrate_env
seed_json "$T/src.json" "{\"objects\": {$(obj "a.txt" "hello" "text/plain")}}"
seed_json "$T/dst.json" '{"objects": {}, "forbid": True}'
start_s3_stubs "$T/src.json" "$T/dst.json"
run_migrate
expect_rc_nonzero
out_has "phase=dest-preflight HTTP 403"
out_has "total=0 copied=0 skipped=0 failed=1"
out_lacks "a.txt"
teardown

setup "migrate refuses a group-readable keys file"
write_s3_stub
migrate_env
chmod 640 "$T/r2.keys"
SRC_PORT=1 DST_PORT=1 run_migrate
expect_rc_nonzero
out_has "owner-only"
teardown

setup "migrate refuses after the switch to external S3"
write_s3_stub
keys_file 600
external_env ""
run_real migrate-s3.sh "$T/r2.keys"
expect_rc_nonzero
out_has "already points at external S3"
teardown

# --- deploy.sh --reconcile and rollback guard ------------------------------------------------

reconcile_stub() {
  cat >"$T/stubbin/docker" <<'EOS'
#!/usr/bin/env bash
printf '%s\n' "docker $*" >>"$FAKE_DIR/docker-argv"
case " $* " in
  *"service=livekit"*) [ -f "$FAKE_DIR/livekit-running" ] && echo fake-livekit ;;
  *"State.Running"*) printf 'true healthy\n' ;;
  *" ps -q caddy "*) echo fake-caddy ;;
  *" ps -q server "*) echo fake-server ;;
  *" ps -q egress "*) echo fake-egress ;;
  *" inspect "*)
    # Egress answers from egress.yaml (what the binary reads), the server from staging.env.
    cid="${*: -1}"
    ep=""
    if [ "$cid" = "fake-egress" ] && [ -r "${ACHILLES_STAGING_ETC:-/etc/achilles-staging}/egress.yaml" ]; then
      ep="$(jq -r '.storage.s3.endpoint // ""' "${ACHILLES_STAGING_ETC:-/etc/achilles-staging}/egress.yaml" 2>/dev/null)"
    fi
    if [ -z "$ep" ]; then ep="${STUB_INSPECT_ENDPOINT:-}"; fi
    if [ -z "$ep" ]; then
      ep="$(sed -n 's/^ACHILLES_S3_ENDPOINT=//p' "${ACHILLES_STAGING_ETC:-/etc/achilles-staging}/staging.env" | head -n1)"
      ep="${ep:-http://seaweedfs:8333}"
    fi
    printf 'ACHILLES_S3_ENDPOINT=%s\n' "${ep%/}"
    ;;
  *" cp "*) last="${*: -1}"; mkdir -p "$(dirname "$last")"; printf 'FAKECERT\n' >"$last" ;;
esac
exit 0
EOS
  cat >"$T/stubbin/curl" <<'EOS'
#!/usr/bin/env bash
case "${*: -1}" in
  */ready) printf '{"status":"ok"}' ;;
  *) printf '<!doctype html><html><body><div id="root"></div></body></html>' ;;
esac
exit 0
EOS
  chmod +x "$T/stubbin/docker" "$T/stubbin/curl"
  : >"$FAKE_DIR/docker-argv"
}
run_reconcile() {
  PATH="$T/stubbin:$PATH" ACHILLES_PROBE_TIMEOUT_SECONDS=4 \
    bash "$BIN/deploy.sh" --reconcile >"$T/out" 2>&1
  echo $? >"$T/rc"
}
egress_env_lines() {
  printf 'ACHILLES_EGRESS_S3_ACCESS_KEY_ID=%s\nACHILLES_EGRESS_S3_SECRET_ACCESS_KEY=%s\n' \
    "$APP_KEY_ID" "$APP_SECRET" >>"$T/etc/staging.env"
}
egress_yaml_fixture() { # $1 = endpoint the rendered egress.yaml carries
  jq -n --arg ep "$1" --arg key "$APP_KEY_ID" \
    '{storage: {s3: {endpoint: $ep, access_key: $key}}}' >"$T/etc/egress.yaml"
}

setup "switch to external and back: reconcile applies both modes, back restores the SeaweedFS profile"
reconcile_stub
cat >>"$T/etc/staging.env" <<EOF
ACHILLES_S3_BUCKET=achilles-staging
ACHILLES_S3_REGION=us-east-1
ACHILLES_S3_PUBLIC_ENDPOINT=https://192.168.18.171:8444
ACHILLES_S3_ACCESS_KEY_ID=${APP_KEY_ID}
ACHILLES_S3_SECRET_ACCESS_KEY=${APP_SECRET}
ACHILLES_WEB_ORIGIN=https://192.168.18.171:8443
EOF
keys_file 600
export R2_S3_ENDPOINT="$R2_ENDPOINT"
run_real use-external-s3.sh "$T/r2.keys"
expect_rc 0
[ -f "$T/etc/staging.env.pre-external" ] || fail "no pre-external backup taken at the switch"
: >"$FAKE_DIR/docker-argv"
run_reconcile
expect_rc 0
argv_lacks "--profile seaweedfs"
out_has "verified"
cp "$T/etc/staging.env.pre-external" "$T/etc/staging.env"
: >"$FAKE_DIR/docker-argv"
run_reconcile
expect_rc 0
argv_has "--profile seaweedfs"
out_has "ACHILLES_S3_ENDPOINT=http://seaweedfs:8333 verified"
teardown

setup "reconcile fails when the running server holds a stale endpoint"
reconcile_stub
external_env ""
STUB_INSPECT_ENDPOINT="http://seaweedfs:8333" run_reconcile
expect_rc_nonzero
out_has "does not hold ACHILLES_S3_ENDPOINT"
teardown

setup "reconcile recreates egress so rotated keys rendered into egress.yaml reload"
reconcile_stub
external_env "ACHILLES_LIVEKIT_EGRESS_ENABLED=true"
egress_env_lines
egress_yaml_fixture "$R2_ENDPOINT"
run_reconcile
expect_rc 0
argv_has "--force-recreate --no-deps egress"
teardown

setup "reconcile fails when egress.yaml still points at SeaweedFS, without printing values"
reconcile_stub
external_env "ACHILLES_LIVEKIT_EGRESS_ENABLED=true"
egress_env_lines
egress_yaml_fixture "http://seaweedfs:8333"
run_reconcile
expect_rc_nonzero
out_has "does not match staging.env"
out_has "run install.sh"
out_lacks "$APP_KEY_ID"
out_lacks "$APP_SECRET"
teardown

setup "reconcile exits 75 and applies nothing while a media session is live"
reconcile_stub
external_env "ACHILLES_LIVEKIT_EGRESS_ENABLED=true"
egress_env_lines
egress_yaml_fixture "$R2_ENDPOINT"
: >"$FAKE_DIR/livekit-running"
run_reconcile
expect_rc 75
out_has "reconcile deferred"
grep -qF "up -d" "$FAKE_DIR/docker-argv" && fail "deferred reconcile applied changes: $(cat "$FAKE_DIR/docker-argv")"
teardown

setup "timer tick at the deployed sha with today's local staging.env changes nothing"
SHA40="cccccccccccccccccccccccccccccccccccccccc"
printf '%s\n' "$SHA40" >"$T/home/state/current-sha"
printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$SHA40" >"$T/home/state/release.env"
printf '%s\n' "$SHA40" >"$FAKE_DIR/revision"
run deploy.sh
expect_rc 0
grep -q "^rm " "$FAKE_DIR/log" && fail "the tick removed containers: $(cat "$FAKE_DIR/log")"
grep -q "migrate" "$FAKE_DIR/log" && fail "the tick ran migrate"
grep -q "down" "$FAKE_DIR/log" && fail "the tick took the stack down"
teardown

setup "rollback refuses while external S3 is on and the target has no seaweedfs profile"
external_env ""
printf 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n' >"$T/home/state/current-sha"
printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' >"$T/home/state/previous-sha"
printf 'ACHILLES_IMAGE_TAG=sha-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n' >"$T/home/state/release.env"
printf 'services:\n  livekit:\n' >"$FAKE_DIR/show-compose.yaml"
run rollback.sh
expect_rc_nonzero
out_has "while external S3 is on"
grep -q "^up " "$FAKE_DIR/log" && fail "rollback brought the stack up after refusing: $(cat "$FAKE_DIR/log")"
[ "$(cat "$T/home/state/current-sha")" = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" ] \
  || fail "current-sha changed although rollback refused"
teardown

setup "rollback proceeds while external S3 is on and the target has the seaweedfs profile"
external_env ""
printf 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n' >"$T/home/state/current-sha"
printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' >"$T/home/state/previous-sha"
printf 'ACHILLES_IMAGE_TAG=sha-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n' >"$T/home/state/release.env"
printf 'services:\n  seaweedfs:\n    profiles: [seaweedfs]\n  livekit:\n' >"$FAKE_DIR/show-compose.yaml"
run rollback.sh
expect_rc 0
grep -q "^up " "$FAKE_DIR/log" || fail "rollback never brought the stack up: $(cat "$FAKE_DIR/log")"
teardown

# --- web app: uploads and downloads follow the URL the server returns -------------------------

setup "web blob upload and download use the server-returned presigned URL verbatim"
blobs_ts="$REPO_ROOT/apps/web/src/api/clients/blobs.ts"
grep -qF "external(upload.url" "$blobs_ts" \
  || fail "putUploadedBytes does not PUT to upload.url in $blobs_ts"
grep -qF "putUploadedBytes(external, created.upload," "$blobs_ts" \
  || fail "uploadFile does not PUT to created.upload in $blobs_ts"
grep -qF "external(url" "$blobs_ts" \
  || fail "fetchDownload does not GET the server-given url in $blobs_ts"
grep -qE "ACHILLES_S3|8444|seaweedfs" "$blobs_ts" \
  && fail "the web client names an S3 endpoint; the server must stay the only source"
teardown

echo "external_s3_test: $passed passed, $skipped skipped, $failures failed"
[ "$failures" -eq 0 ]


