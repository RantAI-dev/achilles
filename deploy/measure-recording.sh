#!/usr/bin/env bash
# Measures LiveKit RoomComposite Egress recording quality, resource headroom, API latency, and
# backup/download concurrency against a capped local stack (4 CPU / 8 GB) or an external target.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER_PY="${SCRIPT_DIR}/lib/measure_recording.py"
# shellcheck source=staging/bin/lib.sh
. "${SCRIPT_DIR}/staging/bin/lib.sh"

IMG_POSTGRES="pgvector/pgvector:pg16"
IMG_SEAWEEDFS="chrislusf/seaweedfs:3.97"
IMG_VALKEY="valkey/valkey:9.2.2-alpine@sha256:ae04a5023e8dcdcf6aee74542ca38e1e55769bad888e7b2fb99c232b6a63b21a"
IMG_LIVEKIT="livekit/livekit-server:v1.13.11"
IMG_EGRESS="livekit/egress:v1.15.0@sha256:ac244a40268ce1dd1510fbff6eb529609ec68aceff1602343f79be8ca08c355b"
IMG_LK_CLI="livekit/livekit-cli:v2.20.1"

MODE="local"
DURATION_RAW="60m"
WIDTH=1280
HEIGHT=720
FPS=20
VIDEO_BITRATE=1200
AUDIO_BITRATE=128
STACK_CPUSET="0-3"
LOAD_CPUSET="4-7"
STACK_MEM_GB=8
EGRESS_CPUS="3.0"
EGRESS_CPU_SHARES=256
EGRESS_MEM="2560m"
EGRESS_MAX_MEM="2.0"
EGRESS_THREADS=3
EGRESS_CAP_DROP="true"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
PREFIX="achilles-w3119-measure-${RUN_ID}"
LIVEKIT_URL=""
LIVEKIT_RTC_URL=""
S3_ENDPOINT=""
EGRESS_S3_ENDPOINT=""
S3_BUCKET=""
S3_REGION="${S3_REGION:-}"  # default applied after --env-file, so ACHILLES_S3_REGION is honoured
API_URL=""
ENV_FILE=""
CA_CERT=""
NO_ROOM2=0
NO_BACKUP=0
KEEP_MP4=""
KEEP_S3_OBJECT=0
DRY_RUN=0
EGRESS_S3_AK=""
EGRESS_S3_SK=""
OMIT_S3_OVERRIDE=0
CA_ARGS=()
CA_DOCKER_ARGS=()

usage() {
  cat <<'EOF'
Usage: deploy/measure-recording.sh [OPTIONS]

Measures LiveKit RoomComposite Egress recording performance under load.

Options:
  --mode local|target           Run isolated capped local stack or target external stack (default: local)
  --duration <Ns|Nm|Nh>         Measurement duration, e.g. 60s, 15m, 60m (default: 60m)
  --width <px>                  Recording video width (default: 1280)
  --height <px>                 Recording video height (default: 720)
  --fps <int>                   Recording framerate (default: 20)
  --video-bitrate <kbps>        Recording video bitrate in kbps (default: 1200)
  --audio-bitrate <kbps>        Recording audio bitrate in kbps (default: 128)
  --stack-cpuset <cpus>         CPU set for local stack containers (default: 0-3)
  --load-cpuset <cpus>          CPU set for load generator containers (default: 4-7)
  --stack-mem-gb <int>          Total local stack memory cap in GB (default: 8)
  --egress-cpus <float>         Egress container CPU limit (default: 3.0)
  --egress-cpu-shares <int>     Egress container CPU shares (default: 256)
  --egress-mem <size>           Egress container memory limit, e.g. 2560m (default: 2560m)
  --egress-max-mem <float>      Egress yaml cpu_cost.max_memory in GB (default: 2.0)
  --egress-threads <int>        Egress video_encoder_threads (default: 3)
  --egress-cap-drop true|false  Drop all capabilities on Egress container (default: true)
  --prefix <name>               Container/network name prefix (default: achilles-w3119-measure-<run-id>)
  --livekit-url <url>           Target LiveKit Twirp URL (required in target mode)
  --livekit-rtc-url <url>       Target URL for livekit-cli clients, e.g. via Caddy (target mode;
                                default: --livekit-url)
  --s3-endpoint <url>           Target S3 endpoint URL (required in target mode)
  --s3-bucket <name>            Target S3 bucket (required in target mode; the bucket Egress writes to)
  --egress-s3-endpoint <url>    S3 endpoint in the Egress request (target mode; giving it enables the
                                S3 override; without it LiveKit uses its egress.yaml storage.s3)
  --ca-cert <path>              CA root certificate for https targets, e.g. staging Caddy root.crt
  --keep-s3-object              Target mode: keep egress/measure/<run-id>.mp4 in S3 (default: delete at exit)
  --api-url <url>               API /ready endpoint URL (optional; local mode spawns probe if omitted)
  --env-file <path>             Env file with LIVEKIT_API_KEY, LIVEKIT_API_SECRET, S3_ACCESS_KEY_ID,
                                S3_SECRET_ACCESS_KEY (ACHILLES_* names also read). ACHILLES_EGRESS_S3_ACCESS_KEY_ID
                                and ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY give the scoped Egress key used only
                                when --egress-s3-endpoint enables the S3 override. In target mode without
                                --egress-s3-endpoint, the Egress request omits its S3 override and LiveKit
                                writes with its own storage.s3 from egress.yaml.
  --no-room2                    Skip Room 2 second meeting load in final third of duration
  --no-backup                   Skip PostgreSQL dump+restore concurrency check at end
  --keep-mp4 <path>             Copy downloaded MP4 to <path> for manual inspection
  --dry-run                     Validate args, print resolved config and plan, touch no Docker
  -h, --help                    Show this help and exit

Exit status (after a run): 0 = PASS, 1 = FAIL, 2 = INCOMPLETE.
EOF
}

