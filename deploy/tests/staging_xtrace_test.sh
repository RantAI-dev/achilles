#!/usr/bin/env bash
# Acceptance tests for W4-14: the staging scripts keep secrets out of `bash -x` traces and read
# staging.env through lib.sh's env_get. Each case runs one script with xtrace on, under the
# protected fake docker, curl, id, ufw and friends (deploy/staging/tests/fakebin/fake, used read-only),
# against a staging.env and a keys file that hold known fake secrets. A case passes only when no secret
# reaches stdout, stderr or the fake's logs, and when the run got past the secret reads, so an absent
# secret proves something. No network, no ssh, no root. The two local checks that read the same secrets
# (deploy/local/tests/s3_content_disposition_check.sh and deploy_media_gap_check.sh) run here as well,
# each as far as its first Docker call, with docker stubbed to fail.
#
#   deploy/tests/staging_xtrace_test.sh        exit 0 when every case passes
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../.." && pwd)"
BIN="$REPO_ROOT/deploy/staging/bin"
FAKE="$REPO_ROOT/deploy/staging/tests/fakebin/fake"
REAL_JQ="$(command -v jq)"
REAL_INSTALL="$(command -v install)"
REAL_GIT="$(command -v git)"
REAL_OPENSSL="$(command -v openssl)"
SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

# Fake secrets: long and unique, so a match cannot be a coincidence.
PG_PASS="FAKEPG-xt-0d1c6a7e"
S3_KEY="FAKES3KEY-xt-3a9f"
S3_SECRET="FAKES3SECRET-xt-7f3a9c0e5b1d"
LK_KEY="APIFAKELK-xt-44e1"
LK_SECRET="FAKELKSECRET-xt-4d8e2a9b"
VK_PASS="FAKEVALKEY-xt-91c0b7"
EG_KEY="FAKEEGKEY-xt-55aa"
EG_SECRET="FAKEEGSECRET-xt-77bb13"
R2_KEY="FAKER2KEY-xt-11ee"
R2_SECRET="FAKER2SECRET-xt-22ff9d"
BKUP_KEY="FAKEBKUPKEY-xt-33aa"
BKUP_SECRET="FAKEBKUPSECRET-xt-88cc11"
INVITE_TOKEN="FAKETOKEN-xt-9b2e4c"

failures=0; passed=0; case_name=""; case_ok=1
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }
# The protected fake must come out of this run byte for byte as it went in.
FAKE_SHA="$(sha256sum <"$FAKE")"

# Writes a stub under a fakebin name. The name may be a symlink to the protected fake, so it is
# removed first: a plain redirect would follow the link and rewrite the fake.
stub() {
  rm -f "$T/fakebin/$1"
  cat >"$T/fakebin/$1"
  chmod +x "$T/fakebin/$1"
}

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_OBJECT_LOCK="$T/object-lock" ACHILLES_STAGING_LOCK_WAIT_SECONDS=2
  export ACHILLES_SYSTEMD_DIR="$T/systemd" ACHILLES_LIVEKIT_TWIRP_URL="http://127.0.0.1:9"
  export FAKE_REAL_JQ="$REAL_JQ" FAKE_REAL_INSTALL="$REAL_INSTALL"
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/backups" "$T/systemd" \
    "$T/home/repo/.git" "$T/home/repo/deploy/staging" "$T/home/state"
  : >"$FAKE_DIR/log"
  : >"$T/home/repo/deploy/staging/compose.yaml"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$SHA" >"$T/home/state/release.env"
  # git is faked too, so a repo that is not there is never cloned from the network. id is a stub
  # of its own: the protected fake has no id branch, and install.sh and use-external-s3.sh ask for
  # the uid.
  for n in docker curl iptables ip ufw systemctl chown jq install git; do
    ln -s "$FAKE" "$T/fakebin/$n"
  done
  stub id <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi
EOF
  write_env full
}
teardown() {
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}

