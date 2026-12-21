#!/usr/bin/env bash
# Measure the meeting connection mark (Poor connection / Connection lost) under real packet loss.
#
# Chrome DevTools network throttling does not shape WebRTC media, so this script shapes a real
# network namespace with tc netem: two headless Chrome browsers (host Alex, shaped Jordan) join
# one meeting over a private bridge network, and Jordan's traffic is impaired in both directions
# (scenarios below) while the driver samples the marks and Jordan's video frame flow.
#
# Usage:
#   flock -o ~/.cache/achilles-heavy.lock timeout 60m \
#     deploy/measure-connection-mark.sh --server-bin ~/.cache/achilles-target-w3128/debug/achilles-server
#
# Options:
#   --server-bin <path>   achilles-server binary (built if missing; run under the heavy lock)
#   --scenarios <a,b,c>   loss10, loss30, rate400, cut20 (default: all four)
#   --repeat <n>          repeat every scenario n times (default: 1)
#   --hold <seconds>      shaping duration override (default: 60 s; cut20: 20 s)
#   --recover <seconds>   clear-network sampling after each scenario (default: 45)
#   --out <dir>           samples.csv, summary.md and PNG captures (default: private mktemp dir)
#
# Output: summary.md (Markdown table) in the out dir, also printed at the end.
# Exit 0 when every scenario run produced a summary row. All containers, the network and the
# server processes this script starts are removed on exit (trap).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(4))')"
PREFIX="achilles-w3128-cm-${RUN_TOKEN}"
NET="${PREFIX}-net"
PG_NAME="${PREFIX}-pg"
PROBE_NAME="${PREFIX}-probe"
LK_NAME="${PREFIX}-livekit"
HOST_NAME="${PREFIX}-chrome-host"
SHAPED_NAME="${PREFIX}-chrome-shaped"
TC_SHAPED_NAME="${PREFIX}-tc-shaped"
TC_LIVEKIT_NAME="${PREFIX}-tc-livekit"
IMG_PG="pgvector/pgvector:pg16"
IMG_LK="livekit/livekit-server:v1.13.11"
IMG_CHROME="achilles-w3128-shaped-chrome:local"
LK_KEY="achilles-local-livekit-key"
LK_SECRET="achilles-local-livekit-secret-not-for-staging"
SERVER_BIN="${HOME}/.cache/achilles-target-w3128/debug/achilles-server"
SCENARIOS="loss10,loss30,rate400,cut20"
REPEAT="1"
HOLD=""
RECOVER="45"
OUT=""
DRIVER_PID=""
SERVER_PID=""
VITE_PID=""
TMP_DIR=""
CREATED_CONTAINERS=()
CREATED_NETWORK=""

usage() {
  sed -n '2,27p' "${BASH_SOURCE[0]}"
}

take() {
  # take <flag> <args...>: print the value after the last occurrence of <flag>, or nothing.
  local flag="$1" value="" prev=""
  shift
  for a in "$@"; do
    if [ "${prev}" = "${flag}" ]; then value="${a}"; fi
    prev="${a}"
  done
  printf '%s' "${value}"
}

ORIG_ARGS=("$@")
SCENARIOS_SET=0
while [ $# -gt 0 ]; do
  case "$1" in
    --help | -h) usage; exit 0 ;;
    --scenarios)
      [ $# -ge 2 ] || { echo "measure-connection-mark: $1 needs a value" >&2; exit 2; }
      SCENARIOS_SET=1
      shift 2 ;;
    --server-bin | --repeat | --hold | --recover | --out)
      [ $# -ge 2 ] || { echo "measure-connection-mark: $1 needs a value" >&2; exit 2; }
      shift 2 ;;
    *) echo "measure-connection-mark: unknown argument $1" >&2; usage >&2; exit 2 ;;
  esac
done

SERVER_BIN="$(take --server-bin "${ORIG_ARGS[@]}")"
[ -n "${SERVER_BIN}" ] || SERVER_BIN="${HOME}/.cache/achilles-target-w3128/debug/achilles-server"
if [ "${SCENARIOS_SET}" -eq 1 ]; then
  SCENARIOS="$(take --scenarios "${ORIG_ARGS[@]}")"
  [ -n "${SCENARIOS}" ] || { echo "measure-connection-mark: --scenarios cannot be empty" >&2; exit 2; }