die() { echo "measure-recording: $*" >&2; exit 2; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }

parse_duration_sec() {
  local raw="$1" num unit
  if [[ "$raw" =~ ^([0-9]+)$ ]]; then
    num="${BASH_REMATCH[1]}"; unit="s"
  elif [[ "$raw" =~ ^([0-9]+)([smh])$ ]]; then
    num="${BASH_REMATCH[1]}"; unit="${BASH_REMATCH[2]}"
  else
    return 1
  fi
  [ "$num" -gt 0 ] || return 1
  case "$unit" in s) echo "$num" ;; m) echo "$((num * 60))" ;; h) echo "$((num * 3600))" ;; esac
}

parse_mem_mb() {
  local raw="$1"
  if [[ "$raw" =~ ^([0-9]+)[mM]$ ]]; then
    [ "${BASH_REMATCH[1]}" -gt 0 ] && echo "${BASH_REMATCH[1]}" && return 0
  elif [[ "$raw" =~ ^([0-9]+)[gG]$ ]]; then
    [ "${BASH_REMATCH[1]}" -gt 0 ] && echo "$((BASH_REMATCH[1] * 1024))" && return 0
  fi
  return 1
}

need_val() { [ $# -ge 2 ] && [ -n "$2" ] || die "option $1 requires a non-empty value"; }
is_pos_int() { [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -gt 0 ]; }
is_pos_num() { [[ "$1" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v v="$1" 'BEGIN { exit !(v > 0) }'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --mode) need_val "$@"; MODE="$2"; shift 2 ;;
    --duration) need_val "$@"; DURATION_RAW="$2"; shift 2 ;;
    --width) need_val "$@"; WIDTH="$2"; shift 2 ;;
    --height) need_val "$@"; HEIGHT="$2"; shift 2 ;;
    --fps) need_val "$@"; FPS="$2"; shift 2 ;;
    --video-bitrate) need_val "$@"; VIDEO_BITRATE="$2"; shift 2 ;;
    --audio-bitrate) need_val "$@"; AUDIO_BITRATE="$2"; shift 2 ;;
    --stack-cpuset) need_val "$@"; STACK_CPUSET="$2"; shift 2 ;;
    --load-cpuset) need_val "$@"; LOAD_CPUSET="$2"; shift 2 ;;
    --stack-mem-gb) need_val "$@"; STACK_MEM_GB="$2"; shift 2 ;;
    --egress-cpus) need_val "$@"; EGRESS_CPUS="$2"; shift 2 ;;
    --egress-cpu-shares) need_val "$@"; EGRESS_CPU_SHARES="$2"; shift 2 ;;
    --egress-mem) need_val "$@"; EGRESS_MEM="$2"; shift 2 ;;
    --egress-max-mem) need_val "$@"; EGRESS_MAX_MEM="$2"; shift 2 ;;
    --egress-threads) need_val "$@"; EGRESS_THREADS="$2"; shift 2 ;;
    --egress-cap-drop) need_val "$@"; EGRESS_CAP_DROP="$2"; shift 2 ;;
    --prefix) need_val "$@"; PREFIX="$2"; shift 2 ;;
    --livekit-url) need_val "$@"; LIVEKIT_URL="$2"; shift 2 ;;
    --livekit-rtc-url) need_val "$@"; LIVEKIT_RTC_URL="$2"; shift 2 ;;
    --s3-endpoint) need_val "$@"; S3_ENDPOINT="$2"; shift 2 ;;
    --s3-bucket) need_val "$@"; S3_BUCKET="$2"; shift 2 ;;
    --egress-s3-endpoint) need_val "$@"; EGRESS_S3_ENDPOINT="$2"; shift 2 ;;
    --ca-cert) need_val "$@"; CA_CERT="$2"; shift 2 ;;
    --keep-s3-object) KEEP_S3_OBJECT=1; shift ;;
    --api-url) need_val "$@"; API_URL="$2"; shift 2 ;;
    --env-file) need_val "$@"; ENV_FILE="$2"; shift 2 ;;
    --no-room2) NO_ROOM2=1; shift ;;
    --no-backup) NO_BACKUP=1; shift ;;
    --keep-mp4) need_val "$@"; KEEP_MP4="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