# write_env full: every name the stack reads, with Egress on. write_env installed: a VM from before
# LiveKit, so install.sh must generate the LiveKit values itself.
write_env() {
  {
    printf 'POSTGRES_PASSWORD=%s\n' "$PG_PASS"
    printf 'ACHILLES_S3_ACCESS_KEY_ID=%s\nACHILLES_S3_SECRET_ACCESS_KEY=%s\n' "$S3_KEY" "$S3_SECRET"
    printf 'ACHILLES_S3_BUCKET=achilles-staging\nACHILLES_S3_REGION=us-east-1\n'
    printf 'ACHILLES_STAGING_HOST=10.9.8.7\nACHILLES_APP_PORT=8443\nACHILLES_S3_PORT=8444\n'
    printf 'ACHILLES_WEB_ORIGIN=https://10.9.8.7:8443\nACHILLES_S3_PUBLIC_ENDPOINT=https://10.9.8.7:8444\n'
    printf 'ACHILLES_LAN_CIDR=10.9.8.0/24\nACHILLES_LAN_IFACE=eth0\nACHILLES_SEAWEEDFS_UID=10002\n'
    if [ "$1" = full ]; then
      printf 'ACHILLES_LIVEKIT_EGRESS_ENABLED=true\n'
      printf 'ACHILLES_LIVEKIT_API_KEY=%s\nACHILLES_LIVEKIT_API_SECRET=%s\nACHILLES_LIVEKIT_UID=10003\n' \
        "$LK_KEY" "$LK_SECRET"
      printf 'ACHILLES_VALKEY_PASSWORD=%s\nACHILLES_VALKEY_UID=10004\n' "$VK_PASS"
      printf 'ACHILLES_EGRESS_S3_ACCESS_KEY_ID=%s\nACHILLES_EGRESS_S3_SECRET_ACCESS_KEY=%s\n' "$EG_KEY" "$EG_SECRET"
      printf 'ACHILLES_EGRESS_UID=1001\n'
    fi
  } >"$T/etc/staging.env"
  chmod 600 "$T/etc/staging.env"
}

# The R2 keys file that migrate-s3.sh and use-external-s3.sh read. Owner-only, as they require.
write_keys() {
  printf 'R2_ACCESS_KEY_ID=%s\nR2_SECRET_ACCESS_KEY=%s\n' "$R2_KEY" "$R2_SECRET" >"$T/keys"
  chmod 600 "$T/keys"
}

# Runs a command with the fakes first on PATH. stdout and stderr go to separate files, because the
# xtrace lines are on stderr.
run_cmd() {
  PATH="$T/fakebin:$PATH" timeout 120 "$@" >"$T/out" 2>"$T/err"
  echo $? >"$T/rc"
}

