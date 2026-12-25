#!/usr/bin/env bash
# Staging auto-updater tick (docs/staging.md; plan W1-10 E1-E6).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
# shellcheck source=media.sh
. "$(dirname "$0")/media.sh"

# Starts PostgreSQL and makes sure the service name `postgres` resolves to it. When this up
# recreates the network (an IPAM change, docs/staging.md), Compose reattaches the running container
# without its alias and migrate cannot find the database; recreating the container brings it back.
up_postgres() {
  local id
  stg_compose up -d --wait postgres >/dev/null 2>&1 || return 1
  id="$(stg_compose ps -q postgres 2>/dev/null | head -n1)"
  [ -n "$id" ] || return 1
  stg_container_has_dns_name postgres "$id" && return 0
  stg_log "postgres is not reachable by its service name; recreating its container"
  stg_compose up -d --wait --no-deps --force-recreate postgres >/dev/null 2>&1 || return 1
  id="$(stg_compose ps -q postgres 2>/dev/null | head -n1)"
  [ -n "$id" ] && stg_container_has_dns_name postgres "$id"
}

restore_checkout_and_release() {
  local sha="$1"
  [ -n "$sha" ] || return 0
  stg_release_set "$sha"
  git -C "$STG_REPO" checkout --detach "$sha" >/dev/null 2>&1 || true
}

restore_pre_migrate() {
  local sha="$1"
  if [ -n "$sha" ]; then
    restore_checkout_and_release "$sha"
    stg_up -d --wait --remove-orphans || true
    stg_edge_reload || true
  fi
}

mark_failed() {
  local sha="$1" reason="$2"
  stg_media_wait_clear
  stg_state_set failed-sha "$sha"
  stg_state_set last-deploy "$(date -u +%Y-%m-%dT%H:%M:%SZ) $sha $reason"
}

probe_stack() {
  local host="$1" port="$2" ca_file="$3"
  local base_url="https://${host}:${port}"
  local timeout="${ACHILLES_PROBE_TIMEOUT_SECONDS:-60}"
  local deadline=$((SECONDS + timeout))
  local ready_body page_body

  while :; do
    if [ ! -s "$ca_file" ]; then
      stg_compose cp "caddy:$STG_CADDY_ROOT_IN_CONTAINER" "$ca_file" >/dev/null 2>&1 || rm -f "$ca_file"
    fi
    if [ -s "$ca_file" ]; then
      if ready_body="$(curl -fsS --max-time 5 --cacert "$ca_file" "$base_url/ready" 2>/dev/null)" \
        && printf '%s' "$ready_body" | jq -e '.status == "ok"' >/dev/null 2>&1 \
        && page_body="$(curl -fsS --max-time 5 --cacert "$ca_file" "$base_url/" 2>/dev/null)" \
        && [[ "$page_body" == *'id="root"'* ]]; then
        return 0
      fi
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      return 1
    fi
    sleep 2
  done
}

prune_repo_images() {
  local repo="$1" keep_cur="$2" keep_prev="$3"
  local ref tag
  while IFS= read -r ref; do
    [ -n "$ref" ] || continue
    tag="${ref#"$repo:"}"
    [ "$tag" != "$ref" ] || continue
    case "$tag" in
      "<none>"|"$STG_MOVING_TAG"|"sha-$keep_cur") continue ;;
    esac
    if [ -n "$keep_prev" ] && [ "$tag" = "sha-$keep_prev" ]; then
      continue
    fi
    docker image rm "$ref" >/dev/null 2>&1 || true
  done < <(docker image ls --format '{{.Repository}}:{{.Tag}}' "$repo" 2>/dev/null || true)
}

# True when container for service $1 holds ACHILLES_S3_ENDPOINT=$2. Only that one env key
# is read out of the container; the full environment is never printed. A trailing slash on
# the container value is ignored (install.sh refuses one in staging.env, but a hand-edited
# env or an older compose interpolation must not fail a correct apply over punctuation).
verify_s3_endpoint() {
  local svc="$1" want="$2" cid got
  cid="$(stg_compose ps -q "$svc" 2>/dev/null | head -n1)"
  [ -n "$cid" ] || return 1
  got="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$cid" 2>/dev/null \
    | sed -n 's/^ACHILLES_S3_ENDPOINT=//p' | head -n1)"
  while [ "${got%/}" != "$got" ]; do got="${got%/}"; done
  [ "$got" = "$want" ]
}