case "$MODE" in local|target) ;; *) die "invalid --mode: $MODE (expected local or target)" ;; esac
DURATION_SEC="$(parse_duration_sec "$DURATION_RAW")" || die "invalid --duration: $DURATION_RAW"
is_pos_int "$WIDTH" || die "invalid --width: $WIDTH"
is_pos_int "$HEIGHT" || die "invalid --height: $HEIGHT"
is_pos_int "$FPS" || die "invalid --fps: $FPS"
is_pos_int "$VIDEO_BITRATE" || die "invalid --video-bitrate: $VIDEO_BITRATE"
is_pos_int "$AUDIO_BITRATE" || die "invalid --audio-bitrate: $AUDIO_BITRATE"
is_pos_int "$STACK_MEM_GB" || die "invalid --stack-mem-gb: $STACK_MEM_GB"
is_pos_num "$EGRESS_CPUS" || die "invalid --egress-cpus: $EGRESS_CPUS"
is_pos_int "$EGRESS_CPU_SHARES" || die "invalid --egress-cpu-shares: $EGRESS_CPU_SHARES"
EGRESS_MEM_MB="$(parse_mem_mb "$EGRESS_MEM")" || die "invalid --egress-mem: $EGRESS_MEM (use e.g. 2560m or 2g)"
is_pos_num "$EGRESS_MAX_MEM" || die "invalid --egress-max-mem: $EGRESS_MAX_MEM"
is_pos_int "$EGRESS_THREADS" || die "invalid --egress-threads: $EGRESS_THREADS"
case "$EGRESS_CAP_DROP" in true|false) ;; *) die "invalid --egress-cap-drop: $EGRESS_CAP_DROP" ;; esac
[[ "$PREFIX" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || die "invalid --prefix: $PREFIX"

if [ "$MODE" = "target" ]; then
  [ -n "$LIVEKIT_URL" ] || die "--livekit-url is required in target mode"
  [ -n "$S3_ENDPOINT" ] || die "--s3-endpoint is required in target mode"
  [ -n "$S3_BUCKET" ] || die "--s3-bucket is required in target mode"
else
  [ -z "$LIVEKIT_RTC_URL" ] || die "--livekit-rtc-url is only valid in target mode"
  [ -z "$EGRESS_S3_ENDPOINT" ] || die "--egress-s3-endpoint is only valid in target mode"
  [ "$KEEP_S3_OBJECT" -eq 0 ] || die "--keep-s3-object is only valid in target mode"
fi
if [ -n "$CA_CERT" ]; then
  [ -r "$CA_CERT" ] || die "cannot read --ca-cert: $CA_CERT"
  CA_CERT="$(realpath "$CA_CERT")"
  CA_ARGS=(--cacert "$CA_CERT")
  CA_DOCKER_ARGS=(-v "$CA_CERT:/certs/root.crt:ro" -e SSL_CERT_FILE=/certs/root.crt)
  export SSL_CERT_FILE="$CA_CERT"
fi

PG_MEM_MB=1536; SW_MEM_MB=1024; LK_MEM_MB=1024; VK_MEM_MB=256; API_MEM_MB=512
[ -n "$API_URL" ] && API_MEM_MB=128
STACK_BUDGET_MB=$((STACK_MEM_GB * 1024))
STACK_PLANNED_MB=$((PG_MEM_MB + SW_MEM_MB + LK_MEM_MB + VK_MEM_MB + EGRESS_MEM_MB + API_MEM_MB))
if [ "$MODE" = "local" ] && [ "$STACK_PLANNED_MB" -gt "$STACK_BUDGET_MB" ]; then
  die "local stack memory sum (${STACK_PLANNED_MB} MiB) exceeds --stack-mem-gb ${STACK_MEM_GB} (${STACK_BUDGET_MB} MiB)"
fi

load_env_file() {
  local file="$1" line key val
  # Every line of the file may hold a secret, so the loop runs with xtrace off (lib.sh).
  stg_xtrace_off
  [ -r "$file" ] || die "cannot read --env-file: $file"
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"; val="${line#*=}"
    val="${val%\"}"; val="${val#\"}"
    val="${val%\'}"; val="${val#\'}"
    case "$key" in
      LIVEKIT_API_KEY|LIVEKIT_API_SECRET|S3_ACCESS_KEY_ID|S3_SECRET_ACCESS_KEY|S3_REGION|\
      ACHILLES_LIVEKIT_API_KEY|ACHILLES_LIVEKIT_API_SECRET|ACHILLES_S3_ACCESS_KEY_ID|\
      ACHILLES_S3_SECRET_ACCESS_KEY|ACHILLES_S3_REGION|ACHILLES_EGRESS_S3_ACCESS_KEY_ID|\
      ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY)
        export "${key}=${val}" ;;
    esac
  done <"$file"
  stg_xtrace_restore
}

# The region is resolved after the env file, so ACHILLES_S3_REGION there is not shadowed.
[ -n "$ENV_FILE" ] && load_env_file "$ENV_FILE"
S3_REGION="${S3_REGION:-${ACHILLES_S3_REGION:-us-east-1}}"
stg_xtrace_off
EGRESS_S3_AK="${ACHILLES_EGRESS_S3_ACCESS_KEY_ID:-}"
EGRESS_S3_SK="${ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY:-}"
stg_xtrace_restore
# Target mode always omits the S3 override unless --egress-s3-endpoint was given explicitly:
# staging egress.yaml already has the scoped key and internal endpoint, while the public
# --s3-endpoint (Caddy, self-signed) would break Egress uploads.
if [ "$MODE" = "target" ] && [ -z "$EGRESS_S3_ENDPOINT" ]; then
  OMIT_S3_OVERRIDE=1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  cat <<EOF
measure-recording dry-run plan
==============================
Mode:              $MODE
Duration:          ${DURATION_RAW} (${DURATION_SEC}s)
Video:             ${WIDTH}x${HEIGHT} @ ${FPS}fps, ${VIDEO_BITRATE} kbps (H264_MAIN)
Audio:             ${AUDIO_BITRATE} kbps (AAC)
Room 2:            $([ "$NO_ROOM2" -eq 1 ] && echo "disabled" || echo "enabled (final 1/3 = $((DURATION_SEC / 3))s)")
Backup check:      $([ "$NO_BACKUP" -eq 1 ] && echo "disabled" || echo "enabled")
Load cpuset:       $LOAD_CPUSET
EOF
  if [ "$MODE" = "local" ]; then
    cat <<EOF
Stack prefix:      $PREFIX
Stack cpuset:      $STACK_CPUSET
Stack memory cap:  ${STACK_PLANNED_MB} MiB <= ${STACK_BUDGET_MB} MiB (${STACK_MEM_GB} GB)
  postgres:        ${PG_MEM_MB}m (${IMG_POSTGRES})
  seaweedfs:       ${SW_MEM_MB}m (${IMG_SEAWEEDFS})
  valkey:          ${VK_MEM_MB}m (${IMG_VALKEY})
  livekit:         ${LK_MEM_MB}m (${IMG_LIVEKIT})
  egress:          ${EGRESS_MEM} (${IMG_EGRESS}, cpus=${EGRESS_CPUS}, shares=${EGRESS_CPU_SHARES}, max_mem=${EGRESS_MAX_MEM}G, threads=${EGRESS_THREADS}, cap_drop=${EGRESS_CAP_DROP})
  api/webhook:     ${API_MEM_MB}m (${IMG_POSTGRES})
Load CLI image:    ${IMG_LK_CLI}
EOF
  else
    cat <<EOF
Target LiveKit:    $LIVEKIT_URL
Target RTC URL:    ${LIVEKIT_RTC_URL:-$LIVEKIT_URL} (livekit-cli clients)
Target S3:         ${S3_ENDPOINT}/${S3_BUCKET} (region: ${S3_REGION})
Egress S3:         $(if [ "$OMIT_S3_OVERRIDE" -eq 1 ]; then echo "omitted (LiveKit uses egress.yaml storage.s3 via --omit-s3-override)"; else echo "${EGRESS_S3_ENDPOINT:-$S3_ENDPOINT} ($([ -n "$EGRESS_S3_AK" ] && echo scoped || echo admin) key)"; fi)
CA certificate:    ${CA_CERT:-<system roots>}
Keep S3 object:    $([ "$KEEP_S3_OBJECT" -eq 1 ] && echo yes || echo no)
Target API:        ${API_URL:-<none>}
Env file:          ${ENV_FILE:-<from environment>}
EOF
  fi
  cat <<'EOF'
Planned steps:
  1. Generate synthetic 1080p scrolling screen-share (.h264) and continuous tone (.ogg)
  2. Start stack (local mode) and 5s container cgroup/memory/swap sampler
  3. Start Room 1 load-test (4 pub/4 sub, 720p, speaker simulation) + 1080p screen-sharer
  4. Start RoomComposite Egress recording (speaker layout, MP4 to S3, disable_manifest=true)
  5. Run light API traffic (~2 req/s) + Room 2 load-test in final 1/3 of duration
  6. StopEgress -> wait completion -> parallel pg_dump/restore & S3 Range 206 + SHA-256 hash
  7. Analyze MP4 (ffprobe PTS drops, silencedetect, moov-before-mdat) & Prometheus metrics
  8. Render Markdown pass/fail summary + per-container resource/throttling table
EOF
  exit 0
fi

for bin in docker ffmpeg ffprobe jq curl python3 realpath; do
  command -v "$bin" >/dev/null 2>&1 || die "required tool not found: $bin"
done
[ -f "$HELPER_PY" ] || die "missing helper script: $HELPER_PY"
# Refuse to reuse a live run's prefix: cleanup removes <prefix>-room* containers by name.
existing_names="$(docker ps -a --format '{{.Names}}' 2>/dev/null || true)"
if grep -q "^${PREFIX}-" <<<"$existing_names"; then
  die "containers with prefix ${PREFIX}- already exist; refusing to reuse another run's prefix (pass --prefix <unique-name>)"
fi

# shellcheck source=lib/measure_recording_stack.sh
. "${SCRIPT_DIR}/lib/measure_recording_stack.sh"

# The credentials below are read and checked with xtrace off, so bash -x prints none of them.
stg_xtrace_off
if [ "$MODE" = "target" ]; then
  LIVEKIT_API_KEY="${LIVEKIT_API_KEY:-${ACHILLES_LIVEKIT_API_KEY:-}}"
  LIVEKIT_API_SECRET="${LIVEKIT_API_SECRET:-${ACHILLES_LIVEKIT_API_SECRET:-}}"
  S3_ACCESS_KEY_ID="${S3_ACCESS_KEY_ID:-${ACHILLES_S3_ACCESS_KEY_ID:-}}"
  S3_SECRET_ACCESS_KEY="${S3_SECRET_ACCESS_KEY:-${ACHILLES_S3_SECRET_ACCESS_KEY:-}}"
  [ -n "$LIVEKIT_API_KEY" ] || die "LIVEKIT_API_KEY is required in target mode"
  [ -n "$LIVEKIT_API_SECRET" ] || die "LIVEKIT_API_SECRET is required in target mode"
  [ -n "$S3_ACCESS_KEY_ID" ] || die "S3_ACCESS_KEY_ID is required in target mode"
  [ -n "$S3_SECRET_ACCESS_KEY" ] || die "S3_SECRET_ACCESS_KEY is required in target mode"
  export LIVEKIT_API_KEY LIVEKIT_API_SECRET S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY
fi
stg_xtrace_restore

WORKDIR="$(mktemp -d)"
chmod 700 "$WORKDIR"
STOP_FILE="$WORKDIR/stop"
NET_NAME="${PREFIX}-net"

BG_PIDS=()
CONTAINERS_CREATED=()
EGRESS_ID=""
EGRESS_STOPPED=0
EGRESS_TERMINAL=0
MP4_KEY=""
SAMPLER_PID=""
SAMPLER_RC=""
ROOM1_LOAD_RC=""
ROOM2_LOAD_RC=""
EXPECTED_LOADTESTS=1

# shellcheck disable=SC2329 # invoked via the EXIT/INT/TERM trap below
cleanup() {
  local rc=$?
  touch "$STOP_FILE" >/dev/null 2>&1 || true
  for p in "${BG_PIDS[@]}"; do kill "$p" >/dev/null 2>&1 || true; done
  [ -n "$SAMPLER_PID" ] && kill "$SAMPLER_PID" >/dev/null 2>&1 || true
  # A run that ends before its normal StopEgress still stops its Egress, so nothing keeps recording.
  if [ -n "$EGRESS_ID" ] && [ "$EGRESS_STOPPED" -eq 0 ] && [ -n "$LIVEKIT_URL" ]; then
    timeout 10 python3 -B "$HELPER_PY" stop-egress --livekit-url "$LIVEKIT_URL" --egress-id "$EGRESS_ID" >/dev/null 2>&1 || true
  fi
  # Egress may still be finalising the upload; deleting the object now could race it, so wait
  # for a terminal state even when stop-egress ran but wait-egress was interrupted.
  if [ "$MODE" = "target" ] && [ "$KEEP_S3_OBJECT" -eq 0 ] && [ -n "$EGRESS_ID" ] && [ "$EGRESS_TERMINAL" -eq 0 ] && [ -n "$LIVEKIT_URL" ]; then
    if timeout 95 python3 -B "$HELPER_PY" wait-egress --livekit-url "$LIVEKIT_URL" --egress-id "$EGRESS_ID" --states EGRESS_COMPLETE,EGRESS_FAILED,EGRESS_ABORTED,EGRESS_LIMIT_REACHED --timeout 90 >/dev/null 2>&1; then
      EGRESS_TERMINAL=1
    fi
  fi
  if [ "$MODE" = "target" ] && [ "$KEEP_S3_OBJECT" -eq 0 ] && [ -n "$EGRESS_ID" ]; then
    if [ "$EGRESS_TERMINAL" -eq 1 ]; then
      local del_code
      del_code="$(curl_s3_auth | timeout 30 curl -sS -o /dev/null -w '%{http_code}' -X DELETE --max-time 20 "${CA_ARGS[@]}" \
        --aws-sigv4 "aws:amz:${S3_REGION}:s3" -K - "${S3_ENDPOINT%/}/${S3_BUCKET}/${MP4_KEY}" 2>/dev/null || true)"
      case "$del_code" in
        2*|404) ;;
        *) log "warning: S3 DELETE ${S3_ENDPOINT%/}/${S3_BUCKET}/${MP4_KEY} returned HTTP ${del_code:-<curl error>}" ;;
      esac
    else
      log "warning: egress_id=${EGRESS_ID} did not reach a terminal state within 90s; not deleting s3://${S3_BUCKET}/${MP4_KEY} (remove it once Egress finishes uploading)"
    fi
  fi
  for c in "${CONTAINERS_CREATED[@]}"; do docker rm -fv "$c" >/dev/null 2>&1 || true; done
  docker rm -fv "${PREFIX}-room1-load" "${PREFIX}-room1-screen" "${PREFIX}-room2-load" "${PREFIX}-restore-test" >/dev/null 2>&1 || true
  [ "$MODE" = "local" ] && docker network rm "$NET_NAME" >/dev/null 2>&1 || true
  rm -rf "$WORKDIR"
  exit "$rc"
}
trap cleanup EXIT INT TERM