# Every file a secret could reach: stdout, stderr and each fake's log (the argv the fakes record).
absent() {
  local label="$1" value="$2" f
  [ -n "$value" ] || return 0
  for f in "$T/out" "$T/err" "$FAKE_DIR"/*; do
    [ -f "$f" ] || continue
    grep -qF -- "$value" "$f" && fail "$label reached ${f#"$T"/}"
  done
  return 0
}

# Every fixed fake secret, plus every secret-named value that staging.env holds after the run.
# install.sh and use-external-s3.sh write values into the file, so the file is read after the run.
secrets_absent() {
  local line key
  absent "S3 secret" "$S3_SECRET"; absent "S3 access key" "$S3_KEY"
  absent "LiveKit API secret" "$LK_SECRET"; absent "LiveKit API key" "$LK_KEY"
  absent "Valkey password" "$VK_PASS"; absent "Egress secret" "$EG_SECRET"
  absent "R2 secret" "$R2_SECRET"; absent "R2 key" "$R2_KEY"
  absent "backup S3 secret" "$BKUP_SECRET"; absent "backup S3 access key" "$BKUP_KEY"
  absent "invite token" "$INVITE_TOKEN"
  while IFS= read -r line; do
    key="${line%%=*}"
    case "$key" in
      *SECRET*|*PASSWORD*|*ACCESS_KEY*|*API_KEY*) absent "$key" "${line#*=}" ;;
    esac
  done <"$T/etc/staging.env"
}

# Xtrace was on, so an absent secret proves something: the run left trace lines on stderr.
traced() { grep -q '^+' "$T/err" || fail "no xtrace lines on stderr; the run was not traced: $(tail -n 3 "$T/err")"; }
# The run got past the secret reads: a non-secret call or assignment after them is on the trace.
reached() { grep -Eq "$1" "$T/err" || fail "the run did not reach '$1' on the trace: $(tail -n 3 "$T/err")"; }

# --- smoke-s3.sh -------------------------------------------------------------------------------

setup "smoke-s3 keeps the S3 secret out of the trace"
run_cmd bash -x "$BIN/smoke-s3.sh"
traced; reached '^\++ stg_compose( |$)'; secrets_absent
teardown

# --- smoke-livekit.sh --------------------------------------------------------------------------

setup "smoke-livekit keeps the LiveKit secret out of the trace"
run_cmd bash -x "$BIN/smoke-livekit.sh"
traced; reached '^\++ stg_compose( |$)'; secrets_absent
teardown

setup "smoke-livekit treats a quoted empty LiveKit secret as unset"
sed -i 's/^ACHILLES_LIVEKIT_API_SECRET=.*/ACHILLES_LIVEKIT_API_SECRET=""/' "$T/etc/staging.env"
run_cmd bash "$BIN/smoke-livekit.sh"
[ "$(cat "$T/rc")" != 0 ] || fail "exit 0; a quoted empty secret must stop the probe"
grep -qF 'ACHILLES_LIVEKIT_API_SECRET is unset' "$T/out" "$T/err" \
  || fail "no 'is unset' message for the quoted empty secret: $(tail -n 2 "$T/err")"
teardown

# --- migrate-s3.sh -----------------------------------------------------------------------------

setup "migrate-s3 keeps both S3 secrets out of the trace"
write_keys
run_cmd env ACHILLES_MIGRATE_SRC_ENDPOINT=http://127.0.0.1:9 R2_S3_ENDPOINT=http://127.0.0.1:9 \
  bash -x "$BIN/migrate-s3.sh" "$T/keys"
traced; reached '^\+ dest_endpoint='; secrets_absent
teardown

# --- use-external-s3.sh ------------------------------------------------------------------------

setup "use-external-s3 keeps the R2 secret out of the trace"
write_keys
run_cmd env R2_S3_ENDPOINT=https://r2.example.test bash -x "$BIN/use-external-s3.sh" "$T/keys"
traced; reached '^\+ endpoint='; secrets_absent
teardown

# --- install.sh --------------------------------------------------------------------------------

setup "install re-run keeps every stored secret out of the trace"
run_cmd bash -x "$BIN/install.sh"
traced; reached '^\++ ensure_env_defaults( |$)'; secrets_absent
teardown

setup "install generates the LiveKit values on a pre-LiveKit VM without tracing them"
write_env installed
run_cmd bash -x "$BIN/install.sh"
traced; reached '^\++ ensure_env_defaults( |$)'
grep -q '^ACHILLES_LIVEKIT_API_SECRET=' "$T/etc/staging.env" || fail "install did not generate the LiveKit secret"
secrets_absent
teardown

setup "install in external S3 mode keeps the S3 secret out of the trace"
printf 'ACHILLES_S3_ENDPOINT=https://r2.example.test\n' >>"$T/etc/staging.env"
run_cmd bash -x "$BIN/install.sh"
traced; reached '^\++ ensure_env_defaults( |$)'; secrets_absent
teardown

# --- lib.sh env_get: the value itself must not reach the trace -----------------------------------

setup "env_get keeps its value out of the trace"
# shellcheck disable=SC2016 # $1 and $2 are expanded by the bash -c child, so the single quotes are intended
run_cmd bash -x -c '. "$1/lib.sh"; (env_get ACHILLES_S3_SECRET_ACCESS_KEY >"$2"); printf done' _ "$BIN" "$T/got"
traced; reached 'printf done'
grep -qF -- "$S3_SECRET" "$T/err" && fail "env_get value reached the trace on stderr"
[ "$(cat "$T/got")" = "$S3_SECRET" ] || fail "env_get returned the wrong value"
secrets_absent
teardown

# --- lib.sh curl_s3_auth: one copy for the measure script and the gap check --------------------

setup "curl_s3_auth escapes the S3 pair and keeps it out of the trace"
# shellcheck disable=SC2016 # $1 is expanded by the bash -c child, so the single quotes are intended
run_cmd env S3_ACCESS_KEY_ID='ak"1\2' S3_SECRET_ACCESS_KEY="$S3_SECRET" \
  bash -x -c '. "$1"; curl_s3_auth' _ "$BIN/lib.sh"
traced
want='user = "ak\"1\\2:'"$S3_SECRET"'"'
[ "$(cat "$T/out")" = "$want" ] || fail "curl_s3_auth printed '$(cat "$T/out")', expected '$want'"
grep -qF -- "$S3_SECRET" "$T/err" && fail "the S3 secret reached the trace on stderr"
grep -qF -- 'ak"1' "$T/err" && fail "the S3 access key reached the trace on stderr"
teardown

# --- deploy.sh --reconcile ---------------------------------------------------------------------

setup "reconcile keeps the Egress key out of the trace"
# The fake docker cannot answer the server's environment, so this case answers the calls
# reconcile makes itself. The real jq stays on PATH, and curl answers the readiness probe and the
# LiveKit lists without a network.
rm -f "$T/fakebin/jq"
stub docker <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *" cp "*) printf 'CA\n' >"${*: -1}" ;;
  *" ps -q"*) echo server-cid ;;
  *"Config.Env"*) printf 'ACHILLES_S3_ENDPOINT=http://seaweedfs:8333\n' ;;
  *"State"*) echo "true healthy" ;;
