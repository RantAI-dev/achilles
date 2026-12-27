#!/usr/bin/env bash
# Acceptance tests for media-aware staging deploys, edge reload, and Caddyfile validation.
# Runs against tests/fakebin/fake without Docker or root; static checks inspect the real repo.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
STG_DIR="$(cd "$here/.." && pwd)"
BIN="$STG_DIR/bin"
REAL_GREP="$(command -v grep)"
REAL_DATE="$(command -v date)"
REAL_SED="$(command -v sed)"
REAL_AWK="$(command -v awk)"
REAL_CAT="$(command -v cat)"
REAL_MV="$(command -v mv)"
REAL_INSTALL="$(command -v install)"
REAL_JQ="$(command -v jq)"
REAL_PYTHON3="$(command -v python3)"
A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
C=cccccccccccccccccccccccccccccccccccccccc
D=dddddddddddddddddddddddddddddddddddddddd

failures=0; passed=0; case_name=""
fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }

setup() {
  case_name="$1"; case_ok=1
  T="$(mktemp -d)"
  export FAKE_DIR="$T/fake" ACHILLES_STAGING_HOME="$T/home" ACHILLES_STAGING_ETC="$T/etc"
  export ACHILLES_STAGING_BACKUPS="$T/backups" ACHILLES_STAGING_LOCK="$T/lock"
  export ACHILLES_STAGING_LOCK_WAIT_SECONDS=2 ACHILLES_PROBE_TIMEOUT_SECONDS=4
  export ACHILLES_SYSTEMD_DIR="$T/systemd"
  mkdir -p "$FAKE_DIR" "$T/fakebin" "$T/etc" "$T/home/repo/.git" \
    "$T/home/repo/deploy/staging/edge" "$T/home/state"
  : >"$FAKE_DIR/log"; : >"$FAKE_DIR/ancestors"
  for n in docker git curl id iptables grep date sed awk cat mv install chown systemctl ufw ip jq python3; do
    ln -s "$here/fakebin/fake" "$T/fakebin/$n"
  done
  export FAKE_REAL_GREP="$REAL_GREP" FAKE_REAL_DATE="$REAL_DATE" FAKE_REAL_SED="$REAL_SED" \
    FAKE_REAL_AWK="$REAL_AWK" FAKE_REAL_CAT="$REAL_CAT" FAKE_REAL_MV="$REAL_MV" \
    FAKE_REAL_INSTALL="$REAL_INSTALL" FAKE_REAL_JQ="$REAL_JQ" FAKE_REAL_PYTHON3="$REAL_PYTHON3"
  printf 'ACHILLES_STAGING_HOST=10.9.8.7\nACHILLES_APP_PORT=8443\nACHILLES_S3_PORT=8444\n' >"$T/etc/staging.env"
  printf 'ACHILLES_LIVEKIT_API_KEY=API0123456789abcdef01234567\nACHILLES_LIVEKIT_API_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n' >>"$T/etc/staging.env"
  printf 'services:\n  caddy:\n  livekit:\n  seaweedfs:\n' >"$T/home/repo/deploy/staging/compose.yaml"
  printf '{\n\tadmin 127.0.0.1:2019\n}\n' >"$T/home/repo/deploy/staging/edge/Caddyfile"
}
teardown() { [ "$case_ok" -eq 1 ] && passed=$((passed + 1)); rm -rf "$T"; }