rand_hex() { python3 -B -c "import secrets; print(secrets.token_hex($1))"; }

curl_s3_auth() {
  local esc_id esc_sec
  stg_xtrace_off
  esc_id="$(printf '%s' "$S3_ACCESS_KEY_ID" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  esc_sec="$(printf '%s' "$S3_SECRET_ACCESS_KEY" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_id" "$esc_sec"
  stg_xtrace_restore
}

run_api_loop() {
  local out_file="$WORKDIR/api_latencies.txt" err_file="$WORKDIR/api_errors.txt"
  : >"$out_file"; : >"$err_file"
  [ -n "$API_URL" ] || return 0
  (
    while [ ! -f "$STOP_FILE" ]; do
      # A probe counts only when curl exits 0 and returns a 2xx status; anything else is one error.
      probe_rc=0
      probe="$(curl -sS -o /dev/null -w '%{http_code} %{time_total}' --max-time 5 "${CA_ARGS[@]}" "$API_URL" 2>/dev/null)" || probe_rc=$?
      read -r probe_code probe_s <<<"$probe"
      if [ "$probe_rc" -eq 0 ] && [[ "$probe_code" =~ ^2[0-9][0-9]$ ]]; then
        awk -v t="$probe_s" 'BEGIN { printf "%.3f\n", t * 1000 }' >>"$out_file"
      else
        printf '1\n' >>"$err_file"
      fi
      sleep 0.5
    done
  ) &
  BG_PIDS+=("$!")
}

# The screen share is a Unix socket served by the host, not a file in the container: `lk room join`
# unpublishes a file track after its 20 s of video, but a stream from a socket runs until stopped.
start_screen_stream() {
  local sock="$WORKDIR/media/screen.sock"
  python3 -B "$HELPER_PY" stream-h264-loop --file "$WORKDIR/media/screen.h264" \
    --socket "$sock" --stop-file "$STOP_FILE" --stats-file "$WORKDIR/screen_stream_stats.json" &
  BG_PIDS+=("$!")
  wait_until "screen stream socket ${sock}" 5 test -S "$sock"
}

generate_media

WEBHOOK_URL=""; PROM_URL=""; STACK_CONTAINERS=""; LIMITS_JSON="{}"
if [ "$MODE" = "local" ]; then
  write_local_configs; start_local_stack
  CLI_LIVEKIT_URL="http://livekit:7880"; S3_EGRESS_ENDPOINT="http://seaweedfs:8333"; CLI_NET_ARGS=(--network "$NET_NAME")
else
  CLI_LIVEKIT_URL="${LIVEKIT_RTC_URL:-$LIVEKIT_URL}"; S3_EGRESS_ENDPOINT="${EGRESS_S3_ENDPOINT:-$S3_ENDPOINT}"; CLI_NET_ARGS=(--network host)
fi

stg_xtrace_off
( umask 077; printf 'LIVEKIT_URL=%s\nLIVEKIT_API_KEY=%s\nLIVEKIT_API_SECRET=%s\n' "$CLI_LIVEKIT_URL" "$LIVEKIT_API_KEY" "$LIVEKIT_API_SECRET" >"$WORKDIR/lk-cli.env" )
stg_xtrace_restore

if [ -n "$STACK_CONTAINERS" ]; then
  python3 -B "$HELPER_PY" sample-loop --containers "$STACK_CONTAINERS" --output "$WORKDIR/samples.jsonl" \
    --swap-baseline "$WORKDIR/swap_base.json" --stop-file "$STOP_FILE" --interval 5 &
  SAMPLER_PID="$!"
else
  PYTHONPATH="${SCRIPT_DIR}/lib" python3 -B -c "import measure_recording_metrics as m, json; print(json.dumps(m.read_host_swap()))" >"$WORKDIR/swap_base.json"
fi

ROOM1="measure-room1-${RUN_ID}"; ROOM2="measure-room2-${RUN_ID}"; MP4_KEY="egress/measure/${RUN_ID}.mp4"
LOAD_TOTAL_S=$((DURATION_SEC + 15))

start_screen_stream
log "starting Room 1 load-test (${ROOM1}) + 1080p screen-sharer on cpuset ${LOAD_CPUSET}..."
docker run -d --name "${PREFIX}-room1-load" "${CLI_NET_ARGS[@]}" \
  --cpuset-cpus="$LOAD_CPUSET" --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file "$WORKDIR/lk-cli.env" "${CA_DOCKER_ARGS[@]}" "$IMG_LK_CLI" \
  perf load-test --room "$ROOM1" --video-publishers 4 --audio-publishers 4 --subscribers 4 \
  --video-resolution high --layout speaker --simulate-speakers --duration "${LOAD_TOTAL_S}s" >/dev/null
run_screen_sharer "$ROOM1" "${CLI_NET_ARGS[@]}"
wait_for_room "$ROOM1"

log "starting RoomComposite Egress (${WIDTH}x${HEIGHT}@${FPS}fps, ${VIDEO_BITRATE}kbps, s3://${S3_BUCKET}/${MP4_KEY})..."
egress_s3_args=(); [ "$OMIT_S3_OVERRIDE" -eq 1 ] && egress_s3_args=(--omit-s3-override)
# The helper reads the S3 keys from its environment. bash -x would print that prefix, so xtrace is off.
stg_xtrace_off
EGRESS_ID="$(S3_ACCESS_KEY_ID="${EGRESS_S3_AK:-$S3_ACCESS_KEY_ID}" S3_SECRET_ACCESS_KEY="${EGRESS_S3_SK:-$S3_SECRET_ACCESS_KEY}" \
  python3 -B "$HELPER_PY" start-egress --livekit-url "$LIVEKIT_URL" --room "$ROOM1" \
  --width "$WIDTH" --height "$HEIGHT" --fps "$FPS" --video-bitrate "$VIDEO_BITRATE" --audio-bitrate "$AUDIO_BITRATE" \
  --filepath "$MP4_KEY" --s3-endpoint "$S3_EGRESS_ENDPOINT" --s3-bucket "$S3_BUCKET" --s3-region "$S3_REGION" \
  "${egress_s3_args[@]}")"
stg_xtrace_restore
log "egress started: ${EGRESS_ID}"

wh_args=(); [ -n "$WEBHOOK_URL" ] && wh_args=(--webhook-url "$WEBHOOK_URL")
python3 -B "$HELPER_PY" wait-egress --livekit-url "$LIVEKIT_URL" --egress-id "$EGRESS_ID" \
  --states EGRESS_ACTIVE --want-event egress_started "${wh_args[@]}" --timeout 45 >/dev/null
log "egress active for ${DURATION_SEC}s..."

run_api_loop

ROOM2_OFFSET=$(( (DURATION_SEC * 2) / 3 )); ROOM2_DUR=$((DURATION_SEC - ROOM2_OFFSET))
if [ "$NO_ROOM2" -eq 0 ] && [ "$ROOM2_DUR" -ge 5 ]; then
  sleep "$ROOM2_OFFSET"
  log "starting Room 2 load-test (${ROOM2}) for final ${ROOM2_DUR}s..."
  EXPECTED_LOADTESTS=2
  docker run -d --name "${PREFIX}-room2-load" "${CLI_NET_ARGS[@]}" \
    --cpuset-cpus="$LOAD_CPUSET" --user 65534:65534 --cap-drop ALL --security-opt no-new-privileges:true \
    --env-file "$WORKDIR/lk-cli.env" "${CA_DOCKER_ARGS[@]}" "$IMG_LK_CLI" \
    perf load-test --room "$ROOM2" --video-publishers 4 --audio-publishers 4 --subscribers 4 \
    --video-resolution high --layout speaker --duration "${ROOM2_DUR}s" >/dev/null
  sleep "$ROOM2_DUR"
else
  sleep "$DURATION_SEC"
fi

log "stopping Egress (${EGRESS_ID})..."
T_STOP0="$(python3 -B -c 'import time; print(time.monotonic())')"
python3 -B "$HELPER_PY" stop-egress --livekit-url "$LIVEKIT_URL" --egress-id "$EGRESS_ID" >/dev/null
EGRESS_STOPPED=1
python3 -B "$HELPER_PY" wait-egress --livekit-url "$LIVEKIT_URL" --egress-id "$EGRESS_ID" \
  --states EGRESS_COMPLETE --want-event egress_ended "${wh_args[@]}" --timeout 90 >/dev/null
EGRESS_TERMINAL=1
T_STOP1="$(python3 -B -c 'import time; print(time.monotonic())')"
STOP_UPLOAD_S="$(python3 -B -c "print(f'{${T_STOP1} - ${T_STOP0}:.3f}')")"

log "running concurrent S3 Range/SHA-256 download and PostgreSQL dump+restore check..."
MP4_LOCAL="$WORKDIR/recorded.mp4"; S3_OBJ_URL="${S3_ENDPOINT%/}/${S3_BUCKET}/${MP4_KEY}"
run_s3_verify_and_hash "$S3_OBJ_URL" "$MP4_LOCAL" & PID_S3="$!"
PID_BK=""; [ "$MODE" = "local" ] && [ "$NO_BACKUP" -eq 0 ] && { run_backup_check & PID_BK="$!"; }
wait "$PID_S3"
[ -n "$PID_BK" ] && wait "$PID_BK" || true

if [ -n "$KEEP_MP4" ]; then
  mkdir -p "$(dirname "$KEEP_MP4")"; cp -f "$MP4_LOCAL" "$KEEP_MP4"; log "saved recorded MP4 to $KEEP_MP4"
fi
[ -n "$PROM_URL" ] && { curl -fsS "$PROM_URL" >"$WORKDIR/prom_metrics.txt" 2>/dev/null || : >"$WORKDIR/prom_metrics.txt"; }

touch "$STOP_FILE"
if [ -n "$SAMPLER_PID" ]; then
  SAMPLER_RC=0
  wait "$SAMPLER_PID" >/dev/null 2>&1 || SAMPLER_RC=$?
  SAMPLER_PID=""
fi

ROOM1_LOAD_RC="$(collect_loadtest "${PREFIX}-room1-load" "$WORKDIR/loadtest_room1.out" 60)"
if docker inspect "${PREFIX}-room2-load" >/dev/null 2>&1; then
  ROOM2_LOAD_RC="$(collect_loadtest "${PREFIX}-room2-load" "$WORKDIR/loadtest_room2.out" 60)"
fi

python3 -B "$HELPER_PY" analyze-mp4 --mp4 "$MP4_LOCAL" --fps "$FPS" >"$WORKDIR/mp4_analysis.json"

BACKUP_OK_JSON="null"
[ -f "$WORKDIR/backup_ok" ] && BACKUP_OK_JSON="$(cat "$WORKDIR/backup_ok")"
case "$BACKUP_OK_JSON" in true|false) ;; *) BACKUP_OK_JSON="null" ;; esac
if [ "$MODE" = "local" ] && [ "$NO_BACKUP" -eq 0 ] && [ "$BACKUP_OK_JSON" = "null" ]; then
  BACKUP_OK_JSON="false"