else
  SCENARIOS="loss10,loss30,rate400,cut20"
fi
REPEAT="$(take --repeat "${ORIG_ARGS[@]}")"; [ -n "${REPEAT}" ] || REPEAT="1"
HOLD="$(take --hold "${ORIG_ARGS[@]}")"
RECOVER="$(take --recover "${ORIG_ARGS[@]}")"; [ -n "${RECOVER}" ] || RECOVER="45"
OUT="$(take --out "${ORIG_ARGS[@]}")"

# shellcheck disable=SC2329 # cleanup is invoked only by the EXIT trap below
cleanup() {
  local rc=$?
  local interrupted=0
  trap - EXIT INT TERM
  if [ -n "${DRIVER_PID}" ]; then
    interrupted=1
    # Signal the driver's whole process group so any in-flight docker child stops too.
    kill -TERM -- "-${DRIVER_PID}" 2>/dev/null || kill -TERM "${DRIVER_PID}" 2>/dev/null || true
    wait "${DRIVER_PID}" 2>/dev/null || true
  fi
  if [ -n "${SERVER_PID}" ]; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  if [ -n "${VITE_PID}" ]; then
    kill "${VITE_PID}" 2>/dev/null || true
    wait "${VITE_PID}" 2>/dev/null || true
  fi
  # Include any tc sidecars this run created, both by ownership file and by per-run Docker label
  # (covers SIGTERM arriving mid-docker-run before the ownership file is written).
  if [ -n "${TMP_DIR}" ] && [ -f "${TMP_DIR}/created-sidecars.txt" ]; then
    while IFS= read -r sidecar; do
      [ -n "${sidecar}" ] && CREATED_CONTAINERS+=("${sidecar}")
    done < "${TMP_DIR}/created-sidecars.txt"
  fi
  local labeled_ids=()
  while IFS= read -r labeled_id; do
    [ -n "${labeled_id}" ] && CREATED_CONTAINERS+=("${labeled_id}")
  done < <(docker ps -aq --filter "label=achilles.w3128.run=${RUN_TOKEN}" 2>/dev/null || true)
  # Remove only what this invocation created, never a name another run may own.
  if [ "${#CREATED_CONTAINERS[@]}" -gt 0 ]; then
    docker rm -fv "${CREATED_CONTAINERS[@]}" >/dev/null 2>&1 || true
  fi
  # If killed mid-run, Docker Engine may finish an already-accepted container create shortly
  # after the client disconnects; settle briefly and re-sweep only this run's label.
  if [ "${interrupted}" -eq 1 ] || [ "${rc}" -ne 0 ]; then
    for _ in 1 2 3; do
      sleep 0.5
      labeled_ids=()
      while IFS= read -r labeled_id; do
        [ -n "${labeled_id}" ] && labeled_ids+=("${labeled_id}")
      done < <(docker ps -aq --filter "label=achilles.w3128.run=${RUN_TOKEN}" 2>/dev/null || true)
      if [ "${#labeled_ids[@]}" -gt 0 ]; then
        docker rm -fv "${labeled_ids[@]}" >/dev/null 2>&1 || true
      fi
    done
  fi
  if [ -n "${CREATED_NETWORK}" ]; then docker network rm "${CREATED_NETWORK}" >/dev/null 2>&1 || true; fi
  if [ -n "${TMP_DIR}" ] && [ -d "${TMP_DIR}" ]; then rm -rf "${TMP_DIR}"; fi
  exit "${rc}"
}

die() {
  echo "measure-connection-mark: $*" >&2
  exit 1
}

wait_http() {
  local url="$1" tries="${2:-60}" code="000"
  for _ in $(seq 1 "${tries}"); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -m 3 "${url}" || true)"
    if [ "${code}" != "000" ]; then return 0; fi
    sleep 2
  done
  return 1
}

container_ip() {
  docker inspect -f "{{(index .NetworkSettings.Networks \"${NET}\").IPAddress}}" "$1"
}