# True when the rendered egress.yaml already carries the endpoint and Egress S3 access
# key staging.env now holds. The egress binary reads only egress.yaml, never its container
# env, so its env proving nothing is expected here: the file is the proof. Neither value
# is printed on a mismatch.
verify_egress_yaml() {
  local want_endpoint="$1" want_key egress_file got_endpoint got_key rc=0
  egress_file="$STG_ETC/egress.yaml"
  command -v jq >/dev/null 2>&1 || return 1
  [ -r "$egress_file" ] || return 1
  # The key stays out of the trace: bash -x prints every assignment and comparison with its value.
  stg_xtrace_off
  want_key="$(env_get ACHILLES_EGRESS_S3_ACCESS_KEY_ID)"
  got_endpoint="$(jq -r '.storage.s3.endpoint // ""' "$egress_file" 2>/dev/null)" || rc=1
  got_key="$(jq -r '.storage.s3.access_key // ""' "$egress_file" 2>/dev/null)" || rc=1
  while [ "${got_endpoint%/}" != "$got_endpoint" ]; do got_endpoint="${got_endpoint%/}"; done
  [ "$rc" -eq 0 ] && [ "$got_endpoint" = "$want_endpoint" ] && [ "$got_key" = "$want_key" ] || rc=1
  stg_xtrace_restore
  return "$rc"
}

# Applies the running release's compose.yaml and staging.env to the live stack without a
# new deploy: a timer tick at the deployed sha does nothing, so switching S3 mode (or
# rotating the R2 keys that egress.yaml holds) needs this explicit apply. Holds the lock
# (caller took it), defers over live media sessions like a media-changing deploy (exit 75,
# nothing applied), and verifies afterwards that the server container holds the expected
# endpoint and, when Egress is on, that egress.yaml matches staging.env.
reconcile_stack() {
  local release_sha reconcile_host reconcile_port want_endpoint changing sessions egress_on
  release_sha="$(stg_release_sha)"
  [ -n "$release_sha" ] || stg_die "reconcile: no release recorded in $STG_RELEASE_FILE"
  reconcile_host="$(env_get ACHILLES_STAGING_HOST)"
  reconcile_port="$(env_get ACHILLES_APP_PORT)"; reconcile_port="${reconcile_port:-8443}"
  [ -n "$reconcile_host" ] || stg_die "reconcile: ACHILLES_STAGING_HOST is not set in $STG_ENV_FILE"
  stg_check_recording_config || exit 1
  stg_check_media_server || exit 1
  stg_check_media_image || exit 1

  egress_on=0
  stg_egress_enabled && egress_on=1
  changing="$(stg_media_services_changing "$release_sha")"
  if [ -n "$changing" ] || [ "$egress_on" -eq 1 ]; then
    sessions="$(stg_live_media_sessions)"
    if [ "$sessions" = "unknown" ] || [ "$sessions" -gt 0 ]; then
      stg_log "reconcile deferred: applying would restart media over $sessions live media sessions; nothing was applied, re-run when sessions=0"
      exit 75
    fi
  fi

  stg_log "reconciling stack for release $release_sha"
  stg_up -d --wait --remove-orphans || stg_die "reconcile: compose up failed"
  if [ "$egress_on" -eq 1 ]; then
    # egress.yaml is a bind-mounted file, so a keys or endpoint change rendered into it
    # does not change the compose hash: recreate Egress so it reloads the file.
    stg_compose up -d --wait --force-recreate --no-deps egress >/dev/null 2>&1 \
      || stg_die "reconcile: egress recreate failed"
  fi
  stg_edge_reload || true

  local probe_tmp ca_file
  probe_tmp="$(mktemp -d)"
  ca_file="$probe_tmp/caddy-root.crt"
  if ! probe_stack "$reconcile_host" "$reconcile_port" "$ca_file"; then
    rm -rf "$probe_tmp"
    stg_die "reconcile: readiness probe failed"
  fi
  rm -rf "$probe_tmp"

  want_endpoint="$(env_get ACHILLES_S3_ENDPOINT)"
  want_endpoint="${want_endpoint%/}"
  [ -n "$want_endpoint" ] || want_endpoint="http://seaweedfs:8333"
  verify_s3_endpoint server "$want_endpoint" \
    || stg_die "reconcile: server container does not hold ACHILLES_S3_ENDPOINT=$want_endpoint; the apply did not take"
  if [ "$egress_on" -eq 1 ]; then
    verify_egress_yaml "$want_endpoint" \
      || stg_die "reconcile: $STG_ETC/egress.yaml does not match staging.env (S3 endpoint or Egress access key); run install.sh to re-render egress.yaml, then reconcile again"
  fi
  # Clear the media-wait clock only when it was counting for this same release; a wait
  # anchored to another sha belongs to a deploy of that sha and keeps its own clock.
  local wait_rec wait_sha
  wait_rec="$(stg_state_get media-wait-since)"
  if [ -n "$wait_rec" ]; then
    read -r _ wait_sha <<<"$wait_rec"
    [ "$wait_sha" = "$release_sha" ] && stg_media_wait_clear
  fi
  stg_log "reconciled $release_sha (ACHILLES_S3_ENDPOINT=$want_endpoint verified)"
}

