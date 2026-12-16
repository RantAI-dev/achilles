#!/usr/bin/env bash
# Real-Docker verification for zero-gap media recording across app-only deploys and Caddy edge
# reloads (using deploy/staging/compose.yaml, edge/Caddyfile, web.Caddyfile, lib.sh, and media.sh).
# Not named *_test.sh because it requires a live Docker daemon.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$here/../../.." && pwd)"
STG_SRC="$REPO_ROOT/deploy/staging"
HELPER_PY="$REPO_ROOT/deploy/lib/measure_recording.py"

ITERATIONS=1
SKIP_NEGATIVE=0
DRY_RUN=0

usage() {
  cat <<'EOF'
usage: deploy_media_gap_check.sh [--iterations N] [--skip-negative] [--dry-run]
  --iterations N   Consecutive app-deploy + Caddyfile-reload cycles during recording (default: 1)
  --skip-negative  Skip the negative-control forced caddy recreate check
  --dry-run        Validate options and print planned checks without touching Docker
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --iterations)
      [ $# -ge 2 ] || { echo "missing value for --iterations" >&2; exit 2; }
      ITERATIONS="$2"; shift ;;
    --skip-negative) SKIP_NEGATIVE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if ! [[ "$ITERATIONS" =~ ^[0-9]+$ ]] || [ "$ITERATIONS" -lt 1 ]; then
  echo "invalid --iterations value: '$ITERATIONS' (must be integer >= 1)" >&2
  exit 2
fi

PREFIX="achilles-w3130-gap-$$"
if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF
deploy_media_gap_check: dry-run
  project:          $PREFIX
  iterations:       $ITERATIONS
  negative control: $([ "$SKIP_NEGATIVE" -eq 1 ] && echo "skipped" || echo "enabled")
  planned checks:
    1. web container read_only: true with zero read-only filesystem errors in logs
    2. continuous 440 Hz Opus publisher + RoomComposite Egress via real Caddy /rtc
    3. stg_live_media_sessions >= 2 while room and egress are active
    4. stg_media_services_changing empty on app-only commit, detects caddy on caddy-env commit
    5. $ITERATIONS x (app tag deploy + stg_edge_reload) preserving caddy container ID and applying X-Gap-Check header
    6. ffmpeg silencedetect (-60dB, d=0.1) finds 0 gaps and LiveKit logs show 0 disruption events
    7. stg_live_media_sessions == 0 after publisher leaves and egress completes
    8. $([ "$SKIP_NEGATIVE" -eq 1 ] && echo "(skipped) negative control" || echo "negative control: forced caddy recreate triggers silence_start")
EOF
  exit 0
fi

for cmd in docker ffmpeg jq python3 curl git openssl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing required tool: $cmd" >&2; exit 1; }
done
for req in "$STG_SRC/bin/lib.sh" "$STG_SRC/bin/media.sh" "$STG_SRC/compose.yaml" \
           "$STG_SRC/edge/Caddyfile" "$STG_SRC/web.Caddyfile" "$STG_SRC/web.Dockerfile" \
           "$HELPER_PY" "$REPO_ROOT/deploy/local/init-s3.sh"; do
  [ -f "$req" ] || { echo "missing required file: $req" >&2; exit 1; }
done

WORKDIR="$(mktemp -d)"
BG_PIDS=()
SHA_A=""
SHA_B=""
SHA_C=""
failures=0

die() { printf 'FAIL setup: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok %s\n' "$1"; }
bad() { printf 'FAIL %s: %s\n' "$1" "$2" >&2; failures=$((failures + 1)); }

free_port() {
  python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
}

APP_PORT="$(free_port)"
S3_PORT="$(free_port)"
[ "$APP_PORT" != "$S3_PORT" ] || S3_PORT="$(free_port)"