fi
BACKUP_S="$(cat "$WORKDIR/backup_s" 2>/dev/null || echo 0)"; HASH_S="$(cat "$WORKDIR/hash_s" 2>/dev/null || echo 0)"
RANGE_206="$(cat "$WORKDIR/range_206" 2>/dev/null || echo false)"
SCREEN_SHARER_ERRORS_JSON="null"
if [ -f "$WORKDIR/screen_sharer_errors" ]; then
  SCREEN_SHARER_ERRORS_JSON="$(cat "$WORKDIR/screen_sharer_errors")"
  [[ "$SCREEN_SHARER_ERRORS_JSON" =~ ^[0-9]+$ ]] || SCREEN_SHARER_ERRORS_JSON=1
fi
SCREEN_STREAM_BYTES_JSON="null"
if [ -f "$WORKDIR/screen_stream_stats.json" ]; then
  SCREEN_STREAM_BYTES_JSON="$(python3 -B -c "import json,sys; print(int(json.load(open(sys.argv[1])).get('bytes_sent', 0)))" "$WORKDIR/screen_stream_stats.json" 2>/dev/null || echo null)"
  [[ "$SCREEN_STREAM_BYTES_JSON" =~ ^[0-9]+$ ]] || SCREEN_STREAM_BYTES_JSON="null"
