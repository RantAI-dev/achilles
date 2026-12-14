#!/usr/bin/env bash
# End-to-end LiveKit probe: two WebRTC clients (one publisher, one subscriber) join one room through
# Caddy's /rtc and exchange video, then LiveKit's log must show both on an advertised address
# (docs/staging.md, "LiveKit smoke test").
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

# The LiveKit CLI, pulled only when this script runs; nothing in the stack depends on it.
LK_CLI_IMAGE="${ACHILLES_LK_CLI_IMAGE:-livekit/livekit-cli:v2.20.1}"
LK_SMOKE_SECONDS="${ACHILLES_LK_SMOKE_SECONDS:-10}"

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"

env_get() {
  sed -n "s/^${1}=//p" "$STG_ENV_FILE" | head -n1
}

host="$(env_get ACHILLES_STAGING_HOST)"
app_port="$(env_get ACHILLES_APP_PORT)"; app_port="${app_port:-8443}"
api_key="$(env_get ACHILLES_LIVEKIT_API_KEY)"
api_secret="$(env_get ACHILLES_LIVEKIT_API_SECRET)"

[ -n "$host" ] || stg_die "ACHILLES_STAGING_HOST is unset in $STG_ENV_FILE"
[ -n "$api_key" ] || stg_die "ACHILLES_LIVEKIT_API_KEY is unset in $STG_ENV_FILE"
[ -n "$api_secret" ] || stg_die "ACHILLES_LIVEKIT_API_SECRET is unset in $STG_ENV_FILE"

tmpdir="$(mktemp -d)"
cli_name="achilles-smoke-livekit-$$"
# timeout stops the docker client, not the container, so the container is removed by name too.
trap 'docker rm -f "$cli_name" >/dev/null 2>&1 || true; rm -rf "$tmpdir"' EXIT
cert_file="$tmpdir/root.crt"
out_file="$tmpdir/load-test.out"

caddy_cid="$(stg_compose ps -q caddy)"
[ -n "$caddy_cid" ] || stg_die "caddy container is not running"
[ -n "$(stg_compose ps -q livekit)" ] || stg_die "livekit container is not running"
docker cp "${caddy_cid}:${STG_CADDY_ROOT_IN_CONTAINER}" "$cert_file" >/dev/null
# A public certificate; the CLI runs as nobody and must read it. The directory stays root-only.
chmod 644 "$cert_file"

# The key and secret reach the CLI through an env file in this root-only temp directory, never
# through an argv (readable by any local user from /proc/<pid>/cmdline).
(
  umask 077
  printf 'LIVEKIT_URL=https://%s:%s\nLIVEKIT_API_KEY=%s\nLIVEKIT_API_SECRET=%s\n' \
    "$host" "$app_port" "$api_key" "$api_secret" >"$tmpdir/lk.env"
)

docker image inspect "$LK_CLI_IMAGE" >/dev/null 2>&1 || docker pull -q "$LK_CLI_IMAGE" >/dev/null \
  || stg_die "failed to pull $LK_CLI_IMAGE"

room="achilles-smoke-$(date -u +%Y%m%dT%H%M%SZ)"
since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
stg_log "joining room $room through https://${host}:${app_port}/rtc with 1 publisher and 1 subscriber"

# Host networking: the clients reach LiveKit at an advertised address, as a LAN client
# would. A container on Docker's default bridge is dropped by the ACHILLES-STAGING chain.
# The CLI needs no privilege: it runs as nobody with no capability.
if ! timeout -k 5 "$((LK_SMOKE_SECONDS + 60))" docker run --rm --name "$cli_name" --network host \
  --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file "$tmpdir/lk.env" -e SSL_CERT_FILE=/smoke/root.crt \
  -v "$cert_file:/smoke/root.crt:ro" \
  "$LK_CLI_IMAGE" perf load-test --room "$room" \
  --video-publishers 1 --subscribers 1 --duration "${LK_SMOKE_SECONDS}s" \
  --no-simulcast --video-resolution low >"$out_file" 2>&1; then
  tail -n 20 "$out_file" >&2
  stg_die "load test failed to connect two clients to $room"
fi

# The subscriber must hold the publisher's track and have received packets on it.
if ! grep -Eq '│ Sub 0 +│ 1/1 ' "$out_file"; then
  tail -n 20 "$out_file" >&2
  stg_die "the subscriber did not receive the publisher's track in $room"
fi
pkts="$(awk -F'│' '$2 ~ /Sub 0/ && $4 ~ /video/ { gsub(/ /, "", $5); print $5; exit }' "$out_file")"
if ! [[ "$pkts" =~ ^[0-9]+$ ]] || [ "$pkts" -eq 0 ]; then
  tail -n 20 "$out_file" >&2
  stg_die "the subscriber received no video packets in $room"
fi

# Both clients' selected ICE pair must use an address LiveKit advertises on the media ports,
# which shows livekit.yaml and the published ports agree. With Egress on, advertise_internal_ip
# makes LiveKit also advertise its compose address, and a client on this host selects that one
# instead, so either advertised address passes. Each client must still have been offered the
# host address on a media port, because LAN clients need that one.
host_re="${host//./\\.}"
active="$(stg_compose logs --no-log-prefix --since "$since" livekit 2>/dev/null \
  | grep -F 'participant active' | grep -F "\"room\": \"$room\"" || true)"
if [ "$(printf '%s' "$active" | grep -c . || true)" -ne 2 ]; then
  printf '%s\n' "$active" >&2
  stg_die "LiveKit did not log two active participants in $room"
fi
egress_on=0
lk_ip=""
selected_re="${host_re}:(7881|7882)"
if stg_egress_enabled; then
  egress_on=1
  # LiveKit's compose address from compose.yaml, read back through the compose config the way
  # recreate-network.sh reads the static addresses.
  lk_ip="$(stg_compose config --format json 2>/dev/null \
    | jq -r '.services.livekit.networks.achilles.ipv4_address // empty')" || lk_ip=""
  [ -n "$lk_ip" ] || stg_die "could not read LiveKit's address from the compose config"
  lk_ip_re="${lk_ip//./\\.}"
  selected_re="(${host_re}|${lk_ip_re}):(7881|7882)"
fi
on_selected="$(printf '%s\n' "$active" | grep -cE "\[local\]\[selected:1\][^\"]* host ${selected_re} " || true)"
if [ "$on_selected" -ne 2 ]; then
  printf '%s\n' "$active" | grep -oE '"(publisher|subscriber)Candidates": \[[^]]*\]' >&2 || true
  if [ "$egress_on" -eq 1 ]; then
    stg_die "a client in $room did not select an advertised address (${host} or ${lk_ip}):7881 or :7882"
  fi
  stg_die "a client in $room did not select LiveKit's advertised address ${host}:7881 or :7882"
fi
if [ "$egress_on" -eq 1 ]; then
  offered_host="$(printf '%s\n' "$active" \
    | grep -cE "\"(publisher|subscriber)Candidates\": \[[^]]*${host_re}[: ](7881|7882)([^0-9]|$)" || true)"
  if [ "$offered_host" -ne 2 ]; then
    printf '%s\n' "$active" | grep -oE '"(publisher|subscriber)Candidates": \[[^]]*\]' >&2 || true
    stg_die "a client in $room was not offered LiveKit's host address ${host}:7881 or :7882"
  fi
fi

stg_log "livekit smoke ok: 2 clients in $room, $pkts video packets received over https://${host}:${app_port}/rtc"