now_override=0
media_status=0
case "${1:-}" in
  "") ;;
  --retry)
    [ $# -eq 1 ] || stg_die "usage: deploy.sh [--retry|--unpin|--now|--media-status|--reconcile]"
    stg_lock
    stg_state_clear failed-sha
    stg_media_wait_clear
    stg_log "cleared failed-sha"
    exit 0
    ;;
  --unpin)
    [ $# -eq 1 ] || stg_die "usage: deploy.sh [--retry|--unpin|--now|--media-status|--reconcile]"
    stg_lock
    stg_state_clear pinned
    stg_media_wait_clear
    stg_log "cleared pinned"
    exit 0
    ;;
  --reconcile)
    [ $# -eq 1 ] || stg_die "usage: deploy.sh [--retry|--unpin|--now|--media-status|--reconcile]"
    stg_lock
    reconcile_stack
    exit $?
    ;;
  --now)
    [ $# -eq 1 ] || stg_die "usage: deploy.sh [--retry|--unpin|--now|--media-status|--reconcile]"
    now_override=1
    ;;
  --media-status)
    [ $# -eq 1 ] || stg_die "usage: deploy.sh [--retry|--unpin|--now|--media-status|--reconcile]"
    media_status=1
    ;;
  *)
    stg_die "usage: deploy.sh [--retry|--unpin|--now|--media-status|--reconcile]"
    ;;
esac