fi
LOADTEST_RCS_JSON="[${ROOM1_LOAD_RC:-1}]"
[ -n "$ROOM2_LOAD_RC" ] && LOADTEST_RCS_JSON="[${ROOM1_LOAD_RC:-1}, ${ROOM2_LOAD_RC}]"

cat >"$WORKDIR/run_meta.json" <<EOF
{
  "run_id": "${RUN_ID}",
  "mode": "${MODE}",
  "stack_mem_gb": ${STACK_MEM_GB},
  "expected_duration_s": ${DURATION_SEC},
  "expected_loadtests": ${EXPECTED_LOADTESTS},
  "room1_load_rc": ${ROOM1_LOAD_RC:-1},
  "room2_load_rc": ${ROOM2_LOAD_RC:-null},
  "loadtest_rcs": ${LOADTEST_RCS_JSON},
  "screen_sharer_errors": ${SCREEN_SHARER_ERRORS_JSON},
  "screen_stream_bytes": ${SCREEN_STREAM_BYTES_JSON},
  "sampler_rc": ${SAMPLER_RC:-null},
  "stop_upload_s": ${STOP_UPLOAD_S},
  "hash_s": ${HASH_S},
  "backup_s": ${BACKUP_S},
  "backup_ok": ${BACKUP_OK_JSON},
  "range_206": ${RANGE_206},
  "limits_mb": ${LIMITS_JSON}
}
EOF

LOADTEST_ARGS=(); for lf in "$WORKDIR"/loadtest_room*.out; do [ -f "$lf" ] && LOADTEST_ARGS+=("$lf"); done
prom_args=(); [ -f "$WORKDIR/prom_metrics.txt" ] && prom_args=(--prom "$WORKDIR/prom_metrics.txt")

REPORT_RC=0
python3 -B "$HELPER_PY" report --meta "$WORKDIR/run_meta.json" --mp4-json "$WORKDIR/mp4_analysis.json" \
  --samples "$WORKDIR/samples.jsonl" --swap-baseline "$WORKDIR/swap_base.json" \
  "${prom_args[@]}" --api-latencies "$WORKDIR/api_latencies.txt" --api-errors "$WORKDIR/api_errors.txt" \
  --loadtests "${LOADTEST_ARGS[@]}" || REPORT_RC=$?
exit "$REPORT_RC"
