#!/usr/bin/env bash
# Switches the staging media server between LiveKit and our own, and says which one runs
# (docs/staging.md, "Our own media server"). One runs at a time: both use the same address, name and
# ports. staging.env changes only after the new one is healthy; until then every way out of a switch,
# a signal included, starts the old one again.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
stg_keep_log
# shellcheck source=media.sh
. "$(dirname "$0")/media.sh"

usage() {
  cat >&2 <<'EOF'
usage: media-server.sh use {achilles|livekit}
       media-server.sh status
EOF
}

cmd="${1:-}"
target="${2:-}"
case "$cmd $target $#" in
  "use achilles 2") other=livekit ;;
  "use livekit 2") other=achilles ;;
  "status  1") ;;
  "-h  1"|"--help  1") usage; exit 0 ;;
  *) usage; exit 2 ;;
esac

[ -r "$STG_ENV_FILE" ] || stg_die "missing env file: $STG_ENV_FILE"
wait_s="${ACHILLES_MEDIA_SERVER_WAIT_SECONDS:-60}"
[[ "$wait_s" =~ ^(0|[1-9][0-9]{0,2})$ ]] \
  || stg_die "invalid ACHILLES_MEDIA_SERVER_WAIT_SECONDS: expected a whole number from 0 to 999"

# Prints the state of media server $1: absent, or what stg_container_state says.
server_state() {
  local out cid
  out="$(docker ps -aq --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=$(stg_media_service "$1")" 2>/dev/null)" \
    || { printf 'unknown\n'; return 0; }
  cid="$(head -n1 <<<"$out")"
  if [ -n "$cid" ]; then stg_container_state "$cid"; else printf 'absent\n'; fi
}

is_up() { case "$1" in healthy|starting|unhealthy) return 0 ;; *) return 1 ;; esac; }
is_down() { case "$1" in absent|stopped) return 0 ;; *) return 1 ;; esac; }

# Prints how server $1 runs when its state is $2.
how_it_runs() {
  case "$2" in
    healthy) printf '%s runs and is healthy' "$1" ;;
    starting) printf '%s runs but is not healthy yet' "$1" ;;
    *) printf '%s runs but is unhealthy' "$1" ;;
  esac
}

# Prints which media server runs, for the states $1 of livekit and $2 of achilles.
describe() {
  local lk="$1" own="$2" setting
  if [ "$lk" = unknown ] || [ "$own" = unknown ]; then
    printf 'it is not known which media server runs, look with media-server.sh status and docker ps -a'
  elif is_up "$lk" && is_up "$own"; then
    printf 'both media servers run, livekit is %s and achilles is %s' "$lk" "$own"
  elif is_up "$lk"; then
    how_it_runs livekit "$lk"
  elif is_up "$own"; then
    how_it_runs achilles "$own"
  else
    printf 'no media server runs, livekit is %s and achilles is %s' "$lk" "$own"
  fi
  setting="$(stg_media_server)" || setting="neither"
  printf '; staging.env chooses %s\n' "$setting"
}

cmd_status() {
  local setting lk own sessions rc=0
  setting="$(stg_media_server)" || { setting=invalid; rc=1; }
  lk="$(server_state livekit)"
  own="$(server_state achilles)"
  sessions="$(stg_live_media_sessions)"
  case " $lk $own $sessions " in *" unknown "*) rc=1 ;; esac
  printf 'setting=%s\nlivekit=%s\nachilles=%s\nsessions=%s\n' "$setting" "$lk" "$own" "$sessions"
  describe "$lk" "$own"
  return "$rc"
}

# --- use ----------------------------------------------------------------------------------------

# before: nothing was changed. changing: servers may have been stopped or started, staging.env not.
phase=before
other_comes_back=0

# The one end of `use`: $2, then what runs now, read after everything else is done.
finish() {
  local rc="$1" lk own
  trap '' INT TERM HUP
  trap - EXIT
  STG_DOCKER_OWN_GROUP=1
  lk="$(server_state livekit)"
  own="$(server_state achilles)"
  # The switch succeeded only if its server is still healthy and alone now.
  case "$rc $target $lk $own" in
    "0 livekit healthy "*) is_down "$own" || rc=1 ;;
    "0 achilles "*" healthy") is_down "$lk" || rc=1 ;;
    *) rc=1 ;;
  esac
  stg_log "$2; $(describe "$lk" "$own")"
  exit "$rc"
}

refuse() { finish 1 "refusing to switch to $target: $1; nothing was changed"; }

# Stops server $1. The state decides, not the exit code.
stop_server() {
  is_down "$(server_state "$1")" && return 0
  stg_log "stopping $1"
  stg_compose_all_profiles stop "$(stg_media_service "$1")" </dev/null >/dev/null 2>&1 || true
  is_down "$(server_state "$1")"
}

start_server() {
  local out
  stg_log "starting $1"
  # A service named on the command line starts whatever staging.env chooses; --no-deps and the name
  # keep every other container as it is.
  out="$(stg_compose_all_profiles up -d --no-deps "$(stg_media_service "$1")" </dev/null 2>&1)" && return 0
  tail -n 20 <<<"$out" | sed 's/^/achilles-staging: up: /' >&3 || true
  return 1
}

