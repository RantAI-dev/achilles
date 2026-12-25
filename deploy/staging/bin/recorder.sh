#!/usr/bin/env bash
# Operator CLI for the standalone Rust recorder compose project (docs/staging.md).
# Runs under the same lock as deploy.sh, rollback.sh, restore.sh and backup.sh.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

SCRATCH_VOLUME="${STG_RECORDER_PROJECT}_recorder-compose-scratch"

usage() {
  cat >&2 <<'EOF'
usage: recorder.sh {up|down|status} [--force]
EOF
}

cmd="${1:-}"
force=0
shift || true
case "$cmd" in
  up|down|status) ;;
  -h|--help) usage; exit 0 ;;
  *) usage; exit 2 ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --force)
      [ "$cmd" != "status" ] || { usage; exit 2; }
      force=1
      ;;
    *) usage; exit 2 ;;
  esac
  shift
done

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"

validate_up() {
  local img rec_uid mem_var mem_val cpu_var cpu_val cores pg_cid has_consents
  stg_check_recording_log_key required || exit 1

  img="$(env_get ACHILLES_RECORDER_IMAGE)"
  [ -n "$img" ] || stg_die "ACHILLES_RECORDER_IMAGE is not set in $STG_ENV_FILE"
  RECORDER_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null || true)"
  [ -n "$RECORDER_IMAGE_ID" ] || stg_die "recorder image $img is not loaded locally; load it with docker load"

  for mem_var in ACHILLES_RECORDER_CAPTURE_MEM_LIMIT ACHILLES_RECORDER_COMPOSE_MEM_LIMIT; do
    mem_val="$(env_get "$mem_var")"
    [ -n "$mem_val" ] || continue
    [[ "$mem_val" =~ ^[1-9][0-9]*[bBkKmMgG]?$ ]] \
      || stg_die "invalid $mem_var in $STG_ENV_FILE: expected a positive size such as 384m or 2g"
  done

  cores="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
  for cpu_var in ACHILLES_RECORDER_CAPTURE_CPUS ACHILLES_RECORDER_COMPOSE_CPUS; do
    cpu_val="$(env_get "$cpu_var")"
    [ -n "$cpu_val" ] || continue
    { [[ "$cpu_val" =~ ^[0-9]+(\.[0-9]+)?$ ]] && awk -v v="$cpu_val" -v c="$cores" 'BEGIN { exit !(v > 0 && v <= c) }'; } \
      || stg_die "invalid $cpu_var in $STG_ENV_FILE: expected a number above 0 and at most $cores"
  done

  rec_uid="$(env_get ACHILLES_RECORDER_UID)"
  rec_uid="${rec_uid:-10005}"
  [[ "$rec_uid" =~ ^[1-9][0-9]*$ ]] \
    || stg_die "invalid ACHILLES_RECORDER_UID in $STG_ENV_FILE: must be a positive non-zero integer"

  docker network inspect "$STG_NETWORK" >/dev/null 2>&1 \
    || stg_die "app network $STG_NETWORK does not exist; start the app stack first"

  pg_cid="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=postgres" 2>/dev/null | head -n1)"
  [ -n "$pg_cid" ] || stg_die "postgres container for $STG_PROJECT is not running"

  has_consents="$(stg_compose exec -T postgres psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d achilles \
    -c "SELECT CASE WHEN to_regclass('public.meeting_recording_consents') IS NOT NULL THEN 1 ELSE 0 END;" \
    </dev/null 2>/dev/null | tr -d '[:space:]')" \
    || stg_die "could not query postgres for meeting_recording_consents"
  [ "$has_consents" = "1" ] \
    || stg_die "table public.meeting_recording_consents is missing; run the server migrations first"
}