esac
exit 0
EOF
stub curl <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"/ready"*) echo '{"status":"ok"}' ;;
  *ListRooms*) echo '{"rooms":[]}' ;;
  *ListEgress*) echo '{"items":[]}' ;;
  *) echo '<div id="root"></div>' ;;
esac
exit 0
EOF
run_cmd bash -x "$BIN/deploy.sh" --reconcile
traced; reached '^\++ verify_egress_yaml( |$)'; secrets_absent
teardown

# --- media.sh (sourced by deploy, rollback and install) ----------------------------------------

setup "live media sessions keep the LiveKit JWT out of the trace"
stub docker <<'EOF'
#!/usr/bin/env bash
case "$1" in
  ps) echo livekit-cid ;;
  inspect) echo "true healthy" ;;
esac
exit 0
EOF
# LiveKit answers only a request that carries a Bearer JWT: 2 rooms and 1 active egress make 3.
stub curl <<'EOF'
#!/usr/bin/env bash
cfg="$(cat)"
case "$cfg" in *'Authorization: Bearer eyJ'*) ;; *) exit 22 ;; esac
case "${!#}" in
  *RoomService/ListRooms) printf '{"rooms":[{"num_participants":2}]}\n' ;;
  *Egress/ListEgress) printf '{"items":[{"status":"EGRESS_ACTIVE"}]}\n' ;;
  *) exit 22 ;;
esac
exit 0
EOF
# shellcheck disable=SC2016 # $1 is expanded by the bash -c child, so the single quotes are intended
run_cmd bash -x -c '. "$1/lib.sh"; . "$1/media.sh"; stg_live_media_sessions' _ "$BIN"
traced; reached '^\++ stg_live_media_sessions( |$)'; secrets_absent
grep -qE 'eyJ[A-Za-z0-9_-]{8,}' "$T/out" "$T/err" && fail "a LiveKit JWT reached the output or the trace"
[ "$(cat "$T/out")" = 3 ] || fail "live media sessions: expected 3, got '$(cat "$T/out")'"
teardown

# --- deploy/local/init-s3.sh (POSIX sh) --------------------------------------------------------

setup "local init-s3 keeps the S3 secret out of the trace"
run_cmd env S3_ENDPOINT=http://127.0.0.1:9 ACHILLES_S3_ACCESS_KEY_ID="$S3_KEY" \
  ACHILLES_S3_SECRET_ACCESS_KEY="$S3_SECRET" sh -x "$REPO_ROOT/deploy/local/init-s3.sh"
traced; reached '^\++ curl_auth_config( |$)'; reached '^\++ curl -sS '; secrets_absent
teardown

# --- invite-links.sh (prints the unused links by design: stdout may carry them, the trace may not) --

setup "invite-links keeps the invite token out of the trace"
printf '{"ts":"2026-12-15T10:00:00.000Z","level":"info","msg":"mail delivered to log","mail_kind":"invite","link":"https://10.9.8.7:8443/invite/%s"}\n' \
  "$INVITE_TOKEN" >"$T/home/state/mail-links.log"