# Waits up to $wait_s for server $1 to be healthy. The sleep runs in the background, so a signal is
# handled at once, and without the lock and the log, which it would hold open after an interrupt.
wait_healthy() {
  local deadline=$((SECONDS + wait_s))
  while :; do
    case "$(server_state "$1")" in
      healthy) return 0 ;;
      unhealthy) return 1 ;;
    esac
    [ "$SECONDS" -lt "$deadline" ] || return 1
    sleep 1 3>&- 9>&- >/dev/null 2>&1 &
    wait "$!" || true
  done
}

# Ends a switch that did not work out: the new server stops, the old one runs again. Nothing
# interrupts it, and staging.env still has its old value.
go_back() {
  trap '' INT TERM HUP
  STG_DOCKER_OWN_GROUP=1
  if [ "$other_comes_back" -eq 0 ]; then
    finish 1 "$1; $other did not run before, so it was not started"
  fi
  stg_log "$1; going back to $other, this can take a minute"
  stop_server "$target" || stg_log "warning: could not stop $target"
  if start_server "$other" && wait_healthy "$other"; then
    finish 1 "$1; went back to $other"
  fi
  finish 1 "$1; $other did not get healthy again"
}

abandon() {
  if [ "$phase" = before ]; then finish 1 "$1; nothing was changed"; fi
  go_back "$1"
}

# Writes $target as ACHILLES_MEDIA_SERVER into staging.env with one rename. Every other line stays as
# it is, which is checked first: the file holds the secrets of the whole stack.
write_setting() {
  local tmp="$STG_ENV_FILE.tmp" key=ACHILLES_MEDIA_SERVER
  (
    umask 077
    awk -v key="$key" -v value="$target" '
      index($0, key "=") == 1 { if (!done) print key "=" value; done = 1; next }
      { print }
      END { if (!done) print key "=" value }
    ' "$STG_ENV_FILE" >"$tmp" || exit 1
    [ "$(env_get "$key" "$tmp")" = "$target" ] || exit 1
    cmp -s <(sed "/^$key=/d" "$STG_ENV_FILE" | awk 1) <(sed "/^$key=/d" "$tmp") || exit 1
    chmod --reference="$STG_ENV_FILE" "$tmp" || exit 1
    chown --reference="$STG_ENV_FILE" "$tmp" || exit 1
    mv -f "$tmp" "$STG_ENV_FILE"
  ) || { rm -f "$tmp"; return 1; }
}

cmd_use() {
  local setting target_was other_was sessions
  trap 'abandon "interrupted"' INT TERM HUP
  trap 'abandon "media-server.sh ended early"' EXIT
  stg_lock

  setting="$(stg_media_server)" || {
    stg_check_media_server || true
    refuse "ACHILLES_MEDIA_SERVER in $STG_ENV_FILE is invalid"
  }
  [ -f "$STG_RELEASE_FILE" ] || refuse "nothing is deployed yet"
  stg_check_media_server "$target" || refuse "staging.env does not allow it, see the line above"
  if [ "$target" = achilles ]; then
    stg_local_image_id ACHILLES_MEDIA_IMAGE "media server" >/dev/null \
      || refuse "its image is not there, see the line above"
    grep -Eq '^  media:' "$STG_COMPOSE_FILE" 2>/dev/null \
      || refuse "the deployed release has no media service in its compose.yaml"
  fi

  target_was="$(server_state "$target")"
  other_was="$(server_state "$other")"
  case " $target_was $other_was " in *" unknown "*) refuse "Docker did not say what runs" ;; esac
  if [ "$setting $target_was" = "$target healthy" ] && is_down "$other_was"; then
    finish 0 "$target is the media server already, nothing was changed"
  fi

  # Last, so that as little time as possible passes between the answer and the stop.
  sessions="$(stg_live_media_sessions)"
  [[ "$sessions" =~ ^[0-9]+$ ]] \
    || refuse "could not tell whether a meeting or a recording is under way (docs/staging.md says what to do when the server itself is broken)"
  [ "$sessions" -eq 0 ] || refuse "a meeting or a recording is under way ($sessions live media sessions)"

  # What ran before comes back when this fails, and so does the server staging.env still chooses.
  if ! is_down "$other_was" || [ "$setting" = "$other" ]; then other_comes_back=1; fi
  STG_DOCKER_OWN_GROUP=1
  phase=changing
  stop_server "$other" || go_back "could not stop $other"
  # A server that runs without being healthy gets a fresh start.
  if [ "$target_was" != healthy ]; then
    stop_server "$target" || go_back "could not stop the broken $target"
  fi
  start_server "$target" || go_back "$target did not start"
  if ! wait_healthy "$target"; then
    stg_compose_all_profiles logs --no-color --tail 20 "$(stg_media_service "$target")" </dev/null 2>&1 \
      | tail -n 20 | sed "s/^/achilles-staging: $target: /" >&3 || true
    go_back "$target did not get healthy"
  fi

  # From here on the switch is complete, so a signal no longer turns it back.
  trap '' INT TERM HUP
  write_setting || go_back "could not write $STG_ENV_FILE"
  finish 0 "switched to $target"
}

case "$cmd" in
  use) cmd_use ;;
  status) cmd_status ;;
esac