check_unfinished_gate() {
  local count
  count="$(stg_rust_recordings_count unfinished)" || count="unknown"
  if [ "$count" = "unknown" ] || [ "$count" -gt 0 ]; then
    if [ "$force" -eq 1 ]; then
      stg_log "warning: --force proceeding over $count unfinished rust recording(s)"
      return 0
    fi
    stg_die "refusing: $count unfinished rust recording(s) (pass --force to override)"
  fi
}

cleanup_failed_up() {
  stg_recorder_ctl down --remove-orphans >/dev/null 2>&1 \
    || stg_log "warning: failed to stop recorder after failure"
  docker volume rm -f "$SCRATCH_VOLUME" >/dev/null 2>&1 \
    || stg_log "warning: failed to remove scratch volume $SCRATCH_VOLUME after failure"
}

check_started_services() {
  local settle_s="${ACHILLES_RECORDER_SETTLE_SECONDS:-5}" svc cid state running restarts
  sleep "$settle_s"
  for svc in recorder-capture recorder-compose; do
    cid="$(docker ps -aq --filter "label=com.docker.compose.project=$STG_RECORDER_PROJECT" \
      --filter "label=com.docker.compose.service=$svc" 2>/dev/null | head -n1)"
    state=""
    if [ -n "$cid" ]; then
      state="$(docker inspect --format '{{.State.Running}} {{.RestartCount}}' "$cid" 2>/dev/null || true)"
    fi
    running=""; restarts=""
    [ -n "$state" ] && read -r running restarts <<<"$state"
    if [ "$running" != "true" ] || [ "$restarts" != "0" ]; then
      stg_recorder_ctl logs --no-color --tail 20 "$svc" 2>&1 | tail -n 20 \
        | sed "s/^/achilles-staging: $svc: /" >&2 || true
      cleanup_failed_up
      stg_die "$svc did not stay running without restarts (state='${state:-missing}'); recorder was stopped again"
    fi
  done
}

cmd_up() {
  RECORDER_IMAGE_ID=""
  validate_up
  check_unfinished_gate
  if ! stg_recorder_has_containers; then
    docker volume rm -f "$SCRATCH_VOLUME" >/dev/null 2>&1 \
      || stg_log "warning: failed to remove stale scratch volume $SCRATCH_VOLUME"
  fi
  if ! stg_recorder_compose up -d --wait --wait-timeout 60 >/dev/null 2>&1; then
    cleanup_failed_up
    stg_die "recorder failed to start and was stopped again; check docker compose -p $STG_RECORDER_PROJECT logs"
  fi
  check_started_services
  printf 'recorder up image=%s\n' "$RECORDER_IMAGE_ID"
}

cmd_down() {
  check_unfinished_gate
  stg_recorder_ctl down --remove-orphans >/dev/null 2>&1 || stg_die "recorder down failed"
  docker volume rm -f "$SCRATCH_VOLUME" >/dev/null 2>&1 \
    || stg_die "recorder containers were removed, but failed to remove scratch volume $SCRATCH_VOLUME"
  printf 'recorder down\n'
}

cmd_status() {
  local count img_id="" svc_out
  count="$(stg_rust_recordings_count unfinished)" || count="unknown"
  svc_out="$(stg_recorder_ctl ps --all --format '{{.Service}} {{.State}}' 2>/dev/null || true)"
  if [ -z "$svc_out" ]; then
    printf 'services=none\n'
  else
    printf '%s\n' "$svc_out"
  fi
  if stg_recorder_has_containers; then
    local cid
    cid="$(docker ps -aq --filter "label=com.docker.compose.project=$STG_RECORDER_PROJECT" 2>/dev/null | head -n1)"
    [ -n "$cid" ] && img_id="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
  fi
  if [ -z "$img_id" ]; then
    local img
    img="$(env_get ACHILLES_RECORDER_IMAGE)"
    [ -n "$img" ] && img_id="$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null || true)"
  fi
  printf 'image=%s\n' "${img_id:-none}"
  printf 'unfinished_rust_recordings=%s\n' "$count"
}

stg_lock
case "$cmd" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
esac