if [ "$media_status" -eq 1 ]; then
  stg_check_media_server || true
  sessions="$(stg_live_media_sessions)"
  current_sha="$(stg_state_get current-sha)"
  docker pull "$STG_SERVER_IMAGE:$STG_MOVING_TAG" >/dev/null 2>&1 || true
  target_sha="$(docker image inspect --format "{{ index .Config.Labels \"$STG_REVISION_LABEL\" }}" "$STG_SERVER_IMAGE:$STG_MOVING_TAG" 2>/dev/null | tr -d '[:space:]')"
  if ! [[ "$target_sha" =~ ^[0-9a-fA-F]{7,64}$ ]]; then
    target_sha="$current_sha"
  fi
  printf 'sessions=%s current=%s target=%s\n' "$sessions" "${current_sha:-none}" "${target_sha:-none}"
  if [ -n "$target_sha" ] && [ -d "$STG_REPO/.git" ]; then
    if ! git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null; then
      git -C "$STG_REPO" fetch --prune origin >/dev/null 2>&1 || true
      git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null \
        || git -C "$STG_REPO" fetch origin "$target_sha" >/dev/null 2>&1 || true
    fi
    if git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null; then
      diff_out="$(stg_media_services_diff "$target_sha")"
      if [ -n "$diff_out" ]; then
        printf '%s\n' "$diff_out"
      else
        printf 'changing=none\n'
      fi
    fi
  fi
  exit 0
fi

if ! stg_lock --try; then
  stg_log "lock busy; skipping tick"
  exit 0
fi

if stg_state_has pinned; then
  stg_log "pinned ($(stg_state_get pinned)); skipping tick"
  exit 0
fi

staging_host="$(env_get ACHILLES_STAGING_HOST)"
app_port="$(env_get ACHILLES_APP_PORT)"
app_port="${app_port:-8443}"
[ -n "$staging_host" ] || stg_die "ACHILLES_STAGING_HOST is not set in $STG_ENV_FILE"
max_wait="$(env_get ACHILLES_MEDIA_WAIT_MINUTES)"
max_wait="${max_wait:-120}"
[[ "$max_wait" =~ ^(0|[1-9][0-9]{0,5})$ ]] || stg_die "invalid ACHILLES_MEDIA_WAIT_MINUTES in $STG_ENV_FILE: $max_wait"
stg_check_recording_config || exit 1
stg_check_media_server || exit 1
stg_check_media_image || exit 1

stg_log "checking $STG_SERVER_IMAGE:$STG_MOVING_TAG"
if ! docker pull "$STG_SERVER_IMAGE:$STG_MOVING_TAG" >/dev/null; then
  stg_die "failed to pull $STG_SERVER_IMAGE:$STG_MOVING_TAG"
fi

target_sha="$(docker image inspect --format "{{ index .Config.Labels \"$STG_REVISION_LABEL\" }}" "$STG_SERVER_IMAGE:$STG_MOVING_TAG" | tr -d '[:space:]')"
[[ "$target_sha" =~ ^[0-9a-fA-F]{7,64}$ ]] || stg_die "missing or invalid revision label on $STG_SERVER_IMAGE:$STG_MOVING_TAG"

current_sha="$(stg_state_get current-sha)"
failed_sha="$(stg_state_get failed-sha)"

if [ -n "$current_sha" ] && [ "$target_sha" = "$current_sha" ]; then
  stg_media_wait_clear
  stg_log "already at $current_sha"
  exit 0
fi

if [ -n "$failed_sha" ] && [ "$target_sha" = "$failed_sha" ]; then
  stg_media_wait_clear
  stg_log "skipping failed sha $failed_sha (run deploy.sh --retry to clear)"
  exit 0
fi

if [ ! -d "$STG_REPO/.git" ]; then
  mkdir -p "$(dirname "$STG_REPO")"
  git clone --filter=blob:none "$STG_REPO_URL" "$STG_REPO" >/dev/null 2>&1 || stg_die "failed to clone $STG_REPO_URL"
fi

git -C "$STG_REPO" fetch --prune origin >/dev/null 2>&1 || stg_die "git fetch failed"
if ! git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null; then
  git -C "$STG_REPO" fetch origin "$target_sha" >/dev/null 2>&1 || stg_die "git fetch $target_sha failed"
fi
git -C "$STG_REPO" cat-file -e "${target_sha}^{commit}" 2>/dev/null || stg_die "commit $target_sha not found in $STG_REPO"

if [ -n "$current_sha" ]; then
  if git -C "$STG_REPO" merge-base --is-ancestor "$target_sha" "$current_sha"; then
    stg_media_wait_clear
    stg_log "refusing backward move: $target_sha is an ancestor of $current_sha"
    exit 0
  fi
fi

stg_check_media_release "$target_sha" "to deploy" || exit 1

docker pull "$STG_SERVER_IMAGE:sha-$target_sha" >/dev/null || stg_die "failed to pull $STG_SERVER_IMAGE:sha-$target_sha"
docker pull "$STG_WEB_IMAGE:sha-$target_sha" >/dev/null || stg_die "failed to pull $STG_WEB_IMAGE:sha-$target_sha"

media_wait_timed_out=0
if [ -n "$current_sha" ]; then
  if [ "$now_override" -eq 0 ] && [ "$max_wait" -gt 0 ]; then
    changing="$(stg_media_services_changing "$target_sha")"
    if [ -n "$changing" ]; then
      sessions="$(stg_live_media_sessions)"
      if [ "$sessions" = "unknown" ] || [ "$sessions" -gt 0 ]; then
        now_epoch="$(date -u +%s)"
        wait_rec="$(stg_state_get media-wait-since)"
        start_epoch=""
        wait_sha=""
        if [ -n "$wait_rec" ]; then
          read -r start_epoch wait_sha _ <<<"$wait_rec"
        fi
        if ! [[ "$start_epoch" =~ ^[0-9]+$ ]] || [ "$wait_sha" != "$current_sha" ]; then
          start_epoch="$now_epoch"
          stg_state_set media-wait-since "$start_epoch $current_sha"
        fi
        elapsed_sec=$((10#$now_epoch - 10#$start_epoch))
        if [ "$elapsed_sec" -lt $((10#$max_wait * 60)) ]; then
          elapsed_min=$((elapsed_sec / 60))
          changing_line="$(printf '%s' "$changing" | tr '\n' ' ' | sed 's/ *$//')"
          stg_log "deferring $target_sha: $changing_line would restart; $sessions live media sessions; waited $elapsed_min of $max_wait min"
          stg_state_set last-deploy "$(date -u +%Y-%m-%dT%H:%M:%SZ) $target_sha deferred-media"
          exit 0
        fi
        media_wait_timed_out=1
        stg_log "warning: deploying $target_sha over $sessions live media sessions after $max_wait min"
      else
        stg_media_wait_clear
      fi
    else
      stg_media_wait_clear
    fi
  else
    stg_media_wait_clear
  fi

  stg_release_set "$current_sha"
  git -C "$STG_REPO" checkout --detach "$current_sha" >/dev/null 2>&1 || stg_die "failed to checkout $current_sha"
  if ! up_postgres; then
    restore_pre_migrate "$current_sha"
    stg_die "postgres failed to start on $current_sha before pre-deploy dump"
  fi
  dump_ts="$(date -u +%Y%m%dT%H%M%SZ)"
  dump_file="$STG_BACKUPS/pre-deploy-${dump_ts}-${target_sha}.dump"
  stg_log "taking pre-deploy dump $dump_file"
  if ! stg_pg_dump "$dump_file" </dev/null; then
    restore_pre_migrate "$current_sha"
    stg_die "pre-deploy dump failed before deploying $target_sha"
  fi
fi

stg_release_set "$target_sha"
if ! git -C "$STG_REPO" checkout --detach "$target_sha" >/dev/null 2>&1; then
  restore_pre_migrate "$current_sha"
  stg_die "failed to checkout $target_sha"
fi

if ! stg_validate_caddyfile "$staging_host"; then
  restore_checkout_and_release "$current_sha"
  mark_failed "$target_sha" "fail-caddyfile"
  stg_die "Caddyfile validation failed for $target_sha"
fi

if ! up_postgres; then
  restore_pre_migrate "$current_sha"
  stg_die "postgres failed to start for $target_sha"
fi

stg_log "running migrations for $target_sha"
# compose run reads stdin, so it gets /dev/null. On failure the last lines of migrate's own output
# reach the journal: they are the error and the migrations log, never the DSN (it rides the
# environment) and never a mail link (only `serve` sends mail).
migrate_out="$(mktemp)"
if ! stg_compose run --rm --no-deps server migrate </dev/null >"$migrate_out" 2>&1; then
  tail -n 20 "$migrate_out" | sed 's/^/achilles-staging: migrate: /' >&2
  rm -f "$migrate_out"
  mark_failed "$target_sha" "fail-migrate"
  stg_die "migrate failed for $target_sha"
fi
rm -f "$migrate_out"

stg_log "starting stack for $target_sha"
if ! stg_up -d --wait --remove-orphans; then
  mark_failed "$target_sha" "fail-up"
  stg_die "compose up failed for $target_sha"
fi

if ! stg_edge_reload; then
  mark_failed "$target_sha" "fail-reload"
  stg_die "caddy reload failed for $target_sha"
fi

probe_tmp="$(mktemp -d)"
trap 'rm -rf "${probe_tmp:-}"' EXIT
ca_file="$probe_tmp/caddy-root.crt"

stg_log "probing https://${staging_host}:${app_port}/ready and /"
if ! probe_stack "$staging_host" "$app_port" "$ca_file"; then
  mark_failed "$target_sha" "fail-probe"
  stg_die "readiness probe failed for $target_sha"
fi

if [ -n "$current_sha" ]; then
  stg_state_set previous-sha "$current_sha"
fi
stg_state_set current-sha "$target_sha"
stg_state_clear failed-sha
stg_media_wait_clear
if [ "$media_wait_timed_out" -eq 1 ]; then
  stg_state_set last-deploy "$(date -u +%Y-%m-%dT%H:%M:%SZ) $target_sha ok media-wait-timeout"
else
  stg_state_set last-deploy "$(date -u +%Y-%m-%dT%H:%M:%SZ) $target_sha ok"
fi

prune_repo_images "$STG_SERVER_IMAGE" "$target_sha" "$current_sha"
prune_repo_images "$STG_WEB_IMAGE" "$target_sha" "$current_sha"

stg_log "deployed $target_sha"