export ACHILLES_STAGING_HOME="$WORKDIR/stg-home"
export ACHILLES_STAGING_ETC="$WORKDIR/stg-etc"
export ACHILLES_STAGING_BACKUPS="$WORKDIR/stg-backups"
export ACHILLES_STAGING_LOCK="$WORKDIR/stg.lock"
export ACHILLES_COMPOSE_PROJECT="$PREFIX"
export ACHILLES_REGISTRY="local/$PREFIX"

# shellcheck source=../../staging/bin/lib.sh
. "$STG_SRC/bin/lib.sh"
# shellcheck source=../../staging/bin/media.sh
. "$STG_SRC/bin/media.sh"

cleanup() {
  local pid c
  touch "$WORKDIR/stop" >/dev/null 2>&1 || true
  for pid in "${BG_PIDS[@]}"; do
    kill "$pid" >/dev/null 2>&1 || true
    wait "$pid" >/dev/null 2>&1 || true
  done
  docker rm -fv "${PREFIX}-pub" "${PREFIX}-neg-pub" >/dev/null 2>&1 || true
  if [ -f "$STG_COMPOSE_FILE" ] && [ -f "$STG_ENV_FILE" ] && [ -f "$STG_RELEASE_FILE" ]; then
    stg_compose_all_profiles down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  for c in $(docker ps -aq --filter "label=com.docker.compose.project=${PREFIX}" 2>/dev/null || true); do
    docker rm -fv "$c" >/dev/null 2>&1 || true
  done
  docker network rm "${PREFIX}_achilles" >/dev/null 2>&1 || true
  docker volume rm -f "${PREFIX}_postgres-data" "${PREFIX}_seaweedfs-data" \
    "${PREFIX}_caddy-data" "${PREFIX}_caddy-config" >/dev/null 2>&1 || true
  for s in "$SHA_A" "$SHA_B"; do
    [ -n "$s" ] || continue
    docker rmi -f "${ACHILLES_REGISTRY}/achilles-server:sha-${s}" \
      "${ACHILLES_REGISTRY}/achilles-web:sha-${s}" >/dev/null 2>&1 || true
  done
  rm -rf "$WORKDIR"
}
trap cleanup EXIT INT TERM

wait_until() {
  local desc="$1" timeout_s="$2"; shift 2
  local deadline=$((SECONDS + timeout_s))
  while ! "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$deadline" ] || die "timed out waiting for $desc"
    sleep 1
  done
}