for port in 8080 7880; do
  LISTENING="$(ss -tln 2>/dev/null | awk '{print $4}' || true)"
  if grep -qE "[:.]${port}$" <<<"${LISTENING}"; then
    die "port ${port} is already in use; stop the process holding it and re-run"
  fi
done

if [ ! -x "${SERVER_BIN}" ]; then
  echo "measure-connection-mark: server binary missing at ${SERVER_BIN}; building (run under the heavy lock)" >&2
  (cd "${REPO_ROOT}" && env CARGO_TARGET_DIR="${HOME}/.cache/achilles-target-w3128" CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=4 cargo build -p achilles-server --bin achilles-server)
fi

if ! docker image inspect "${IMG_CHROME}" >/dev/null 2>&1; then
  docker build -f "${REPO_ROOT}/deploy/local/shaped-chrome.Dockerfile" -t "${IMG_CHROME}" "${REPO_ROOT}/deploy/local"
fi

# Preconditions passed; only now may the trap remove what this run creates.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -z "${OUT}" ]; then
  OUT="$(mktemp -d "${TMPDIR:-/tmp}/achilles-cm-out.XXXXXX")"
else
  mkdir -p "${OUT}"
fi
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/achilles-cm-tmp.XXXXXX")"

docker network create "${NET}" >/dev/null
CREATED_NETWORK="${NET}"
GATEWAY_IP="$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "${NET}")"
[ -n "${GATEWAY_IP}" ] || die "could not determine Docker bridge gateway IP for ${NET}"
VITE_PORT="$(python3 -c 'import socket, sys; s = socket.socket(); s.bind((sys.argv[1], 0)); print(s.getsockname()[1]); s.close()' "${GATEWAY_IP}")"
WEB_ORIGIN="http://${GATEWAY_IP}:${VITE_PORT}"
echo "measure-connection-mark: prefix=${PREFIX} gateway=${GATEWAY_IP} vite=${VITE_PORT} out=${OUT}"
echo "measure-connection-mark: fixture API bound to ${GATEWAY_IP}:8080 and Vite to ${GATEWAY_IP}:${VITE_PORT} (Docker bridge only)"

docker run -d --name "${PG_NAME}" --network "${NET}" \
  -e POSTGRES_USER=achilles -e POSTGRES_PASSWORD=achilles-dev-pg-password -e POSTGRES_DB=achilles \
  "${IMG_PG}" >/dev/null
CREATED_CONTAINERS+=("${PG_NAME}")
PG_IP="$(container_ip "${PG_NAME}")"
for _ in $(seq 1 30); do
  if docker exec "${PG_NAME}" pg_isready -U achilles -d achilles >/dev/null 2>&1; then break; fi
  sleep 2
done
docker exec "${PG_NAME}" pg_isready -U achilles -d achilles >/dev/null 2>&1 || die "PostgreSQL did not become ready"

# LiveKit: learn a free bridge IP from a short-lived probe container, then pin that IP on the
# real container so the config's node_ip (written below) is the address it actually gets.
docker run -d --name "${PROBE_NAME}" --network "${NET}" --entrypoint sh "${IMG_CHROME}" -c 'sleep 60' >/dev/null
CREATED_CONTAINERS+=("${PROBE_NAME}")
LK_IP="$(container_ip "${PROBE_NAME}")"
docker rm -fv "${PROBE_NAME}" >/dev/null
cat > "${TMP_DIR}/livekit.yaml" <<EOF
port: 7880
rtc:
  node_ip: ${LK_IP}
  use_external_ip: false
  tcp_port: 7881
  udp_port: 7882
keys:
  ${LK_KEY}: ${LK_SECRET}
webhook:
  api_key: ${LK_KEY}
  urls:
    - http://${GATEWAY_IP}:8080/internal/webhooks/livekit
EOF
docker run -d --name "${LK_NAME}" --network "${NET}" --ip "${LK_IP}" -p 127.0.0.1:7880:7880 \
  -v "${TMP_DIR}:/cm-config:ro" "${IMG_LK}" --config /cm-config/livekit.yaml >/dev/null
CREATED_CONTAINERS+=("${LK_NAME}")
LK_IP="$(container_ip "${LK_NAME}")"
if [ "$(grep 'node_ip:' "${TMP_DIR}/livekit.yaml")" != "  node_ip: ${LK_IP}" ]; then
  die "LiveKit container IP changed on recreate (${LK_IP}); its config names the old IP"