run_cmd bash -x "$BIN/invite-links.sh"
traced
grep -qF -- "$INVITE_TOKEN" "$T/err" && fail "the invite token reached the trace on stderr"
teardown

# --- firewall.sh: env_get treats a quoted empty value as unset ---------------------------------

setup "firewall treats a quoted empty LAN CIDR as unset"
sed -i 's/^ACHILLES_LAN_CIDR=.*/ACHILLES_LAN_CIDR=""/' "$T/etc/staging.env"
run_cmd bash "$BIN/firewall.sh" --print
[ "$(cat "$T/rc")" != 0 ] || fail "exit 0; a quoted empty CIDR must stop the firewall step"
grep -qF 'ACHILLES_LAN_CIDR is unset' "$T/out" "$T/err" \
  || fail "no 'is unset' message for the quoted empty CIDR: $(tail -n 2 "$T/err")"
teardown

# --- object-backup.sh --------------------------------------------------------------------------

setup "object-backup keeps the S3 credentials out of the trace"
printf 'ACHILLES_S3_ENDPOINT=https://r2.example.test\n' >>"$T/etc/staging.env"
printf 'ACHILLES_BACKUP_S3_ENDPOINT=http://127.0.0.1:9\nACHILLES_BACKUP_S3_BUCKET=achilles-backup\nACHILLES_BACKUP_S3_REGION=auto\nACHILLES_BACKUP_S3_ACCESS_KEY_ID=%s\nACHILLES_BACKUP_S3_SECRET_ACCESS_KEY=%s\n' \
  "$BKUP_KEY" "$BKUP_SECRET" >>"$T/etc/staging.env"
run_cmd bash -x "$BIN/object-backup.sh"
traced; reached '^\+ set -e$'; secrets_absent
teardown

# --- local checks: each runs as far as its first Docker call, with docker stubbed to fail ---------
# They sit here because they read the same secrets the same way. Neither is named *_test.sh, so the
# gate does not run it: these two cases are the only gate coverage of their secret reads.

setup "local S3 check keeps the S3 secret out of the trace"
stub docker <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
run_cmd env ACHILLES_S3_ACCESS_KEY_ID="$S3_KEY" ACHILLES_S3_SECRET_ACCESS_KEY="$S3_SECRET" \
  bash -x "$REPO_ROOT/deploy/local/tests/s3_content_disposition_check.sh"
traced; reached '^\+ docker run --rm -e ACHILLES_STAGING_HOST='; secrets_absent
teardown

# The check's error-log step runs after a full SeaweedFS and Caddy stack, so the case cuts that step out
# of the check and runs it with the fake access key and a stub docker that prints a log line. The
# step's own greps decide problems; the case looks only at the trace and at the step's reach.
setup "local S3 check's error-log step keeps the S3 access key out of the trace"
mkdir -p "$T/work"
stub docker <<'EOF'
#!/usr/bin/env bash
echo '{"level":"error","logger":"http.log.error","msg":"upstream unreachable"}'
exit 0
EOF
# The key is assigned with xtrace off, or the harness's own assignment would put it on the trace.
# shellcheck disable=SC2016 # $1 is the check, $2 and $3 are expanded by the bash -c child, so the single quotes are intended
run_cmd env bash -x -c '. "$4"; { set +x; } 2>/dev/null; access_key="$3"; set -x; caddy_name=c; tmpdir="$2"; log_sigs=(); problems=""; finish_check() { :; }; eval "$(sed -n "/^docker logs .*caddy-log\.txt\" 2>&1\$/,/^finish_check .error log keeps/p" "$1")"' \
  _ "$REPO_ROOT/deploy/local/tests/s3_content_disposition_check.sh" "$T/work" "$S3_KEY" "$BIN/lib.sh"
traced; reached "^\\++ docker logs c"; reached "^\\++ grep -q .http"; secrets_absent
teardown