# Build tiny dummy server & web images from cached base images so compose.yaml runs without GHCR.
build_dummy_images() {
  local caddy_base curl_img ctx="$WORKDIR/img-ctx" sha_tag
  caddy_base="$(sed -nE 's/^FROM (caddy:[^ ]+) AS runtime$/\1/p' "$STG_SRC/web.Dockerfile" | head -n1)"
  curl_img="$(sed -nE 's/^[[:space:]]*image:[[:space:]]*(curlimages\/curl:[^ ]+)$/\1/p' "$STG_SRC/compose.yaml" | head -n1)"
  [ -n "$caddy_base" ] && [ -n "$curl_img" ] || die "cannot resolve base images from web.Dockerfile/compose.yaml"

  mkdir -p "$ctx/web" "$ctx/server"
  cp "$STG_SRC/web.Caddyfile" "$ctx/web/Caddyfile"
  printf '<!doctype html><html><body><div id="root"></div></body></html>\n' >"$ctx/web/index.html"
  cat >"$ctx/web/Dockerfile" <<EOF
FROM ${caddy_base}
ARG TAG_REV=sha-unset
LABEL org.opencontainers.image.revision=\${TAG_REV}
ENV XDG_DATA_HOME=/var/lib/caddy/data XDG_CONFIG_HOME=/var/lib/caddy/config
RUN addgroup -S -g 10001 caddy && adduser -S -u 10001 -G caddy -H -s /sbin/nologin caddy \\
  && mkdir -p /var/lib/caddy/data /var/lib/caddy/config && chown -R 10001:10001 /var/lib/caddy
COPY Caddyfile /etc/caddy/Caddyfile
COPY index.html /srv/index.html
USER 10001:10001
EXPOSE 8080
EOF

  cat >"$ctx/server/Caddyfile" <<'EOF'
{
  admin off
  auto_https off
  persist_config off
}
:8080 {
  handle /ready {
    header Content-Type application/json
    respond "{\"status\":\"ok\"}" 200
  }
  handle /internal/webhooks/livekit {
    respond "" 204
  }
  respond 404
}
EOF
  cat >"$ctx/server/Dockerfile" <<EOF
FROM ${caddy_base} AS caddy_bin
FROM ${curl_img}
ARG TAG_REV=sha-unset
LABEL org.opencontainers.image.revision=\${TAG_REV}
COPY --from=caddy_bin /usr/bin/caddy /usr/bin/caddy
COPY Caddyfile /etc/caddy/Caddyfile
EXPOSE 8080
ENTRYPOINT ["/usr/bin/caddy"]
CMD ["run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
EOF

  for sha_tag in "$SHA_A" "$SHA_B"; do
    docker build -q --build-arg "TAG_REV=sha-${sha_tag}" \
      -t "${ACHILLES_REGISTRY}/achilles-web:sha-${sha_tag}" "$ctx/web" >/dev/null \
      || die "failed building dummy web image sha-${sha_tag}"
    docker build -q --build-arg "TAG_REV=sha-${sha_tag}" \
      -t "${ACHILLES_REGISTRY}/achilles-server:sha-${sha_tag}" "$ctx/server" >/dev/null \
      || die "failed building dummy server image sha-${sha_tag}"
  done
}

# Create a local git repo copy of deploy/staging + deploy/local/init-s3.sh with 3 commits:
# SHA_A (baseline), SHA_B (app-only change), SHA_C (caddy env change).
setup_repo_and_env() {
  mkdir -p "$STG_REPO/deploy" "$STG_STATE" "$STG_ETC" "$STG_BACKUPS"
  chmod 700 "$STG_STATE" "$STG_ETC" "$STG_BACKUPS"
  cp -a "$STG_SRC" "$STG_REPO/deploy/staging"
  mkdir -p "$STG_REPO/deploy/local"
  cp -a "$REPO_ROOT/deploy/local/init-s3.sh" "$STG_REPO/deploy/local/init-s3.sh"

  git -C "$STG_REPO" init -q
  git -C "$STG_REPO" config user.email "gap-check@local.invalid"
  git -C "$STG_REPO" config user.name "Gap Check"
  git -C "$STG_REPO" add deploy
  git -C "$STG_REPO" commit -qm "baseline"
  SHA_A="$(git -C "$STG_REPO" rev-parse HEAD)"

  printf '# app-only change\n' >>"$STG_REPO/deploy/staging/web.Caddyfile"
  git -C "$STG_REPO" commit -qam "app-only change"
  SHA_B="$(git -C "$STG_REPO" rev-parse HEAD)"

  python3 - "$STG_REPO/deploy/staging/compose.yaml" <<'PY'
import sys
from pathlib import Path
p = Path(sys.argv[1])
txt = p.read_text()
old = "      ACHILLES_STAGING_HOST: ${ACHILLES_STAGING_HOST:?set in staging.env}\n"
assert old in txt, "missing ACHILLES_STAGING_HOST in compose.yaml caddy env"
p.write_text(txt.replace(old, old + '      GAP_CHECK_PROBE: "1"\n', 1))
PY
  git -C "$STG_REPO" commit -qam "caddy env change"
  SHA_C="$(git -C "$STG_REPO" rev-parse HEAD)"
  git -C "$STG_REPO" checkout -q --detach "$SHA_A"

  local uid; uid="$(id -u)"
  # The generated secrets and the files that carry them are made and written with xtrace off (lib.sh).
  stg_xtrace_off
  PG_PASS="$(openssl rand -hex 16)"
  S3_AK="$(openssl rand -hex 12)"; S3_SK="$(openssl rand -hex 24)"
  EG_AK="$(openssl rand -hex 12)"; EG_SK="$(openssl rand -hex 24)"
  VK_PASS="$(openssl rand -hex 24)"
  LK_KEY="API$(openssl rand -hex 12)"; LK_SECRET="$(openssl rand -hex 32)"
  S3_BUCKET="achilles-staging"; S3_REGION="us-east-1"

  (
    umask 077
    cat >"$STG_ENV_FILE" <<EOF
POSTGRES_PASSWORD=${PG_PASS}
ACHILLES_S3_ACCESS_KEY_ID=${S3_AK}
ACHILLES_S3_SECRET_ACCESS_KEY=${S3_SK}
ACHILLES_S3_BUCKET=${S3_BUCKET}
ACHILLES_S3_REGION=${S3_REGION}
ACHILLES_STAGING_HOST=127.0.0.1
ACHILLES_APP_PORT=${APP_PORT}
ACHILLES_S3_PORT=${S3_PORT}
ACHILLES_WEB_ORIGIN=https://127.0.0.1:${APP_PORT}
ACHILLES_S3_PUBLIC_ENDPOINT=https://127.0.0.1:${S3_PORT}
ACHILLES_LAN_CIDR=127.0.0.0/8
ACHILLES_LAN_IFACE=lo
ACHILLES_SEAWEEDFS_UID=${uid}
ACHILLES_LIVEKIT_UID=${uid}
ACHILLES_VALKEY_UID=${uid}
# livekit/egress:v1.15.0 requires uid 1001 to write under /home/egress (0750 1001:0).
ACHILLES_EGRESS_UID=1001
ACHILLES_LIVEKIT_API_KEY=${LK_KEY}
ACHILLES_LIVEKIT_API_SECRET=${LK_SECRET}
ACHILLES_VALKEY_PASSWORD=${VK_PASS}
ACHILLES_EGRESS_S3_ACCESS_KEY_ID=${EG_AK}
ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY=${EG_SK}
ACHILLES_LIVEKIT_EGRESS_ENABLED=true
EOF
    jq -n --arg a "$S3_AK" --arg s "$S3_SK" --arg ea "$EG_AK" --arg es "$EG_SK" --arg b "$S3_BUCKET" \
      '{identities:[{name:"achilles-staging",credentials:[{accessKey:$a,secretKey:$s}],actions:["Admin","Read","List","Tagging","Write"]},{name:"achilles-staging-egress",credentials:[{accessKey:$ea,secretKey:$es}],actions:[("Write:"+$b+"/egress/*")]}]}' \
      >"$STG_ETC/seaweedfs-s3.json"
    printf 'bind 0.0.0.0\nport 6379\nprotected-mode yes\nsave ""\nappendonly no\nmaxmemory 128mb\nmaxmemory-policy noeviction\nrequirepass %s\n' \
      "$VK_PASS" >"$STG_ETC/valkey.conf"
    jq -n --arg k "$LK_KEY" --arg s "$LK_SECRET" --arg vp "$VK_PASS" \
      '{port:7880,rtc:{node_ip:"127.0.0.1",advertise_internal_ip:true,use_external_ip:false,tcp_port:7881,udp_port:7882},keys:{($k):$s},webhook:{api_key:$k,urls:["http://server:8080/internal/webhooks/livekit"]},redis:{address:"valkey:6379",password:$vp}}' \
      >"$STG_ETC/livekit.yaml"
    jq -n --arg k "$LK_KEY" --arg s "$LK_SECRET" --arg vp "$VK_PASS" --arg ea "$EG_AK" --arg es "$EG_SK" --arg b "$S3_BUCKET" --arg r "$S3_REGION" \
      '{api_key:$k,api_secret:$s,ws_url:"ws://livekit:7880",insecure:true,health_port:9090,disallow_local_storage:true,video_encoder_threads:2,redis:{address:"valkey:6379",password:$vp},storage:{s3:{access_key:$ea,secret:$es,region:$r,endpoint:"http://seaweedfs:8333",bucket:$b,force_path_style:true}},cpu_cost:{room_composite_cpu_cost:2.0,web_cpu_cost:2.0,memory_source:"cgroup",max_memory:2.0,memory_cost:0}}' \
      >"$STG_ETC/egress.yaml"
    chmod 600 "$STG_ETC/seaweedfs-s3.json" "$STG_ETC/valkey.conf" "$STG_ETC/livekit.yaml"
    # World-readable inside the 0700 WORKDIR so egress uid 1001 can read its bind-mounted config.
    chmod 644 "$STG_ETC/egress.yaml"
    printf 'LIVEKIT_URL=https://127.0.0.1:%s\nLIVEKIT_API_KEY=%s\nLIVEKIT_API_SECRET=%s\n' \
      "$APP_PORT" "$LK_KEY" "$LK_SECRET" >"$WORKDIR/lk-cli.env"
  )
  export LIVEKIT_API_KEY="$LK_KEY" LIVEKIT_API_SECRET="$LK_SECRET"
  stg_xtrace_restore
}

prep_volumes() {
  local uid; uid="$(id -u)"
  local caddy_img sw_img
  caddy_img="$(sed -nE 's/^[[:space:]]*image:[[:space:]]*(caddy:[^ ]+)$/\1/p' "$STG_SRC/compose.yaml" | head -n1)"
  sw_img="$(sed -nE 's/^[[:space:]]*image:[[:space:]]*(chrislusf\/seaweedfs:[^ ]+)$/\1/p' "$STG_SRC/compose.yaml" | head -n1)"
  for v in seaweedfs-data caddy-data caddy-config; do
    docker volume create --label "com.docker.compose.project=${PREFIX}" \
      --label "com.docker.compose.volume=${v}" "${PREFIX}_${v}" >/dev/null
  done
  docker run --rm --user 0:0 --entrypoint /bin/sh -v "${PREFIX}_seaweedfs-data:/data" "$sw_img" \
    -c "chown -R ${uid}:${uid} /data && chmod 700 /data"
  for v in caddy-data caddy-config; do
    docker run --rm --user 0:0 --entrypoint /bin/sh -v "${PREFIX}_${v}:/data" "$caddy_img" \
      -c "chown -R 10001:10001 /data && chmod 700 /data"
  done
}

curl_s3_auth() {
  local esc_id esc_sk
  # The access key and secret are read and printed with xtrace off (lib.sh), so bash -x prints neither.
  stg_xtrace_off
  esc_id="$(printf '%s' "$S3_AK" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  esc_sk="$(printf '%s' "$S3_SK" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_id" "$esc_sk"
  stg_xtrace_restore
}

livekit_ip() {
  local cid; cid="$(stg_compose ps -q livekit)"
  docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$cid"
}

# The JWT and the header that carries it are built with xtrace off, as room_ready is (measure_recording_stack.sh).
room_has_participant() {
  local rc=0
  stg_xtrace_off
  room_lists_participant "$@" || rc=$?
  stg_xtrace_restore
  return "$rc"
}

room_lists_participant() {
  local lk_url="$1" room="$2" jwt esc out
  jwt="$(python3 -B "$HELPER_PY" jwt --room "$room" 2>/dev/null)" || return 1
  esc="$(printf '%s' "$jwt" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  out="$(printf 'header = "Authorization: Bearer %s"\n' "$esc" | curl -fsS \
    -H "Content-Type: application/json" -d '{}' -K - \
    "${lk_url%/}/twirp/livekit.RoomService/ListRooms" 2>/dev/null)" || return 1
  printf '%s' "$out" | jq -e --arg r "$room" '.rooms[]? | select(.name == $r and (.num_participants // 0) >= 1)' >/dev/null 2>&1
}

download_and_silencedetect() {
  local s3_key="$1" mp4="$2" out_txt="$3"
  curl_s3_auth | curl -fsS --cacert "$WORKDIR/root.crt" -K - \
    --aws-sigv4 "aws:amz:${S3_REGION}:s3" \
    "https://127.0.0.1:${S3_PORT}/${S3_BUCKET}/${s3_key}" >"$mp4" || return 1
  ffmpeg -nostdin -hide_banner -nostats -i "$mp4" -af "silencedetect=n=-60dB:d=0.1" -f null - >"$out_txt" 2>&1
}

set_edge_gap_header() {
  local val="$1" cf="$STG_REPO/deploy/staging/edge/Caddyfile"
  python3 - "$cf" "$val" <<'PY'
import re, sys
from pathlib import Path
p, val = Path(sys.argv[1]), sys.argv[2]
txt = p.read_text()
if re.search(r'^\s*header X-Gap-Check\b', txt, re.M):
    txt = re.sub(r'^(\s*header X-Gap-Check)\s+\S+', rf'\1 {val}', txt, count=1, flags=re.M)
else:
    needle = "tls internal\n"
    assert needle in txt, "missing tls internal in edge/Caddyfile"
    txt = txt.replace(needle, needle + f"\theader X-Gap-Check {val}\n", 1)
p.write_text(txt)
PY
}

setup_repo_and_env
build_dummy_images
prep_volumes
stg_release_set "$SHA_A"
stg_up -d --wait --remove-orphans || die "initial stack startup failed"

# 1. web container runs read_only with zero read-only filesystem errors.
web_cid="$(stg_compose ps -q web)"
web_ro="$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$web_cid" 2>/dev/null || true)"
web_logs="$(stg_compose logs web 2>&1 || true)"
if [ "$web_ro" = "true" ] && ! grep -qi 'read-only file system' <<<"$web_logs"; then
  ok "web container read_only: true with zero read-only fs errors"
else
  bad "web read_only check" "ReadonlyRootfs=$web_ro"
fi

stg_compose cp "caddy:$STG_CADDY_ROOT_IN_CONTAINER" "$WORKDIR/root.crt" || die "cannot copy Caddy root CA"
chmod 644 "$WORKDIR/root.crt"
mkdir -p "$WORKDIR/media"; chmod 755 "$WORKDIR/media"
cp "$WORKDIR/root.crt" "$WORKDIR/media/root.crt"
tone_dur=$((120 + ITERATIONS * 25))
ffmpeg -nostdin -hide_banner -loglevel error -y \
  -f lavfi -i "sine=f=440:r=48000:d=${tone_dur}" \
  -c:a libopus -b:a 64k -vbr off "$WORKDIR/media/tone.ogg" || die "tone generation failed"
chmod 644 "$WORKDIR/media/tone.ogg"

LK_URL="http://$(livekit_ip):7880"
wait_until "livekit twirp" 30 curl -fsS "$LK_URL/"

# 2. Start continuous 440 Hz Opus publisher + RoomComposite Egress.
room="gap-check-happy-$(date -u +%s)"
run_since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker run -d --rm --name "${PREFIX}-pub" --network host --user 65534:65534 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file "$WORKDIR/lk-cli.env" -e SSL_CERT_FILE=/media/root.crt \
  -v "$WORKDIR/media:/media:ro" livekit/livekit-cli:v2.20.1 \
  room join --identity gap-pub --publish /media/tone.ogg "$room" >/dev/null \
  || die "failed to start livekit-cli publisher"

wait_until "room $room participant" 30 room_has_participant "$LK_URL" "$room"
sleep 2
eg_id="$(python3 -B "$HELPER_PY" start-egress --livekit-url "$LK_URL" --room "$room" \
  --width 640 --height 360 --fps 15 --video-bitrate 400 --audio-bitrate 64 \
  --filepath "egress/gap-check/happy.mp4" --s3-endpoint "http://seaweedfs:8333" \
  --s3-bucket "$S3_BUCKET" --omit-s3-override)" || die "start-egress failed"
