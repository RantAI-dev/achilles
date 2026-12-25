# Media-aware deploy, Caddy validation/reload, and volume ownership helpers (docs/staging.md).
# Sourced after lib.sh by deploy.sh, rollback.sh, and install.sh.
# shellcheck shell=bash
# shellcheck disable=SC2034 # STG_MEDIA_SERVICES is read by callers and tests

STG_MEDIA_SERVICES=(caddy livekit egress valkey seaweedfs)
# Kept separate from STG_MEDIA_SERVICES so the protected check in deploy/staging/tests/media_wait_test.sh stays unchanged.
STG_RECORDER_SERVICES=(recorder-capture recorder-compose)
STG_CADDY_DEFAULT_IMAGE="caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0"

stg_compose_service_image() {
  local svc="$1" compose_file="${2:-$STG_COMPOSE_FILE}"
  [ -f "$compose_file" ] || return 0
  awk -v svc="$svc" '
    /^services:/ { in_s = 1; next }
    /^[a-zA-Z0-9_-]+:/ { in_s = 0 }
    in_s && $0 ~ "^  " svc ":[[:space:]]*$" { in_c = 1; next }
    in_s && in_c && /^  [a-zA-Z0-9_-]+:[[:space:]]*$/ { in_c = 0 }
    in_s && in_c && $1 == "image:" { print $2; exit }
  ' "$compose_file"
}

stg_compose_caddy_image() {
  local img
  img="$(stg_compose_service_image caddy "${1:-$STG_COMPOSE_FILE}")"
  printf '%s\n' "${img:-$STG_CADDY_DEFAULT_IMAGE}"
}

stg_media_wait_clear() {
  stg_state_clear media-wait-since
}

# Inspects running media services against $target_sha's compose.yaml without mutating $STG_REPO or
# $STG_RELEASE_FILE. Mode "names" prints one service per line; "diff" prints "<svc> running=<h> target=<h>".
stg_media_services_inspect() {
  local target_sha="$1" mode="${2:-names}"
  local svc cid running_svcs=() running_cids=()
  for svc in "${STG_MEDIA_SERVICES[@]}" "${STG_RECORDER_SERVICES[@]}"; do
    cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
      --filter="label=com.docker.compose.service=$svc" 2>/dev/null | head -n1)"
    if [ -n "$cid" ]; then
      running_svcs+=("$svc")
      running_cids+=("$cid")
    fi
  done
  [ "${#running_svcs[@]}" -gt 0 ] || return 0

  local tmp_dir tmp_compose tmp_release extra=() active_services i target_hash running_hash
  tmp_dir="$(mktemp -d)"
  tmp_compose="$tmp_dir/compose.yaml"
  tmp_release="$tmp_dir/release.env"
  if ! git -C "$STG_REPO" show "$target_sha:deploy/staging/compose.yaml" >"$tmp_compose" 2>/dev/null; then
    rm -rf "$tmp_dir"
    for svc in "${running_svcs[@]}"; do
      if [ "$mode" = diff ]; then
        printf '%s running=unknown target=unknown\n' "$svc"
      else
        printf '%s\n' "$svc"
      fi
    done
    return 0
  fi

  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$target_sha" >"$tmp_release"
  if stg_egress_enabled; then
    extra+=(--profile egress)
  fi
  if stg_recorder_enabled; then
    extra+=(--profile recorder)
  fi
  if ! stg_external_s3_enabled; then
    extra+=(--profile seaweedfs)
  fi

  active_services="$(ACHILLES_STAGING_ETC="$STG_ETC" ACHILLES_REGISTRY="$STG_REGISTRY" \
    docker compose -p "$STG_PROJECT" -f "$tmp_compose" --project-directory "$STG_REPO/deploy/staging" \
      "${extra[@]}" --env-file "$STG_ENV_FILE" --env-file "$tmp_release" config --services 2>/dev/null || true)"
  if [ -z "$active_services" ]; then
    rm -rf "$tmp_dir"
    for svc in "${running_svcs[@]}"; do
      if [ "$mode" = diff ]; then
        printf '%s running=unknown target=unknown\n' "$svc"
      else
        printf '%s\n' "$svc"
      fi
    done
    return 0
  fi

  for ((i = 0; i < ${#running_svcs[@]}; i++)); do
    svc="${running_svcs[$i]}"
    cid="${running_cids[$i]}"
    running_hash="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.config-hash" }}' "$cid" 2>/dev/null || true)"
    [ "$running_hash" = "<no value>" ] && running_hash=""

    if ! grep -qxF -- "$svc" <<<"$active_services"; then
      if [ "$mode" = diff ]; then
        printf '%s running=%s target=absent\n' "$svc" "${running_hash:-unknown}"
      else
        printf '%s\n' "$svc"
      fi
      continue
    fi

    target_hash="$(ACHILLES_STAGING_ETC="$STG_ETC" ACHILLES_REGISTRY="$STG_REGISTRY" \
      docker compose -p "$STG_PROJECT" -f "$tmp_compose" --project-directory "$STG_REPO/deploy/staging" \
        "${extra[@]}" --env-file "$STG_ENV_FILE" --env-file "$tmp_release" config --hash "$svc" 2>/dev/null \
      | awk -v s="$svc" '$1 == s { print $2; exit }')"

    if [ -z "$running_hash" ] || [ -z "$target_hash" ] || [ "$running_hash" != "$target_hash" ]; then
      if [ "$mode" = diff ]; then
        printf '%s running=%s target=%s\n' "$svc" "${running_hash:-unknown}" "${target_hash:-unknown}"
      else
        printf '%s\n' "$svc"
      fi
    fi
  done

  rm -rf "$tmp_dir"
}

