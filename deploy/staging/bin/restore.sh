#!/usr/bin/env bash
# Restore a PostgreSQL custom dump into the staging database (docs/staging.md; plan W1-10 F2).
set -euo pipefail
# Keep the caller's original stderr open on fd 3 so traps and recovery always print even when a
# command's stderr is redirected to /dev/null.
exec 3>&2
# Ctrl-C on `restore.sh ... 2>&1 | tee log` ends tee first; the next log line must not end this
# script between a stop and the start that follows it.
trap '' PIPE
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
stg_log() { printf 'achilles-staging: %s\n' "$*" >&3 || true; }
stg_die() { stg_log "$*"; exit 1; }

SCRATCH_DB="achilles_restore"
REAL_DOCKER="$(command -v docker)"
in_critical=0
swap_phase="before_swap"
prev_db=""

# During the stops, the swap and recovery, run docker in a new session/process group so terminal
# Ctrl-C (SIGINT/SIGTERM sent to the caller's process group) cannot kill the client mid-flight: a
# killed `compose stop` leaves Docker still stopping, so a start that follows it does nothing.
docker() {
  if [ "$in_critical" -eq 1 ]; then
    setsid --wait "$REAL_DOCKER" "$@"
  else
    "$REAL_DOCKER" "$@"
  fi
}

[ $# -eq 1 ] || stg_die "usage: restore.sh <dump-file>"
dump_file="$1"
[ -f "$dump_file" ] && [ -r "$dump_file" ] || stg_die "dump file not found or unreadable: $dump_file"
[ -s "$dump_file" ] || stg_die "dump file is empty: $dump_file"

stg_lock
stg_check_recording_config || exit 1

stg_compose up -d --wait postgres >/dev/null 2>&1 || stg_die "postgres failed to start"

# Fast first gate. pg_restore --list reads only the header and table of contents, so a truncated
# dump passes it and still fails the real restore; the scratch database below is what keeps that
# failure away from the live one.
stg_log "validating dump $dump_file"
if ! stg_compose exec -T postgres pg_restore --list <"$dump_file" >/dev/null; then
  stg_die "dump validation failed; database and server untouched"
fi

# Check recorder and server state before stopping anything so an inspect or ps failure leaves
# both untouched.
stopped_server=0
stopped_recorder_svcs=()
running_recorder_svcs=()
rec_rc=0
stg_recorder_is_running || rec_rc=$?
if [ "$rec_rc" -eq 2 ]; then
  stg_die "could not inspect recorder containers; database and server untouched"
elif [ "$rec_rc" -eq 0 ]; then
  rec_ps="$(stg_recorder_ctl ps --services --status running --status restarting 2>/dev/null)" \
    || stg_die "could not list running recorder services; database and server untouched"
  while IFS= read -r svc; do
    [ -n "$svc" ] && running_recorder_svcs+=("$svc")
  done <<<"$rec_ps"
fi

server_ps="$(stg_compose ps -q server 2>/dev/null)" \
  || stg_die "could not list server container; database and server untouched"

# Restarts every service this run stopped, continuing if one fails and naming it.
restore_services() {
  trap '' INT TERM HUP
  in_critical=1
  local had_err=0
  if [ "$stopped_server" -eq 1 ]; then
    stg_log "starting server again"
    if stg_up -d --wait server; then
      stopped_server=0
    else
      stg_log "warning: server failed to start"
      had_err=1
    fi
  fi
  if [ "${#stopped_recorder_svcs[@]}" -gt 0 ]; then
    stg_log "starting recorder again (${stopped_recorder_svcs[*]})"
    if stg_recorder_ctl start "${stopped_recorder_svcs[@]}" >/dev/null 2>&1; then
      stopped_recorder_svcs=()
    else
      stg_log "warning: recorder failed to start (${stopped_recorder_svcs[*]})"
      had_err=1
    fi
  fi
  return "$had_err"
}

psql_db() { # one statement against the postgres maintenance database; output is never needed
  stg_compose exec -T postgres psql -v ON_ERROR_STOP=1 -U achilles -d postgres -c "$1" </dev/null >/dev/null
}

# Reads pg_database to determine whether the single-statement swap committed, rolled back, or
# cannot be confirmed. Echoes swapped, unswapped or unknown.
inspect_swap_dbs() {
  local prev="$1" attempt db_out has_achilles has_prev has_scratch db
  for attempt in 1 2 3 4 5; do
    if db_out="$(stg_compose exec -T postgres psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d postgres \
      -c "SELECT datname FROM pg_database WHERE datname IN ('achilles', '$prev', '$SCRATCH_DB');" </dev/null 2>/dev/null)"; then
      has_achilles=0; has_prev=0; has_scratch=0
      while IFS= read -r db; do
        case "$db" in
          achilles) has_achilles=1 ;;
          "$prev") has_prev=1 ;;
          "$SCRATCH_DB") has_scratch=1 ;;
        esac
      done <<<"$db_out"
      if [ "$has_achilles" -eq 1 ] && [ "$has_prev" -eq 1 ] && [ "$has_scratch" -eq 0 ]; then
        printf 'swapped\n'
        return 0
      fi
      if [ "$has_achilles" -eq 1 ] && [ "$has_prev" -eq 0 ] && [ "$has_scratch" -eq 1 ]; then
        printf 'unswapped\n'
        return 0
      fi
    fi
    [ "$attempt" -lt 5 ] && sleep 1
  done
  printf 'unknown\n'
  return 1
}

