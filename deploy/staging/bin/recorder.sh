#!/usr/bin/env bash
# Operator CLI for the standalone Rust recorder compose project (docs/staging.md).
# Runs under the same lock as deploy.sh, rollback.sh, restore.sh and backup.sh.
set -euo pipefail
# Keep original stderr open on fd 3 so the interrupt trap prints even during redirected commands.
exec 3>&2
# A log whose reader has gone (`| tee log` after Ctrl-C) must not end a clean-up half way.
trap '' PIPE
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
stg_log() { printf 'achilles-staging: %s\n' "$*" >&3 || true; }
stg_die() { stg_log "$*"; exit 1; }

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
  local img rec_uid mem_var mem_val cpu_var cpu_val cores pg_out pg_cid has_consents settle_s
  stg_check_recording_log_key required || exit 1

  settle_s="${ACHILLES_RECORDER_SETTLE_SECONDS:-5}"
  [[ "$settle_s" =~ ^(0|[1-9][0-9]?)$ ]] && [ "$((10#$settle_s))" -le 60 ] \
    || stg_die "invalid ACHILLES_RECORDER_SETTLE_SECONDS: expected a whole number from 0 to 60"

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

  pg_out="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=postgres" 2>/dev/null)" \
    || stg_die "could not list postgres container for $STG_PROJECT"
  pg_cid="$(head -n1 <<<"$pg_out")"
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
  if ! count="$(stg_rust_recordings_count unfinished)"; then
    count="unknown"
  fi
  if [ "$count" = "unknown" ] || [ "$count" -gt 0 ]; then
    if [ "$force" -eq 1 ]; then
      stg_log "warning: --force proceeding over $count unfinished rust recording(s)"
      return 0
    fi
    stg_die "refusing: $count unfinished rust recording(s) (pass --force to override)"
  fi
}

# Returns non-zero when `down` failed, so the containers may still be there.
cleanup_failed_up() {
  local down_rc=0
  stg_recorder_ctl down --remove-orphans >/dev/null 2>&1 \
    || { down_rc=1; stg_log "warning: failed to stop recorder after failure"; }
  docker volume rm -f "$SCRATCH_VOLUME" >/dev/null 2>&1 \
    || stg_log "warning: failed to remove scratch volume $SCRATCH_VOLUME after failure"
  return "$down_rc"
}

# The one end of a failed up. $2 is 1 when this up started or replaced a container and so may
# remove them. The last line says what was done, never what a container is doing now.
end_failed_up() {
  local msg="$1" may_cleanup="$2"
  [ "$may_cleanup" -eq 1 ] \
    || stg_die "$msg; recorder.sh did not stop the existing recorder — run recorder.sh status"
  cleanup_failed_up && stg_die "$msg; recorder was stopped again"
  stg_die "$msg; the recorder could not be stopped — run recorder.sh status, then recorder.sh down"
}

# Echoes the first container id for service $1, empty if none, or returns 1 if docker ps failed.
service_cid() {
  local out
  out="$(docker ps -aq --filter "label=com.docker.compose.project=$STG_RECORDER_PROJECT" \
    --filter "label=com.docker.compose.service=$1" 2>/dev/null)" || return 1
  head -n1 <<<"$out"
}

fail_started() {
  local svc="$1" msg="$2" may_cleanup="$3"
  if [ -n "$svc" ]; then
    stg_recorder_ctl logs --no-color --tail 20 "$svc" 2>&1 | tail -n 20 \
      | sed "s/^/achilles-staging: $svc: /" >&2 || true
  fi
  end_failed_up "$msg" "$may_cleanup"
}

