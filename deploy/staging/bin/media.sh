# Media-aware deploy, Caddy validation/reload, and volume ownership helpers (docs/staging.md).
# Sourced after lib.sh by deploy.sh, rollback.sh, and install.sh.
# shellcheck shell=bash
# shellcheck disable=SC2034 # STG_MEDIA_SERVICES is read by callers and tests

STG_MEDIA_SERVICES=(caddy livekit media egress valkey seaweedfs)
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
  for svc in "${STG_MEDIA_SERVICES[@]}"; do
    cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
      --filter="label=com.docker.compose.service=$svc" 2>/dev/null | head -n1)"
    if [ -n "$cid" ]; then
      running_svcs+=("$svc")
      running_cids+=("$cid")
    fi
  done
  [ "${#running_svcs[@]}" -gt 0 ] || return 0

  local tmp_dir tmp_compose tmp_release STG_PROFILE_ARGS active_services i target_hash running_hash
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
  stg_set_profile_args

  active_services="$(ACHILLES_STAGING_ETC="$STG_ETC" ACHILLES_REGISTRY="$STG_REGISTRY" \
    docker compose -p "$STG_PROJECT" -f "$tmp_compose" --project-directory "$STG_REPO/deploy/staging" \
      "${STG_PROFILE_ARGS[@]}" --env-file "$STG_ENV_FILE" --env-file "$tmp_release" config --services 2>/dev/null || true)"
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
        "${STG_PROFILE_ARGS[@]}" --env-file "$STG_ENV_FILE" --env-file "$tmp_release" config --hash "$svc" 2>/dev/null \
      | awk -v s="$svc" '$1 == s { print $2; exit }')"

    # An up also recreates a container when the tag now names another image, and the hash does not
    # show it. Only the media image is loaded by hand under a tag that can stay the same.
    if [ "$svc" = media ] && [ -n "$running_hash" ] && [ "$running_hash" = "$target_hash" ] \
      && ! stg_runs_media_image "$cid"; then
      running_hash="$running_hash(other-image)"
    fi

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

# True when container $1 runs the image that ACHILLES_MEDIA_IMAGE names now.
stg_runs_media_image() {
  local want got
  want="$(stg_local_image_id ACHILLES_MEDIA_IMAGE "media server")" || return 1
  got="$(docker inspect --format '{{.Image}}' "$1" 2>/dev/null)" || return 1
  [ "$got" = "$want" ]
}

# Fails when $STG_ENV_FILE chooses our own media server and its image is not on this host.
stg_check_media_image() {
  [ "$(stg_media_server)" = achilles ] || return 0
  stg_local_image_id ACHILLES_MEDIA_IMAGE "media server" >/dev/null
}

# Fails when $STG_ENV_FILE chooses our own media server and commit $1 cannot run it: its compose.yaml
# has no media service, so it would start LiveKit next to ours. $2 names the action in the message.
stg_check_media_release() {
  local target_compose
  [ "$(stg_media_server)" = achilles ] || return 0
  target_compose="$(git -C "$STG_REPO" show "$1:deploy/staging/compose.yaml" 2>/dev/null || true)"
  grep -Eq '^  media:' <<<"$target_compose" && return 0
  stg_log "refusing $2 $1 while ACHILLES_MEDIA_SERVER=achilles in $STG_ENV_FILE: its compose.yaml has no media service; switch back first with media-server.sh use livekit, then retry"
  return 1
}

# Prints what Docker says about container $1: stopped, restarting, starting, healthy, unhealthy, or
# unknown when it gave no answer. While Docker waits to restart a container, State.Running is true.
stg_container_state() {
  local state running="" health="" restarting=""
  state="$(docker inspect --format '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.Restarting}}' "$1" 2>/dev/null || true)"
  read -r running health restarting <<<"$state" || true
  case "$restarting $running $health" in
    true\ *) printf 'restarting\n' ;;
    *" false "*) printf 'stopped\n' ;;
    *" true healthy"|*" true unhealthy") printf '%s\n' "$health" ;;
    *" true "?*) printf 'starting\n' ;;
    *) printf 'unknown\n' ;;
  esac
}

stg_media_services_changing() {
  stg_media_services_inspect "$1" names
}

stg_media_services_diff() {
  stg_media_services_inspect "$1" diff
}

# One Twirp POST to the media server with a short-lived token minted from the key and secret in $STG_ENV_FILE;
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

# Prints the total of people in rooms on the media server that runs, plus active/ending Egress jobs and active rust
# recordings, or "unknown" on error.
# Reads LiveKit credentials directly from $STG_ENV_FILE inside python3 and sends the JWT via
# curl -K - stdin so no secret or token ever rides a process argv.
stg_live_media_sessions() {
  local svc cid="" lk_out twirp_url lk_ip rooms_json room_sessions egress_json egress_sessions rust_sessions backend rec_rc
  # Count active rust recordings before checking the media server's presence or health so a missing,
  # stopped or unhealthy one cannot hide an active rust recording or mask a database/inspect failure.
  rust_sessions=0
  backend="$(env_get ACHILLES_RECORDING_BACKEND)"
  if [ "$backend" = "rust" ]; then
    rust_sessions="$(stg_rust_recordings_count active)" || {
      printf 'unknown\n'
      return 0
    }
  else
    rec_rc=0
    stg_recorder_is_running || rec_rc=$?
    if [ "$rec_rc" -eq 2 ]; then
      printf 'unknown\n'
      return 0
    elif [ "$rec_rc" -eq 0 ]; then
      rust_sessions="$(stg_rust_recordings_count active)" || {
        printf 'unknown\n'
        return 0
      }
    fi
  fi

  # Whichever media server runs now, also when staging.env already names the other one.
  for svc in livekit media; do
    if ! lk_out="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
      --filter="label=com.docker.compose.service=$svc" 2>/dev/null)"; then
      printf 'unknown\n'
      return 0
    fi
    cid="$(head -n1 <<<"$lk_out")"
    [ -n "$cid" ] || continue
    case "$(stg_container_state "$cid")" in
      healthy|starting) break ;;
      unknown) printf 'unknown\n'; return 0 ;;
    esac
    cid=""
  done
  if [ -z "$cid" ]; then
    printf '%d\n' "$((10#$rust_sessions))"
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

  # Our own server has no Egress jobs and answers 501 to the question.
  egress_sessions=0
  if [ "$svc" = livekit ] && stg_egress_enabled; then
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