fi
wait_http "http://127.0.0.1:7880/" 30 || die "LiveKit signalling did not come up on 127.0.0.1:7880"

# Clear any inherited app, test-S3, or AWS settings so seed-dev and achilles-server can never
# touch an external S3/R2 bucket or staging credentials.
for env_prefix in ACHILLES_ TEST_S3_ AWS_; do
  while IFS= read -r env_var; do
    unset "${env_var}"
  done < <(compgen -v "${env_prefix}" || true)
done

export DATABASE_URL="postgres://achilles:achilles-dev-pg-password@${PG_IP}:5432/achilles"
export ACHILLES_HOST="${GATEWAY_IP}"
export PORT="8080"
export ACHILLES_ENV="development"
export ACHILLES_COOKIE_SECURE="false"
export ACHILLES_WEB_ORIGIN="${WEB_ORIGIN}"
export ACHILLES_CORS_ALLOWED_ORIGINS="${WEB_ORIGIN}"
export ACHILLES_WS_ALLOWED_ORIGINS="${WEB_ORIGIN}"
export ACHILLES_LIVEKIT_URL="http://${LK_IP}:7880"
export ACHILLES_LIVEKIT_API_KEY="${LK_KEY}"
export ACHILLES_LIVEKIT_API_SECRET="${LK_SECRET}"
export ACHILLES_LIVEKIT_PUBLIC_URL="ws://${GATEWAY_IP}:${VITE_PORT}"

"${SERVER_BIN}" migrate || die "migrate failed"
"${SERVER_BIN}" seed-dev "${REPO_ROOT}/apps/web/src/demo/fixtures" || die "seed-dev failed (photos are skipped without S3)"
"${SERVER_BIN}" >"${TMP_DIR}/server.log" 2>&1 &
SERVER_PID=$!
wait_http "http://${GATEWAY_IP}:8080/ready" 60 || { tail -20 "${TMP_DIR}/server.log" >&2; die "server did not become ready"; }

# Point Vite's /v1 proxy at the bridge-bound API server instead of localhost:8080.
# Use .mts so Vite bundles the out-of-tree config as ESM matching apps/web/package.json.
cat > "${TMP_DIR}/vite.config.mts" <<EOF
import baseConfig from "${REPO_ROOT}/apps/web/vite.config.ts";
export default async (env: { command: "build" | "serve"; mode: string }) => {
  const cfg = typeof baseConfig === "function" ? await baseConfig(env) : baseConfig;
  return {
    ...cfg,
    server: {
      ...cfg.server,
      proxy: {
        ...cfg.server?.proxy,
        "/v1": { ...cfg.server?.proxy?.["/v1"], target: "http://${GATEWAY_IP}:8080" },
      },
    },
  };
};
EOF

(cd "${REPO_ROOT}/apps/web" && bun run sync-docs) >/dev/null
(cd "${REPO_ROOT}/apps/web" && exec env VITE_API_MODE=api VITE_HYBRID_DEMO=true bun ./node_modules/vite/bin/vite.js --config "${TMP_DIR}/vite.config.mts" --host "${GATEWAY_IP}" --port "${VITE_PORT}" --strictPort) >"${TMP_DIR}/vite.log" 2>&1 &
VITE_PID=$!
wait_http "${WEB_ORIGIN}/" 60 || { tail -20 "${TMP_DIR}/vite.log" >&2; die "Vite did not come up"; }

# Chrome binds CDP to 127.0.0.1 only, so a small perl forwarder inside each container relays
# 0.0.0.0:9222 to it (perl ships in the image); replies leave on sport 9222, which the shaped
# egress exemption already protects. The driver on the host talks to http://<container IP>:9222.
cat > "${TMP_DIR}/forwarder.pl" <<'PERL'
use IO::Socket::INET;
use IO::Select;
my $srv = IO::Socket::INET->new(LocalAddr => "0.0.0.0", LocalPort => 9222, Listen => 16, Proto => "tcp", Reuse => 1) or die $!;
while (my $c = $srv->accept()) {
  my $pid = fork();
  if ($pid == 0) {
    my $u = IO::Socket::INET->new(PeerAddr => "127.0.0.1", PeerPort => 9223, Proto => "tcp") or exit 1;
    my $sel = IO::Select->new($c, $u);
    while ($sel->count()) {
      my @ready = $sel->can_read(1);
      for my $h (@ready) {
        my $n = $h->sysread(my $b, 262144);
        if (!defined $n || $n == 0) { $sel->remove($h); next; }
        my $other = $h->fileno() == $c->fileno() ? $u : $c;
        my $off = 0;
        while ($off < length($b)) { my $w = $other->syswrite($b, length($b) - $off, $off); last unless $w; $off += $w; }
      }
    }
    exit 0;
  }
}
PERL