# Everything before the swap restores into the scratch database, so the live achilles stays whole
# however the restore fails. Once the swap starts, drop scratch only when names prove it is scratch.
restore_failed() {
  trap '' INT TERM HUP
  in_critical=1
  local msg="$1"
  if [ "$swap_phase" = "before_swap" ]; then
    psql_db "DROP DATABASE IF EXISTS $SCRATCH_DB WITH (FORCE);" \
      || stg_log "warning: failed to drop $SCRATCH_DB"
    [[ "$msg" == *"untouched"* ]] || msg="$msg; live database achilles is untouched"
  fi
  restore_services || true
  trap - INT TERM HUP
  stg_die "$msg"
}

on_signal() {
  trap '' INT TERM HUP
  in_critical=1
  if [ "$swap_phase" = "before_swap" ]; then
    psql_db "DROP DATABASE IF EXISTS $SCRATCH_DB WITH (FORCE);" \
      || stg_log "warning: failed to drop $SCRATCH_DB"
    restore_services || true
    trap - INT TERM HUP
    stg_die "restore interrupted; live database achilles is untouched"
  fi
  if [ "$swap_phase" = "swapped" ]; then
    restore_services || true
    trap - INT TERM HUP
    stg_die "restore interrupted; restored data is live"
  fi
  trap - INT TERM HUP
  stg_die "restore interrupted with unknown database state; check achilles, $prev_db and $SCRATCH_DB before starting services"
}
trap on_signal INT TERM HUP

# A signal during a stop is handled once that stop has ended.
in_critical=1
if [ -n "$server_ps" ]; then
  stopped_server=1
  stg_log "stopping server before restore"
  stg_compose stop server >/dev/null 2>&1 || restore_failed "failed to stop server"
fi
if [ "${#running_recorder_svcs[@]}" -gt 0 ]; then
  stopped_recorder_svcs=("${running_recorder_svcs[@]}")
  stg_log "stopping recorder before restore (${stopped_recorder_svcs[*]})"
  stg_recorder_ctl stop "${stopped_recorder_svcs[@]}" >/dev/null 2>&1 || restore_failed "failed to stop recorder"
fi
in_critical=0

stg_log "preparing scratch database $SCRATCH_DB"
psql_db "DROP DATABASE IF EXISTS $SCRATCH_DB WITH (FORCE);" || restore_failed "failed to drop a leftover $SCRATCH_DB"
psql_db "CREATE DATABASE $SCRATCH_DB OWNER achilles;" || restore_failed "failed to create $SCRATCH_DB"

stg_log "restoring database from $dump_file into $SCRATCH_DB"
if ! stg_compose exec -T postgres pg_restore --exit-on-error --single-transaction --no-owner \
  -U achilles -d "$SCRATCH_DB" <"$dump_file" >/dev/null; then
  restore_failed "pg_restore failed; the live database achilles is untouched"
fi

stg_log "swapping $SCRATCH_DB in as achilles"
psql_db "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'achilles' AND pid <> pg_backend_pid();" \
  || restore_failed "failed to disconnect from achilles"
# The name goes into ALTER DATABASE unquoted below, so PostgreSQL stores it folded to lowercase:
# build it lowercase here, or the cleanup loop's comparison would miss it and drop this run's copy.
# Run both renames in a single psql -c (one implicit transaction) so either both commit or neither
# does. Never trust a non-zero exit code: docker compose exec installs its own INT/TERM handlers
# and may exit 130 after PostgreSQL already committed, so confirm by reading pg_database.
prev_db="achilles_prev_$(date -u +%Y%m%dt%H%M%Sz)"
trap '' INT TERM HUP
in_critical=1
if psql_db "ALTER DATABASE achilles RENAME TO $prev_db; ALTER DATABASE $SCRATCH_DB RENAME TO achilles;"; then
  swap_phase="swapped"
else
  swap_outcome="$(inspect_swap_dbs "$prev_db")" || swap_outcome="unknown"
  case "$swap_outcome" in
    swapped)
      swap_phase="swapped"
      stg_log "swap command returned non-zero, but pg_database confirms restored data is live (previous data in $prev_db)"
      ;;
    unswapped)
      swap_phase="before_swap"
      restore_failed "swap did not happen; live database achilles is untouched"
      ;;
    *)
      swap_phase="unknown"
      trap - INT TERM HUP
      stg_die "swap outcome unknown; did not drop anything and did not start services. Check pg_database for achilles, $prev_db and $SCRATCH_DB (rename $prev_db to achilles to restore the previous data, or drop $SCRATCH_DB once achilles is confirmed)"
      ;;
  esac
fi

restore_services || {
  trap - INT TERM HUP
  stg_die "restore succeeded (restored data is live), but one or more services failed to start"
}
in_critical=0
trap on_signal INT TERM HUP

# This run's $prev_db stays as the way back (rename it to achilles to undo a restore); the ones
# from earlier runs only take disk.
old_prevs="$(stg_compose exec -T postgres psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d postgres \
  -c "SELECT datname FROM pg_database WHERE datname LIKE 'achilles_prev\_%' ORDER BY datname DESC;" </dev/null)" \
  || stg_log "warning: could not list pre-restore databases"
while IFS= read -r old_prev; do
  [ -n "$old_prev" ] || continue
  [ "$old_prev" = "$prev_db" ] && continue
  stg_log "dropping earlier pre-restore database $old_prev"
  psql_db "DROP DATABASE $old_prev WITH (FORCE);" || stg_log "warning: failed to drop $old_prev"
done <<<"$old_prevs"

trap - INT TERM HUP
stg_log "restore completed from $dump_file; restored data is live"