python3 -B "$HELPER_PY" wait-egress --livekit-url "$LK_URL" --egress-id "$eg_id" \
  --states EGRESS_ACTIVE --timeout 60 >/dev/null || die "egress did not become active"
ok "publisher and RoomComposite Egress active through Caddy /rtc"

# 3. stg_live_media_sessions >= 2 while room + egress are active.
live_sessions="$(stg_live_media_sessions)"
if [[ "$live_sessions" =~ ^[0-9]+$ ]] && [ "$live_sessions" -ge 2 ]; then
  ok "stg_live_media_sessions reported $live_sessions active sessions"
else
  bad "stg_live_media_sessions" "expected >= 2, got '$live_sessions'"
fi

# 4. stg_media_services_changing on app-only commit vs caddy-env commit.
chg_app="$(stg_media_services_changing "$SHA_B" || true)"
chg_cad="$(stg_media_services_changing "$SHA_C" || true)"
if [ -z "$chg_app" ] && grep -qx 'caddy' <<<"$chg_cad"; then
  ok "stg_media_services_changing empty for app-only commit, detects caddy for caddy-env commit"
else
  bad "stg_media_services_changing" "app='$chg_app' caddy='$chg_cad'"
fi

# 5. Iterations of app-deploy + Caddyfile reload.
caddy_id_initial="$(stg_compose ps -q caddy)"
for iter in $(seq 1 "$ITERATIONS"); do
  if [ $((iter % 2)) -eq 1 ]; then next_sha="$SHA_B"; else next_sha="$SHA_A"; fi
  srv_before="$(stg_compose ps -q server)"
  web_before="$(stg_compose ps -q web)"
  stg_release_set "$next_sha"
  stg_up -d --wait --remove-orphans || { bad "iter $iter stg_up" "failed"; break; }
  stg_edge_reload || { bad "iter $iter stg_edge_reload (deploy)" "failed"; break; }
  caddy_now="$(stg_compose ps -q caddy)"
  srv_now="$(stg_compose ps -q server)"
  web_now="$(stg_compose ps -q web)"
  if [ "$caddy_now" != "$caddy_id_initial" ]; then
    bad "iter $iter caddy stability" "caddy ID changed ($caddy_id_initial -> $caddy_now)"
  fi
  if [ "$srv_now" = "$srv_before" ] || [ "$web_now" = "$web_before" ]; then
    bad "iter $iter app recreate" "server or web container ID did not change"
  fi
  set_edge_gap_header "$iter"
  stg_edge_reload || { bad "iter $iter stg_edge_reload (header)" "failed"; break; }
  curl -fsS --cacert "$WORKDIR/root.crt" -D "$WORKDIR/hdr.txt" -o /dev/null \
    "https://127.0.0.1:${APP_PORT}/" || { bad "iter $iter curl" "failed"; break; }
  if ! grep -qiE "^x-gap-check:[[:space:]]*${iter}[[:space:]]*\$" <(tr -d '\r' <"$WORKDIR/hdr.txt"); then
    bad "iter $iter header" "expected x-gap-check: $iter"
  fi