stg_media_services_changing() {
  stg_media_services_inspect "$1" names
}

stg_media_services_diff() {
  stg_media_services_inspect "$1" diff
}

# One Twirp POST to LiveKit with a short-lived token minted from the key and secret in $STG_ENV_FILE;
# prints the response body. The token is a bearer credential. The function body is a subshell, so
# its xtrace-off cannot leak into the caller, and bash -x prints neither token nor key.
stg_livekit_twirp() (
  local service_path="$1" body="$2" twirp_url="$3" jwt
  stg_xtrace_off
  jwt="$(STG_ENV_FILE="$STG_ENV_FILE" python3 - <<'PY' 2>/dev/null
import base64, hashlib, hmac, json, os, time

env_path = os.environ.get("STG_ENV_FILE", "")
vals = {}
with open(env_path, "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.rstrip("\r\n")
        if "=" in line:
            k, _, v = line.partition("=")
            if k not in vals:
                vals[k] = v

api_key = vals.get("ACHILLES_LIVEKIT_API_KEY", "")
api_secret = vals.get("ACHILLES_LIVEKIT_API_SECRET", "")
if not api_key or not api_secret:
    raise SystemExit(1)

def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")

now = int(time.time())
header = b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode("utf-8"))
payload = b64url(json.dumps({
    "iss": api_key,
    "sub": "achilles-staging-deploy",
    "nbf": now - 10,
    "exp": now + 60,
    "video": {"roomList": True, "roomRecord": True},
}, separators=(",", ":")).encode("utf-8"))
signing_input = f"{header}.{payload}".encode("ascii")
sig = b64url(hmac.new(api_secret.encode("utf-8"), signing_input, hashlib.sha256).digest())
print(f"{header}.{payload}.{sig}")
PY
)" || return 1
  [ -n "$jwt" ] || return 1
  printf 'header = "Authorization: Bearer %s"\n' "$jwt" \
    | curl -fsS --max-time 5 -H "Content-Type: application/json" -d "$body" -K - \
      "${twirp_url}/twirp/livekit.${service_path}" 2>/dev/null
)