start_chrome() {
  local name="$1"
  docker run -d --name "${name}" --network "${NET}" --entrypoint sh \
    -v "${TMP_DIR}/forwarder.pl:/cm/forwarder.pl:ro" "${IMG_CHROME}" -c \
    "perl /cm/forwarder.pl & exec google-chrome --headless=new --no-sandbox --disable-dev-shm-usage \
    --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
    --autoplay-policy=no-user-gesture-required \
    --unsafely-treat-insecure-origin-as-secure=${WEB_ORIGIN} \
    --remote-debugging-port=9223 --remote-debugging-address=127.0.0.1 \
    --window-size=1280,800 --user-data-dir=/tmp/profile ${WEB_ORIGIN}/" >/dev/null
  CREATED_CONTAINERS+=("${name}")
}

# Shaped first: the first-started Chrome wedged its renderer on load in two runs.
start_chrome "${SHAPED_NAME}"
start_chrome "${HOST_NAME}"
HOST_IP="$(container_ip "${HOST_NAME}")"
SHAPED_IP="$(container_ip "${SHAPED_NAME}")"
wait_http "http://${HOST_IP}:9222/json/version" 45 || die "host Chrome CDP did not come up"
wait_http "http://${SHAPED_IP}:9222/json/version" 45 || die "shaped Chrome CDP did not come up"

DRIVER_ARGS=(
  --host-cdp "http://${HOST_IP}:9222"
  --shaped-cdp "http://${SHAPED_IP}:9222"
  --web-origin "${WEB_ORIGIN}"
  --out "${OUT}"
  --scenarios "${SCENARIOS}"
  --repeat "${REPEAT}"
  --recover "${RECOVER}"
)
if [ -n "${HOLD}" ]; then DRIVER_ARGS+=(--hold "${HOLD}"); fi

echo "measure-connection-mark: running driver (host=${HOST_IP} shaped=${SHAPED_IP} scenarios=${SCENARIOS} repeat=${REPEAT})"
DRIVER_RC=0
CM_SHAPED_CONTAINER="${SHAPED_NAME}" \
  CM_LIVEKIT_CONTAINER="${LK_NAME}" \
  CM_TC_SHAPED_SIDECAR="${TC_SHAPED_NAME}" \
  CM_TC_LIVEKIT_SIDECAR="${TC_LIVEKIT_NAME}" \
  CM_CREATED_SIDECARS_FILE="${TMP_DIR}/created-sidecars.txt" \
  CM_RUN_TOKEN="${RUN_TOKEN}" \
  CM_SHAPED_IP="${SHAPED_IP}" \
  CM_IMAGE="${IMG_CHROME}" \
  setsid bun "${REPO_ROOT}/deploy/lib/connection_mark_driver.ts" "${DRIVER_ARGS[@]}" &
DRIVER_PID=$!
wait "${DRIVER_PID}" || DRIVER_RC=$?
DRIVER_PID=""

# Keep the server and Vite logs with the evidence; the trap deletes the temp dir they live in.
cp "${TMP_DIR}/server.log" "${OUT}/server.log" 2>/dev/null || true
cp "${TMP_DIR}/vite.log" "${OUT}/vite.log" 2>/dev/null || true

if [ -f "${OUT}/summary.md" ]; then
  echo "--- ${OUT}/summary.md ---"
  cat "${OUT}/summary.md"
else
  echo "measure-connection-mark: driver produced no summary.md (exit ${DRIVER_RC})" >&2
  DRIVER_RC=1
fi
exit "${DRIVER_RC}"