done
[ "$failures" -eq 0 ] && ok "completed $ITERATIONS deploy + Caddyfile reload cycles without recreating caddy"

# 6. Stop Egress, stop publisher, verify 0 silence gaps and 0 LiveKit disruptions.
python3 -B "$HELPER_PY" stop-egress --livekit-url "$LK_URL" --egress-id "$eg_id" >/dev/null || die "stop-egress failed"
python3 -B "$HELPER_PY" wait-egress --livekit-url "$LK_URL" --egress-id "$eg_id" \
  --states EGRESS_COMPLETE --timeout 60 >/dev/null || die "egress did not complete"
docker rm -fv "${PREFIX}-pub" >/dev/null 2>&1 || true

media_sessions_zero() {
  [ "$(stg_live_media_sessions)" = "0" ]
}
wait_until "stg_live_media_sessions == 0" 30 media_sessions_zero
ok "stg_live_media_sessions returned 0 after room and egress ended"

download_and_silencedetect "egress/gap-check/happy.mp4" "$WORKDIR/happy.mp4" "$WORKDIR/happy-sil.txt" \
  || die "failed to download/analyze happy.mp4"
if grep -q 'silence_start:' "$WORKDIR/happy-sil.txt"; then
  bad "happy-path audio continuity" "detected silence: $(grep 'silence_start:' "$WORKDIR/happy-sil.txt" | head -n3)"