check_started_services() {
  local had_containers="$1" settle_s="${ACHILLES_RECORDER_SETTLE_SECONDS:-5}"
  local svc cid state running restarts restarting changed=0 first_cleanup=0 may_fail_cleanup=0
  [ "$had_containers" -eq 0 ] && first_cleanup=1
  declare -A note_cid=() note_restarts=() now_cid=()

  for svc in recorder-capture recorder-compose; do
    may_fail_cleanup="$first_cleanup"
    [ "$changed" -eq 1 ] && may_fail_cleanup=1
    cid="$(service_cid "$svc")" || fail_started "$svc" "could not list $svc container" "$may_fail_cleanup"
    [ -n "$cid" ] || fail_started "$svc" "$svc container is missing after up" "$may_fail_cleanup"
    [ "$cid" != "${PREV_CID[$svc]:-}" ] && changed=1
    may_fail_cleanup="$first_cleanup"
    [ "$changed" -eq 1 ] && may_fail_cleanup=1
    state="$(docker inspect --format '{{.State.Running}} {{.RestartCount}} {{.State.Restarting}}' "$cid" 2>/dev/null)" \
      || fail_started "$svc" "could not inspect $svc container" "$may_fail_cleanup"
    running=""; restarts=""; restarting=""
    read -r running restarts restarting <<<"$state"
    [[ "$restarts" =~ ^[0-9]+$ ]] \
      || fail_started "$svc" "$svc reported invalid restart count" "$may_fail_cleanup"
    if [ "$running" != "true" ] || [ "$restarting" = "true" ]; then
      fail_started "$svc" "$svc is not running after up (state='$state')" "$may_fail_cleanup"
    fi
    if [ "$cid" != "${PREV_CID[$svc]:-}" ] && [ "$restarts" -gt 0 ]; then
      fail_started "$svc" "new $svc container already restarted (state='$state')" 1
    fi
    note_cid[$svc]="$cid"
    note_restarts[$svc]="$restarts"
  done

  # Close lock fd 9 in sleep so an interrupted up releases the deploy lock immediately.
  sleep "$settle_s" 9>&- &
  wait "$!" || true

  local may_cleanup=0
  if [ "$had_containers" -eq 0 ] || [ "$changed" -eq 1 ]; then
    may_cleanup=1
  fi
  # Both ids are read before either is judged: a change in one service lets a failure of the
  # other clean up too.
  for svc in recorder-capture recorder-compose; do
    now_cid[$svc]="$(service_cid "$svc")" \
      || fail_started "$svc" "could not list $svc container after settle" "$may_cleanup"
    [ "${now_cid[$svc]}" = "${note_cid[$svc]}" ] || may_cleanup=1
  done
  for svc in recorder-capture recorder-compose; do
    cid="${now_cid[$svc]}"
    [ -n "$cid" ] || fail_started "$svc" "$svc container disappeared after settle" "$may_cleanup"
    [ "$cid" = "${note_cid[$svc]}" ] \
      || fail_started "$svc" "$svc container changed during settle" "$may_cleanup"
    state="$(docker inspect --format '{{.State.Running}} {{.RestartCount}} {{.State.Restarting}}' "$cid" 2>/dev/null)" \
      || fail_started "$svc" "could not inspect $svc container after settle" "$may_cleanup"
    running=""; restarts=""; restarting=""
    read -r running restarts restarting <<<"$state"
    [[ "$restarts" =~ ^[0-9]+$ ]] \
      || fail_started "$svc" "$svc reported invalid restart count after settle" "$may_cleanup"
    if [ "$running" != "true" ] || [ "$restarting" = "true" ] || [ "$restarts" -gt "${note_restarts[$svc]}" ]; then
      fail_started "$svc" "$svc did not stay up cleanly (state='$state', started with restarts=${note_restarts[$svc]})" "$may_cleanup"
    fi
  done
}

# LiveKit reads this file only when it starts, and install.sh writes the address into it only once
# recorder containers exist, so on a first up this is a next step and not a failure.
warn_internal_address() {
  jq -e '.rtc.advertise_internal_ip == true' "$STG_ETC/livekit.yaml" >/dev/null 2>&1 \
    || stg_log "warning: $STG_ETC/livekit.yaml does not advertise the internal address, so recordings would have no media; run install.sh again, then restart LiveKit while no meeting runs"
}