# Prints the count of active rust recordings (starting, recording, stopping) from PostgreSQL,
# covering hidden recorder participants and starting/stopping/takeover windows that
# RoomService/ListRooms may not count. Returns non-zero when PostgreSQL cannot answer.
stg_active_rust_recordings() {
  local pg_cid out
  pg_cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=postgres" 2>/dev/null | head -n1)"
  [ -n "$pg_cid" ] || return 1
  out="$(stg_compose exec -T postgres psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d achilles \
    -c "SELECT count(*) FROM meeting_recordings WHERE recorder_backend = 'rust' AND status IN ('starting', 'recording', 'stopping');" \
    </dev/null 2>/dev/null | tr -d '[:space:]')" || return 1
  [[ "$out" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$out"
}

# Prints total active LiveKit participants plus active/ending Egress jobs and active rust
# recordings, or "unknown" on error.
# Reads LiveKit credentials directly from $STG_ENV_FILE inside python3 and sends the JWT via
# curl -K - stdin so no secret or token ever rides a process argv.
stg_live_media_sessions() {
  local cid state running health twirp_url lk_ip rooms_json room_sessions egress_json egress_sessions recorder_cid recorder_svc rust_sessions
  cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=livekit" 2>/dev/null | head -n1)"
  if [ -z "$cid" ]; then
    printf '0\n'
    return 0
  fi

  state="$(docker inspect --format '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || true)"
  if [ -z "$state" ]; then
    printf 'unknown\n'
    return 0
  fi
  read -r running health <<<"$state"
  if [ "$running" != "true" ] || [ "$health" = "unhealthy" ]; then
    printf '0\n'
    return 0
  fi

  twirp_url="${ACHILLES_LIVEKIT_TWIRP_URL:-}"
  if [ -z "$twirp_url" ]; then
    lk_ip="$(docker inspect --format "{{with index .NetworkSettings.Networks \"$STG_NETWORK\"}}{{.IPAddress}}{{end}}" "$cid" 2>/dev/null || true)"
    lk_ip="${lk_ip:-10.203.71.11}"
    twirp_url="http://${lk_ip}:7880"
  fi
  twirp_url="${twirp_url%/}"

  rooms_json="$(stg_livekit_twirp RoomService/ListRooms '{}' "$twirp_url")" || {
    printf 'unknown\n'
    return 0
  }
  room_sessions="$(printf '%s' "$rooms_json" \
    | jq -er 'if ((.rooms // []) | type) != "array" then error else [(.rooms // [])[] | (.num_participants // .numParticipants // 0) | if (type == "number" and . >= 0 and floor == .) then . else error end] | add // 0 end' 2>/dev/null)" || {
    printf 'unknown\n'
    return 0
  }
  [[ "$room_sessions" =~ ^[0-9]+$ ]] || { printf 'unknown\n'; return 0; }

  egress_sessions=0
  if stg_egress_enabled; then
    egress_json="$(stg_livekit_twirp Egress/ListEgress '{"active":true}' "$twirp_url")" || {
      printf 'unknown\n'
      return 0
    }
    egress_sessions="$(printf '%s' "$egress_json" \
      | jq -er 'if ((.items // []) | type) != "array" then error else [(.items // [])[] | select((.status // "EGRESS_STARTING") | . == "EGRESS_STARTING" or . == "EGRESS_ACTIVE" or . == "EGRESS_ENDING" or . == 0 or . == 1 or . == 2)] | length end' 2>/dev/null)" || {
      printf 'unknown\n'
      return 0
    }
    [[ "$egress_sessions" =~ ^[0-9]+$ ]] || { printf 'unknown\n'; return 0; }
  fi

  rust_sessions=0
  if stg_recorder_enabled; then
    rust_sessions="$(stg_active_rust_recordings)" || {
      printf 'unknown\n'
      return 0
    }
    [[ "$rust_sessions" =~ ^[0-9]+$ ]] || { printf 'unknown\n'; return 0; }
  else
    recorder_cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
      --filter="label=com.docker.compose.service=recorder-capture" 2>/dev/null | head -n1)"
    if [ -n "$recorder_cid" ]; then
      # Confirm the container label in case a caller's docker ps stub ignores --filter.
      recorder_svc="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.service" }}' "$recorder_cid" 2>/dev/null || true)"
      if [ "$recorder_svc" = "recorder-capture" ]; then
        rust_sessions="$(stg_active_rust_recordings)" || {
          printf 'unknown\n'
          return 0
        }
        [[ "$rust_sessions" =~ ^[0-9]+$ ]] || { printf 'unknown\n'; return 0; }
      fi
    fi
  fi

  printf '%d\n' "$((10#$room_sessions + 10#$egress_sessions + 10#$rust_sessions))"
}