run() { PATH="$T/fakebin:$PATH" bash "$BIN/$1" "${@:2}" >"$T/out" 2>&1; echo $? >"$T/rc"; }
rc() { cat "$T/rc"; }
state() { [ -f "$T/home/state/$1" ] && cat "$T/home/state/$1" || echo "<absent>"; }
release() { sed -n 's/^ACHILLES_IMAGE_TAG=sha-//p' "$T/home/state/release.env" 2>/dev/null || true; }
revision() { echo "$1" >"$FAKE_DIR/revision"; }
ancestor() { echo "$1 $2" >>"$FAKE_DIR/ancestors"; }
failing() { echo "$*" >"$FAKE_DIR/fail"; }
deployed() {
  echo "$1" >"$T/home/state/current-sha"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$1" >"$T/home/state/release.env"
  [ -n "${2:-}" ] && echo "$2" >"$T/home/state/previous-sha"
  return 0
}
expect_rc() { [ "$(rc)" = "$1" ] || fail "exit $(rc), want $1; output: $(tail -5 "$T/out")"; }
expect_rc_nonzero() { [ "$(rc)" != 0 ] || fail "exit 0, want non-zero"; }
expect_state() { [ "$(state "$1")" = "$2" ] || fail "state $1 is '$(state "$1")', want '$2'"; }
expect_release() { [ "$(release)" = "$1" ] || fail "release.env sha is '$(release)', want '$1'"; }
has() { grep -qx -- "$1" "$FAKE_DIR/log" || fail "no step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
has_re() { grep -qE -- "$1" "$FAKE_DIR/log" || fail "no step matching '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
lacks() { ! grep -qE -- "$1" "$FAKE_DIR/log" || fail "unexpected step '$1' in: $(tr '\n' '|' <"$FAKE_DIR/log")"; }
before_re() {
  local i j
  i="$(grep -nE -- "$1" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  j="$(grep -nE -- "$2" "$FAKE_DIR/log" | head -1 | cut -d: -f1)"
  { [ -n "$i" ] && [ -n "$j" ] && [ "$i" -lt "$j" ]; } || fail "'$1' should come before '$2' in: $(tr '\n' '|' <"$FAKE_DIR/log")"
}

# Sets up a running media stack (hashes + target hashes/services + healthy LiveKit).
# Args: caddy_target_hash (default same as running h_cad) [egress_flag]
media_setup() {
  setup "$1"
  local cad_target="${2:-h_cad}" egress="${3:-}"
  deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
  cat >"$FAKE_DIR/media-ps" <<EOF
cid-caddy caddy h_cad
cid-livekit livekit h_lk
cid-seaweedfs seaweedfs h_sw
EOF
  cat >"$FAKE_DIR/running-hashes" <<EOF
caddy h_cad
livekit h_lk
seaweedfs h_sw
EOF
  cat >"$FAKE_DIR/target-hashes" <<EOF
caddy $cad_target
livekit h_lk
seaweedfs h_sw
server s_new
web w_new
egress h_eg
valkey h_vk
EOF
  printf 'postgres\nseaweedfs\nseaweedfs-init\nserver\nweb\ncaddy\nlivekit\n' >"$FAKE_DIR/target-services"
  printf 'postgres\nseaweedfs\nseaweedfs-init\nserver\nweb\ncaddy\nlivekit\nvalkey\negress\n' >"$FAKE_DIR/target-services-egress"
  : >"$FAKE_DIR/livekit-running"
  echo "true healthy" >"$FAKE_DIR/livekit-state"
  if [ "$egress" = egress ]; then
    printf 'ACHILLES_LIVEKIT_EGRESS_ENABLED=true\n' >>"$T/etc/staging.env"
    printf 'cid-egress egress h_eg\ncid-valkey valkey h_vk\n' >>"$FAKE_DIR/media-ps"
    printf 'egress h_eg\nvalkey h_vk\n' >>"$FAKE_DIR/running-hashes"
  fi
}

rooms_active() {
  cat >"$FAKE_DIR/twirp-rooms.json" <<'EOF'
{"rooms":[{"sid":"RM_1","name":"standup","num_participants":2},{"sid":"RM_2","name":"empty-room"}]}
EOF
}

svc_block() {
  awk -v s="$2" '
    /^services:/ { in_s = 1; next }
    /^[a-z]/ { in_s = 0 }
    in_s && $0 ~ "^  " s ":[[:space:]]*$" { cap = 1; print; next }
    in_s && cap && /^  [a-z0-9_-]+:[[:space:]]*$/ { cap = 0 }
    cap { print }
  ' "$1"
}

caddy_block() {
  awk -v pat="$2" '
    BEGIN { cap = 0; depth = 0 }
    $0 ~ pat { cap = 1 }
    cap {
      print
      o = gsub(/\{/, "{"); c = gsub(/\}/, "}")
      depth += o - c
      if (depth == 0) exit
    }
  ' "$1"
}

# --- 1. Static invariants on real repo files -------------------------------------------------

setup "compose.yaml pins @sha256 digests on media services and decouples caddy from web"
compose="$STG_DIR/compose.yaml"
for svc in caddy livekit egress valkey seaweedfs; do
  blk="$(svc_block "$compose" "$svc")"
  [ -n "$blk" ] || fail "missing service '$svc' in compose.yaml"
  grep -qE '^\s+image:.*@sha256:[0-9a-f]{64}' <<<"$blk" || fail "$svc does not pin an @sha256 digest"
done
caddy_blk="$(svc_block "$compose" caddy)"
grep -q 'ACHILLES_IMAGE_TAG' <<<"$caddy_blk" && fail "caddy image still references ACHILLES_IMAGE_TAG"
grep -qE '^\s+depends_on:' <<<"$caddy_blk" && fail "caddy still has depends_on:"
grep -qF './edge' <<<"$caddy_blk" || fail "caddy does not mount ./edge"
grep -qF '/etc/caddy' <<<"$caddy_blk" || fail "caddy does not mount /etc/caddy"
grep -qF './Caddyfile' <<<"$caddy_blk" && fail "caddy still mounts single-file ./Caddyfile"
grep -qF 'read_only: true' <<<"$caddy_blk" || fail "caddy mount is not read_only: true"
grep -qF 'create_host_path: false' <<<"$caddy_blk" || fail "caddy mount lacks create_host_path: false"
web_blk="$(svc_block "$compose" web)"
[ -n "$web_blk" ] || fail "missing web service in compose.yaml"
grep -qE 'image:.*achilles-web:\$\{ACHILLES_IMAGE_TAG' <<<"$web_blk" || fail "web does not use achilles-web:\${ACHILLES_IMAGE_TAG...}"
grep -qE '^\s+ports:' <<<"$web_blk" && fail "web must not publish ports:"
grep -qE '^\s+ipv4_address:' <<<"$web_blk" && fail "web must not set ipv4_address:"
grep -qF 'read_only: true' <<<"$web_blk" || fail "web lacks read_only: true"
{ grep -qE 'tmpfs:' <<<"$web_blk" && grep -qF '/tmp' <<<"$web_blk"; } || fail "web lacks tmpfs /tmp"
{ grep -qE 'healthcheck:' <<<"$web_blk" && grep -qF 'http://127.0.0.1:8080/' <<<"$web_blk"; } || fail "web lacks healthcheck on http://127.0.0.1:8080/"
teardown

setup "edge/Caddyfile, web.Caddyfile, web.Dockerfile, and media.sh invariants hold"
[ ! -e "$STG_DIR/Caddyfile" ] || fail "legacy deploy/staging/Caddyfile still exists"
edge_cf="$STG_DIR/edge/Caddyfile"
if [ ! -f "$edge_cf" ]; then
  fail "missing $edge_cf"
else
  grep -qF 'admin 127.0.0.1:2019' "$edge_cf" || fail "edge/Caddyfile lacks admin 127.0.0.1:2019"
  grep -qF 'admin off' "$edge_cf" && fail "edge/Caddyfile must not set admin off"
  rtc_blk="$(caddy_block "$edge_cf" 'handle @rtc')"
  grep -qF 'stream_close_delay 4h' <<<"$rtc_blk" || fail "@rtc lacks stream_close_delay 4h"
  api_blk="$(caddy_block "$edge_cf" 'handle @api')"
  grep -qF 'stream_close_delay 1h' <<<"$api_blk" || fail "@api lacks stream_close_delay 1h"
  grep -qF 'lb_try_duration 20s' <<<"$api_blk" || fail "@api lacks lb_try_duration 20s"
  app_blk="$(caddy_block "$edge_cf" ':8443 \{')"
  grep -qF 'reverse_proxy web:8080' <<<"$app_blk" || fail ":8443 lacks reverse_proxy web:8080"
  grep -qF 'lb_try_duration 20s' <<<"$app_blk" || fail ":8443 web proxy lacks lb_try_duration 20s"
  s3_blk="$(caddy_block "$edge_cf" ':8444 \{')"
  grep -qF 'reverse_proxy seaweedfs:8333' <<<"$s3_blk" || fail ":8444 lacks reverse_proxy seaweedfs:8333"
fi
web_cf="$STG_DIR/web.Caddyfile"
if [ ! -f "$web_cf" ]; then
  fail "missing $web_cf"
else
  for tok in 'admin off' 'auto_https off' 'persist_config off' ':8080' '/srv' 'try_files {path} /index.html'; do
    grep -qF "$tok" "$web_cf" || fail "web.Caddyfile lacks '$tok'"
  done
fi
wdf="$STG_DIR/web.Dockerfile"
caddy_tag="$(svc_block "$STG_DIR/compose.yaml" caddy | sed -nE 's/.*image:[[:space:]]*caddy:([^@[:space:]]+).*/\1/p' | head -n1)"
[ -n "$caddy_tag" ] || fail "cannot parse caddy tag from compose.yaml"
grep -qE "^FROM caddy:${caddy_tag} AS runtime$" "$wdf" || fail "web.Dockerfile FROM does not match caddy:$caddy_tag"
{ grep -qF 'deploy/staging/web.Caddyfile' "$wdf" && grep -qF '/etc/caddy/Caddyfile' "$wdf"; } || fail "web.Dockerfile does not copy web.Caddyfile to /etc/caddy/Caddyfile"
grep -qE '^EXPOSE 8080([[:space:]]|$)' "$wdf" || fail "web.Dockerfile lacks EXPOSE 8080"
if [ ! -f "$BIN/media.sh" ]; then
  fail "missing $BIN/media.sh"
else
  got_svcs="$(bash -c ". '$BIN/lib.sh'; . '$BIN/media.sh'; printf '%s ' \"\${STG_MEDIA_SERVICES[@]}\"" 2>/dev/null || true)"
  [ "$got_svcs" = "caddy livekit media egress valkey seaweedfs " ] || fail "STG_MEDIA_SERVICES is '$got_svcs', want 'caddy livekit media egress valkey seaweedfs '"
fi
teardown

# --- 2. Routine app deploy (server + web only) ----------------------------------------------

media_setup "routine app deploy over live sessions proceeds, reloads caddy, and clears media-wait-since"
rooms_active
printf '1000 %s\n' "$B" >"$T/home/state/media-wait-since"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_release "$C"
expect_state media-wait-since "<absent>"
[[ "$(state last-deploy)" == *" $C ok" ]] || fail "last-deploy is '$(state last-deploy)', want '* $C ok'"
before_re '^caddy-validate ' "^migrate sha-$C$"
before_re "^up sha-$C$" '^caddy-reload$'
before_re '^caddy-reload$' '^curl https://10\.9\.8\.7:8443/ready$'
teardown

# --- 3. Media-changing deploy defers cleanly --------------------------------------------------

media_setup "media-changing deploy with live rooms defers without mutating repo or release.env" h_cad_new
rooms_active
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; expect_release "$B"
lacks '^dump'; lacks '^migrate'; lacks '^up '; lacks '^checkout'
has "git-show $C:deploy/staging/compose.yaml"
has "config-hash caddy projdir=$T/home/repo/deploy/staging"
[[ "$(state media-wait-since)" =~ ^[0-9]+\ $B$ ]] || fail "media-wait-since is '$(state media-wait-since)'"
[[ "$(state last-deploy)" == *" $C deferred-media"* ]] || fail "last-deploy is '$(state last-deploy)'"
grep -qF "deferring $C:" "$T/out" || fail "missing deferring log: $(cat "$T/out")"
grep -qF "caddy" "$T/out" || fail "defer log does not name caddy: $(cat "$T/out")"
grep -qE "(2|sessions)" "$T/out" || fail "defer log missing session count: $(cat "$T/out")"
teardown

media_setup "removing running egress when flag disabled counts as media change and defers" h_cad egress
sed -i 's/^ACHILLES_LIVEKIT_EGRESS_ENABLED=true$/ACHILLES_LIVEKIT_EGRESS_ENABLED=false/' "$T/etc/staging.env"
rooms_active
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^migrate'; lacks '^up '
grep -qF "egress" "$T/out" || fail "defer log does not name removed egress: $(cat "$T/out")"
teardown

# --- 4. Live Egress job alone -----------------------------------------------------------------

media_setup "EGRESS_ENDING with empty rooms still defers" h_cad_new egress
echo '{"rooms":[]}' >"$FAKE_DIR/twirp-rooms.json"
echo '{"items":[{"egress_id":"EG_1","room_name":"r1","status":"EGRESS_ENDING"}]}' >"$FAKE_DIR/twirp-egress.json"
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^migrate'
[[ "$(state last-deploy)" == *" $C deferred-media"* ]] || fail "did not defer on EGRESS_ENDING: $(state last-deploy)"
teardown

media_setup "EGRESS_STARTING (omitted status and numeric 0) defers" h_cad_new egress
echo '{"rooms":[]}' >"$FAKE_DIR/twirp-rooms.json"
echo '{"items":[{"egress_id":"EG_2","room_name":"r2"}]}' >"$FAKE_DIR/twirp-egress.json"
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^migrate'
echo '{"items":[{"egress_id":"EG_3","room_name":"r3","status":0}]}' >"$FAKE_DIR/twirp-egress.json"
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^migrate'
teardown

media_setup "EGRESS_COMPLETE with empty rooms deploys normally" h_cad_new egress
echo '{"rooms":[]}' >"$FAKE_DIR/twirp-rooms.json"
echo '{"items":[{"egress_id":"EG_4","room_name":"r4","status":"EGRESS_COMPLETE"}]}' >"$FAKE_DIR/twirp-egress.json"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; has "up sha-$C"
teardown

# --- 5. Deferral timestamp preservation and reset ---------------------------------------------

media_setup "media-wait-since preserves original epoch across newer target_sha" h_cad_new
rooms_active
run deploy.sh; expect_rc 0
first_since="$(state media-wait-since)"
[[ "$first_since" =~ ^[0-9]+\ $B$ ]] || fail "bad initial media-wait-since: '$first_since'"
ancestor "$B" "$D"; revision "$D"
run deploy.sh; expect_rc 0; expect_state current-sha "$B"
expect_state media-wait-since "$first_since"
teardown

media_setup "media-wait-since from an older current_sha resets to now and defers" h_cad_new
rooms_active
printf '1000 %s\n' "$A" >"$T/home/state/media-wait-since"
now_before="$(date -u +%s)"
run deploy.sh; expect_rc 0; expect_state current-sha "$B"; lacks '^up '
got_epoch="$(awk '{print $1}' <<<"$(state media-wait-since)")"
got_sha="$(awk '{print $2}' <<<"$(state media-wait-since)")"
[ "$got_sha" = "$B" ] || fail "media-wait-since sha is '$got_sha', want '$B'"
[[ "$got_epoch" =~ ^[0-9]+$ ]] && [ "$got_epoch" -ge "$now_before" ] || fail "epoch '$got_epoch' was not reset to >= $now_before"
teardown

# --- 6. Bounded timeout proceeds --------------------------------------------------------------

media_setup "default 120m wait timeout proceeds over live sessions and records ok media-wait-timeout" h_cad_new
rooms_active
printf '%s %s\n' "$(( $(date -u +%s) - 121 * 60 ))" "$B" >"$T/home/state/media-wait-since"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_state media-wait-since "<absent>"
has "dump sha-$B"; has "migrate sha-$C"; has "up sha-$C"
grep -qF "warning: deploying $C over" "$T/out" || fail "missing timeout warning: $(cat "$T/out")"
[[ "$(state last-deploy)" == *" $C ok media-wait-timeout" ]] || fail "last-deploy is '$(state last-deploy)'"
teardown

media_setup "custom ACHILLES_MEDIA_WAIT_MINUTES=10 times out after 601s" h_cad_new
rooms_active
printf 'ACHILLES_MEDIA_WAIT_MINUTES=10\n' >>"$T/etc/staging.env"
printf '%s %s\n' "$(( $(date -u +%s) - 601 ))" "$B" >"$T/home/state/media-wait-since"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; expect_state media-wait-since "<absent>"
grep -qF "warning: deploying $C over" "$T/out" || fail "missing timeout warning"
[[ "$(state last-deploy)" == *" $C ok media-wait-timeout" ]] || fail "last-deploy is '$(state last-deploy)'"
teardown

# --- 7. Overrides & state cleanup -------------------------------------------------------------

media_setup "deploy.sh --now overrides live sessions and clears media-wait-since" h_cad_new
rooms_active
printf '%s %s\n' "$(date -u +%s)" "$B" >"$T/home/state/media-wait-since"
run deploy.sh --now
expect_rc 0; expect_state current-sha "$C"; has "up sha-$C"; expect_state media-wait-since "<absent>"
teardown

media_setup "ACHILLES_MEDIA_WAIT_MINUTES=0 deploys immediately over live sessions" h_cad_new
rooms_active
printf 'ACHILLES_MEDIA_WAIT_MINUTES=0\n' >>"$T/etc/staging.env"
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; has "up sha-$C"; expect_state media-wait-since "<absent>"
teardown

media_setup "--unpin and --retry both clear media-wait-since" h_cad_new
printf '1000 %s\n' "$B" >"$T/home/state/media-wait-since"
run deploy.sh --unpin; expect_rc 0; expect_state media-wait-since "<absent>"
printf '1000 %s\n' "$B" >"$T/home/state/media-wait-since"
run deploy.sh --retry; expect_rc 0; expect_state media-wait-since "<absent>"
teardown

media_setup "deferral -> rollback -> --unpin starts a fresh wait window on next tick" h_cad_new
rooms_active
printf '%s %s\n' "$(( $(date -u +%s) - 7500 ))" "$B" >"$T/home/state/media-wait-since"
run rollback.sh; expect_rc 0; expect_state current-sha "$A"
expect_state media-wait-since "<absent>"
run deploy.sh --unpin; expect_rc 0; expect_state media-wait-since "<absent>"
ancestor "$A" "$C"; revision "$C"; : >"$FAKE_DIR/log"
run deploy.sh; expect_rc 0; expect_state current-sha "$A"; lacks '^up '
[[ "$(state media-wait-since)" =~ ^[0-9]+\ $A$ ]] || fail "fresh wait window not started: '$(state media-wait-since)'"
teardown

media_setup "--media-status prints sessions and changing services without changing state" h_cad_new
rooms_active
echo "keep-me" >"$T/home/state/last-deploy"
run deploy.sh --media-status
expect_rc 0
lacks '^dump'; lacks '^migrate'; lacks '^up '
expect_state current-sha "$B"; expect_state last-deploy "keep-me"; expect_state media-wait-since "<absent>"
grep -qE 'sessions=' "$T/out" || fail "--media-status missing sessions=: $(cat "$T/out")"
grep -qF 'caddy' "$T/out" || fail "--media-status missing caddy: $(cat "$T/out")"
{ grep -qF 'h_cad' "$T/out" && grep -qF 'h_cad_new' "$T/out"; } || fail "--media-status missing hashes: $(cat "$T/out")"
teardown

media_setup "invalid ACHILLES_MEDIA_WAIT_MINUTES fails cleanly before migrate/up" h_cad_new
for bad_wait in abc 08 0120 9999999; do
  sed -i '/^ACHILLES_MEDIA_WAIT_MINUTES=/d' "$T/etc/staging.env"
  printf 'ACHILLES_MEDIA_WAIT_MINUTES=%s\n' "$bad_wait" >>"$T/etc/staging.env"
  run deploy.sh
  expect_rc_nonzero; lacks '^migrate'; lacks '^up '
done
teardown

media_setup "early-exit non-deferring ticks clear stale media-wait-since" h_cad_new
printf '1000 %s\n' "$B" >"$T/home/state/media-wait-since"
revision "$B"
run deploy.sh
expect_rc 0; expect_state media-wait-since "<absent>"
teardown

media_setup "empty docker inspect on running livekit yields unknown and defers" h_cad_new
: >"$FAKE_DIR/livekit-state"
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^up '
grep -qE 'unknown' "$T/out" || fail "empty inspect did not report unknown: $(cat "$T/out")"
teardown

media_setup "crafted non-numeric num_participants yields unknown and never executes shell arithmetic" h_cad_new
cat >"$FAKE_DIR/twirp-rooms.json" <<'EOF'
{"rooms":[{"sid":"RM_1","name":"evil","num_participants":"x[$(echo INJECTED >&2)]"}]}
EOF
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^up '
grep -qF 'INJECTED' "$T/out" && fail "shell arithmetic injection executed: $(cat "$T/out")"
grep -qE 'unknown' "$T/out" || fail "crafted response did not report unknown: $(cat "$T/out")"
teardown

# --- 8. LiveKit health, unknown, and secret hygiene -------------------------------------------

media_setup "unhealthy livekit does not block a fix deploy" h_cad_new
rooms_active
echo "true unhealthy" >"$FAKE_DIR/livekit-state"
run deploy.sh; expect_rc 0; expect_state current-sha "$C"
teardown

setup "stopped livekit does not block a fix deploy"
deployed "$B" "$A"; ancestor "$B" "$C"; revision "$C"
printf 'cid-caddy caddy h_cad\ncid-seaweedfs seaweedfs h_sw\n' >"$FAKE_DIR/media-ps"
printf 'caddy h_cad\nseaweedfs h_sw\n' >"$FAKE_DIR/running-hashes"
printf 'caddy h_cad_new\nseaweedfs h_sw\nserver s_new\nweb w_new\n' >"$FAKE_DIR/target-hashes"
printf 'postgres\nseaweedfs\nseaweedfs-init\nserver\nweb\ncaddy\nlivekit\n' >"$FAKE_DIR/target-services"
: >"$FAKE_DIR/livekit-state"
run deploy.sh; expect_rc 0; expect_state current-sha "$C"
teardown

media_setup "twirp failure yields unknown sessions and defers conservatively" h_cad_new
failing twirp-rooms
run deploy.sh
expect_rc 0; expect_state current-sha "$B"; lacks '^migrate'; lacks '^up '
grep -qE 'unknown' "$T/out" || fail "defer output did not mention unknown: $(cat "$T/out")"
teardown

media_setup "ACHILLES_LIVEKIT_API_SECRET never reaches argv, logs, or output" h_cad_new
rooms_active
secret="$(sed -n 's/^ACHILLES_LIVEKIT_API_SECRET=//p' "$T/etc/staging.env")"
PATH="$T/fakebin:$PATH" grep -qF argv-probe-grep "$T/etc/staging.env" || :
PATH="$T/fakebin:$PATH" curl -sS https://10.9.8.7:8443/argv-probe-curl >/dev/null 2>&1 || :
PATH="$T/fakebin:$PATH" python3 -c "print('argv-probe-py')" >/dev/null 2>&1 || :
for p in argv-probe-grep argv-probe-curl argv-probe-py; do
  grep -qF "$p" "$FAKE_DIR/argv" || fail "argv recorder missed $p"
done
run deploy.sh; expect_rc 0
for f in "$FAKE_DIR/argv" "$FAKE_DIR/log" "$T/out"; do
  [ -e "$f" ] || continue
  grep -qF -- "$secret" "$f" && fail "LiveKit secret leaked into $f"
done
teardown

# --- 9. Pre-migrate Caddyfile validation & edge reload edge cases -----------------------------

media_setup "caddy-validate failure reverts pre-migrate, marks failed-sha, and stops before migrate"
failing caddy-validate
run deploy.sh
expect_rc_nonzero; lacks '^migrate'; lacks '^up '
expect_state failed-sha "$C"; expect_state current-sha "$B"; expect_release "$B"
[ "$(cat "$FAKE_DIR/checkout" 2>/dev/null)" = "$B" ] || fail "checkout was not reverted to $B"
[[ "$(state last-deploy)" == *" $C fail-caddyfile" ]] || fail "last-deploy is '$(state last-deploy)'"
teardown

media_setup "caddy-no-admin skips reload cleanly and deploy succeeds"
failing caddy-no-admin
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; has "caddy-admin-check"; lacks '^caddy-reload$'
teardown

media_setup "caddy-stale-mount warns about stale bind mount without failing deploy"
failing caddy-stale-mount
run deploy.sh
expect_rc 0; expect_state current-sha "$C"; has "caddy-edge-readable"; lacks '^caddy-reload$'
grep -qi 'stale bind mount' "$T/out" || fail "missing stale bind mount warning: $(cat "$T/out")"
teardown

media_setup "caddy reload failure marks failed-sha with fail-reload"
failing reload
run deploy.sh
expect_rc_nonzero; expect_state failed-sha "$C"
[[ "$(state last-deploy)" == *" $C fail-reload" ]] || fail "last-deploy is '$(state last-deploy)'"
teardown

# --- 10. rollback.sh media warning, reload, and media-wait-since ------------------------------

media_setup "rollback.sh warns over live sessions, reloads caddy, and clears media-wait-since" h_cad_new
rooms_active
printf '1000 %s\n' "$B" >"$T/home/state/media-wait-since"
run rollback.sh
expect_rc 0; expect_state current-sha "$A"; expect_state media-wait-since "<absent>"
before_re "^up sha-$A$" '^caddy-reload$'
grep -qiE 'warning:.*(session|live|media)' "$T/out" || fail "rollback missing live-media warning: $(cat "$T/out")"
teardown

media_setup "rollback.sh preserves media-wait-since when up or reload fails"
printf '1000 %s\n' "$B" >"$T/home/state/media-wait-since"
failing up
run rollback.sh; expect_rc_nonzero; expect_state media-wait-since "1000 $B"
failing reload
run rollback.sh; expect_rc_nonzero; expect_state media-wait-since "1000 $B"
teardown

# --- 11. install.sh caddy volume chown and validation -----------------------------------------

setup "install.sh creates and chowns caddy-data/caddy-config to 10001:10001 and validates wait minutes"
cat >>"$T/etc/staging.env" <<'EOF'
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
EOF
run install.sh --dry-run
expect_rc 0
{ grep -qF 'caddy-data' "$T/out" && grep -qF 'caddy-config' "$T/out" && grep -qF '10001:10001' "$T/out"; } \
  || fail "dry-run omitted caddy volumes or 10001:10001: $(cat "$T/out")"
printf '%s_seaweedfs-data\n%s_caddy-data\n%s_caddy-config\n' "${ACHILLES_COMPOSE_PROJECT:-achilles-staging}" \
  "${ACHILLES_COMPOSE_PROJECT:-achilles-staging}" "${ACHILLES_COMPOSE_PROJECT:-achilles-staging}" >"$FAKE_DIR/missing-volumes"
run install.sh; expect_rc 0
has_re 'docker volume create .*achilles-staging_caddy-data$'
has_re 'docker volume create .*achilles-staging_caddy-config$'
has_re 'docker run .*caddy-data:/data.*10001:10001.*chmod 700'
has_re 'docker run .*caddy-config:/data.*10001:10001.*chmod 700'
rm -f "$T/etc/livekit.yaml" "$T/etc/seaweedfs-s3.json"
printf 'ACHILLES_MEDIA_WAIT_MINUTES=bad\n' >>"$T/etc/staging.env"
run install.sh; expect_rc_nonzero
{ [ ! -e "$T/etc/livekit.yaml" ] && [ ! -e "$T/etc/seaweedfs-s3.json" ]; } \
  || fail "invalid ACHILLES_MEDIA_WAIT_MINUTES rendered config files before failing"
teardown

echo "media_wait_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