cmd_up() {
  local had_rc=0 had_containers=0 svc cid up_out
  declare -gA PREV_CID=()
  RECORDER_IMAGE_ID=""
  validate_up
  check_unfinished_gate
  stg_recorder_has_containers || had_rc=$?
  if [ "$had_rc" -eq 2 ]; then
    stg_die "could not inspect recorder containers; refusing to touch scratch volume or start recorder"
  elif [ "$had_rc" -eq 0 ]; then
    had_containers=1
  fi
  for svc in recorder-capture recorder-compose; do
    cid="$(service_cid "$svc")" || stg_die "could not list existing $svc container"
    PREV_CID[$svc]="$cid"
  done
  on_up_signal() {
    trap - INT TERM HUP
    stg_die "recorder up interrupted; containers or scratch volume may be left behind — run recorder.sh status, then recorder.sh down"
  }
  # Set until up ends: the volume removal, up, the settle check and the clean-up of a failed up.
  trap on_up_signal INT TERM HUP
  if [ "$had_containers" -eq 0 ]; then
    docker volume rm -f "$SCRATCH_VOLUME" >/dev/null 2>&1 \
      || stg_die "could not remove stale scratch volume $SCRATCH_VOLUME; aborting up"
  fi
  up_out="$(mktemp)"
  if ! stg_recorder_compose up -d --wait --wait-timeout 60 >"$up_out" 2>&1; then
    tail -n 20 "$up_out" | sed 's/^/achilles-staging: up: /' >&3 || true
    rm -f "$up_out"
    local may_cleanup=1
    if [ "$had_containers" -eq 1 ]; then
      may_cleanup=0
      for svc in recorder-capture recorder-compose; do
        cid="$(service_cid "$svc")" \
          || stg_die "recorder up failed; could not tell which containers changed — run recorder.sh status, then recorder.sh down"
        [ "$cid" = "${PREV_CID[$svc]:-}" ] || may_cleanup=1
      done
    fi
    [ "$may_cleanup" -eq 0 ] || end_failed_up "recorder failed to start" 1
    end_failed_up "recorder up failed" 0
  fi
  rm -f "$up_out"
  check_started_services "$had_containers"
  trap - INT TERM HUP
  warn_internal_address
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
  local count img_id="" cfg_img_id="" svc_out has_rc=0 status_rc=0
  if ! count="$(stg_rust_recordings_count unfinished)"; then
    count="unknown"
    status_rc=1
  fi
  if ! svc_out="$(stg_recorder_ctl ps --all --format '{{.Service}} {{.State}}' 2>/dev/null)"; then
    printf 'services=unknown\n'
    status_rc=1
  elif [ -z "$svc_out" ]; then
    printf 'services=none\n'
  else
    printf '%s\n' "$svc_out"
  fi
  stg_recorder_has_containers || has_rc=$?
  if [ "$has_rc" -eq 2 ]; then
    printf 'image=unknown\n'
    status_rc=1
  elif [ "$has_rc" -eq 0 ]; then
    local out cid
    if out="$(docker ps -aq --filter "label=com.docker.compose.project=$STG_RECORDER_PROJECT" 2>/dev/null)"; then
      cid="$(head -n1 <<<"$out")"
      [ -n "$cid" ] && img_id="$(docker inspect --format '{{.Image}}' "$cid" 2>/dev/null || true)"
    fi
    if [ -n "$img_id" ]; then
      printf 'image=%s\n' "$img_id"
    else
      printf 'image=unknown\n'
      status_rc=1
    fi
  else
    local img
    img="$(env_get ACHILLES_RECORDER_IMAGE)"
    [ -n "$img" ] && cfg_img_id="$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null || true)"
    printf 'configured_image=%s\n' "${cfg_img_id:-none}"
  fi
  printf 'unfinished_rust_recordings=%s\n' "$count"
  return "$status_rc"
}

stg_lock
case "$cmd" in
  up) cmd_up ;;
  down) cmd_down ;;
  status) cmd_status ;;
esac