setup "local media gap check keeps the generated secrets out of the trace"
GENERATED="$T/generated"
export OSSL_REAL="$REAL_OPENSSL" OSSL_LOG="$GENERATED"
stub docker <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
# The check writes its config with jq and commits with git; the protected fakes answer neither.
rm -f "$T/fakebin/jq"
stub git <<EOF
#!/usr/bin/env bash
exec "$REAL_GIT" "\$@"
EOF
# Records every value it prints, so the case can look for each one in the output.
stub openssl <<'EOF'
#!/usr/bin/env bash
v="$("$OSSL_REAL" "$@")" || exit $?
printf '%s\n' "$v" >>"$OSSL_LOG"
printf '%s\n' "$v"
EOF
# The check's tool loop needs ffmpeg before its first secret, and a bare host may lack it. The case
# stops at its first Docker call, before the check's only ffmpeg use (the S3 download), so the stub
# fails loudly if that ever changes.
stub ffmpeg <<'EOF'
#!/usr/bin/env bash
echo 'ffmpeg stub: the gap-check case must stop before its first ffmpeg call' >&2
exit 1
EOF
run_cmd bash -x "$REPO_ROOT/deploy/local/tests/deploy_media_gap_check.sh"
traced; reached '^\+ build_dummy_images$'
[ -s "$GENERATED" ] || fail "the check generated no secrets: setup did not run"
while IFS= read -r v; do [ -n "$v" ] && absent "generated secret" "$v"; done <"$GENERATED"
secrets_absent
teardown

# The check's S3 download runs after the stack is up, so the case reaches it through its own text: the
# download helper is cut out of the check and run with fake keys, and curl_s3_auth comes from lib.sh.
setup "local media gap check's S3 download keeps the S3 secret out of the trace"
mkdir -p "$T/work"
stub curl <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
exit 0
EOF
stub ffmpeg <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
# shellcheck disable=SC2016 # $1 and $2 are expanded by the bash -c child, so the single quotes are intended
run_cmd env S3_ACCESS_KEY_ID="$S3_KEY" S3_SECRET_ACCESS_KEY="$S3_SECRET" S3_REGION=us-east-1 S3_PORT=9 S3_BUCKET=achilles-staging \
  bash -x -c '. "$3"; eval "$(sed -n -e "/^download_and_silencedetect() {/,/^}/p" "$1")"; download_and_silencedetect egress/gap-check/happy.mp4 "$2/happy.mp4" "$2/silence.txt"' \
  _ "$REPO_ROOT/deploy/local/tests/deploy_media_gap_check.sh" "$T/work" "$BIN/lib.sh"
traced; reached '^\+ curl_s3_auth'; secrets_absent
teardown

# The check's room wait signs a LiveKit JWT and sends it in an Authorization header. The case cuts
# room_has_participant out of the check and runs it with the fake LiveKit keys; the curl stub answers
# only a request that carries a Bearer JWT, and one room with a participant.
setup "local media gap check's room lookup keeps the LiveKit JWT out of the trace"
stub curl <<'EOF'
#!/usr/bin/env bash
cfg="$(cat)"
case "$cfg" in *'Authorization: Bearer eyJ'*) ;; *) exit 22 ;; esac
printf '{"rooms":[{"name":"gap-room","num_participants":1}]}\n'
EOF
# shellcheck disable=SC2016 # $1 to $4 are expanded by the bash -c child, so the single quotes are intended
run_cmd env LIVEKIT_API_KEY="$LK_KEY" LIVEKIT_API_SECRET="$LK_SECRET" \
  bash -x -c '. "$3"; HELPER_PY="$4"; eval "$(sed -n -e "/^room_has_participant() {/,/^}/p" -e "/^room_lists_participant() {/,/^}/p" "$1")"; room_has_participant "$2" gap-room' \
  _ "$REPO_ROOT/deploy/local/tests/deploy_media_gap_check.sh" http://127.0.0.1:9 "$BIN/lib.sh" "$REPO_ROOT/deploy/lib/measure_recording.py"
traced; reached '^\+ room_has_participant'; secrets_absent
[ "$(cat "$T/rc")" = 0 ] || fail "the room lookup did not find the participant: $(tail -n 2 "$T/err")"
grep -qE 'eyJ[A-Za-z0-9_-]{8,}' "$T/out" "$T/err" && fail "a LiveKit JWT reached stdout or stderr"
teardown

if [ "$(sha256sum <"$FAKE")" != "$FAKE_SHA" ]; then
  echo "FAIL the protected fake changed during the run: $FAKE"
  failures=$((failures + 1))
fi
echo "staging_xtrace_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