# Validates deploy/staging/edge/Caddyfile offline before migrate/up.
stg_validate_caddyfile() {
  local staging_host="$1" caddy_image
  [ -f "$STG_REPO/deploy/staging/edge/Caddyfile" ] || return 0
  caddy_image="$(stg_compose_caddy_image "$STG_COMPOSE_FILE")"
  [ -n "$caddy_image" ] || return 1
  docker image inspect "$caddy_image" >/dev/null 2>&1 \
    || docker pull "$caddy_image" >/dev/null 2>&1 \
    || return 1
  docker run --rm \
    --user "${ACHILLES_CADDY_UID:-10001}:${ACHILLES_CADDY_UID:-10001}" \
    --read-only --tmpfs=/tmp \
    -e XDG_DATA_HOME=/tmp -e XDG_CONFIG_HOME=/tmp \
    -e "ACHILLES_STAGING_HOST=$staging_host" \
    -v "$STG_REPO/deploy/staging/edge:/etc/caddy:ro" \
    "$caddy_image" \
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1
}

# Reloads edge Caddy in-place without dropping open WebSockets or streams.
stg_edge_reload() {
  local cid
  cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=caddy" 2>/dev/null | head -n1)"
  [ -n "$cid" ] || return 0
  stg_compose exec -T caddy wget -q -O /dev/null http://127.0.0.1:2019/config/ </dev/null >/dev/null 2>&1 || return 0
  if ! stg_compose exec -T caddy test -r /etc/caddy/Caddyfile </dev/null >/dev/null 2>&1; then
    stg_log "caddy /etc/caddy/Caddyfile is unreadable (stale bind mount after rollback); recreate caddy when no meeting is live"
    return 0
  fi
  stg_compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null >/dev/null 2>&1
}

# Creates a Compose-labeled volume if absent and chowns /data to owner (uid:gid) mode 700.
stg_ensure_owned_volume() {
  local vol_key="$1" owner="$2" image="$3" dry_run="${4:-0}"
  local vol_name="${STG_PROJECT}_${vol_key}"
  if [ "$dry_run" -eq 1 ]; then
    printf '[dry-run] ensure docker volume %s with labels com.docker.compose.project=%s com.docker.compose.volume=%s\n' \
      "$vol_name" "$STG_PROJECT" "$vol_key"
    printf '[dry-run] chown -R %s /data && chmod 700 /data inside %s as root\n' \
      "$owner" "$image"
    return 0
  fi
  if ! docker volume inspect "$vol_name" >/dev/null 2>&1; then
    docker volume create \
      --label "com.docker.compose.project=${STG_PROJECT}" \
      --label "com.docker.compose.volume=${vol_key}" \
      "$vol_name" >/dev/null
    stg_log "created volume $vol_name"
  else
    stg_log "volume $vol_name already exists"
  fi
  docker run --rm --user 0:0 --entrypoint /bin/sh -v "${vol_name}:/data" "$image" \
    -c "chown -R ${owner} /data && chmod 700 /data"
  stg_log "set ownership ${owner} mode 700 on volume $vol_name"
}