else
  ok "happy-path MP4 has zero silence_start events (>=100ms)"
fi

lk_logs="$(stg_compose logs --no-log-prefix --since "$run_since" livekit 2>&1 | grep -F "\"room\": \"$room\"" || true)"
if grep -qE 'user initiated abort|removing duplicate participant|resuming RTC session' <<<"$lk_logs"; then
  bad "LiveKit disruption check" "unexpected disruption in logs"
else
  ok "LiveKit logs show zero disruption events in $room"
fi

# 8. Negative control: forced caddy recreate during recording must trigger silence_start.
if [ "$SKIP_NEGATIVE" -eq 0 ]; then
  room_neg="gap-check-neg-$(date -u +%s)"
  (
    while [ ! -f "$WORKDIR/stop-neg" ]; do
      docker run --rm --name "${PREFIX}-neg-pub" --network host --user 65534:65534 \
        --cap-drop ALL --security-opt no-new-privileges:true \
        --env-file "$WORKDIR/lk-cli.env" -e SSL_CERT_FILE=/media/root.crt \
        -v "$WORKDIR/media:/media:ro" livekit/livekit-cli:v2.20.1 \
        room join --identity gap-neg-pub --publish /media/tone.ogg "$room_neg" >/dev/null 2>&1 || true
      [ -f "$WORKDIR/stop-neg" ] && break
      sleep 1
    done
  ) &
  BG_PIDS+=("$!")
  wait_until "negative room participant" 30 room_has_participant "$LK_URL" "$room_neg"
  sleep 2
  eg_neg="$(python3 -B "$HELPER_PY" start-egress --livekit-url "$LK_URL" --room "$room_neg" \
    --width 640 --height 360 --fps 15 --video-bitrate 400 --audio-bitrate 64 \
    --filepath "egress/gap-check/neg.mp4" --s3-endpoint "http://seaweedfs:8333" \
    --s3-bucket "$S3_BUCKET" --omit-s3-override)" || die "negative start-egress failed"
  python3 -B "$HELPER_PY" wait-egress --livekit-url "$LK_URL" --egress-id "$eg_neg" \
    --states EGRESS_ACTIVE --timeout 60 >/dev/null || die "negative egress did not become active"
  sleep 2
  stg_compose up -d --wait --force-recreate caddy >/dev/null 2>&1 || die "forced caddy recreate failed"
  sleep 10
  python3 -B "$HELPER_PY" stop-egress --livekit-url "$LK_URL" --egress-id "$eg_neg" >/dev/null || die "neg stop-egress failed"
  python3 -B "$HELPER_PY" wait-egress --livekit-url "$LK_URL" --egress-id "$eg_neg" \
    --states EGRESS_COMPLETE --timeout 60 >/dev/null || die "neg egress did not complete"
  touch "$WORKDIR/stop-neg"
  docker rm -fv "${PREFIX}-neg-pub" >/dev/null 2>&1 || true
  download_and_silencedetect "egress/gap-check/neg.mp4" "$WORKDIR/neg.mp4" "$WORKDIR/neg-sil.txt" \
    || die "failed to download/analyze neg.mp4"
  if grep -q 'silence_start:' "$WORKDIR/neg-sil.txt"; then
    ok "negative control detected silence_start after forced caddy recreate"
  else
    bad "negative control" "expected silence_start after forced caddy recreate, found none"
  fi
fi

if [ "$failures" -gt 0 ]; then
  printf 'deploy_media_gap_check: %d check(s) failed\n' "$failures" >&2
  exit 1
fi
printf 'deploy_media_gap_check: all checks passed\n'
