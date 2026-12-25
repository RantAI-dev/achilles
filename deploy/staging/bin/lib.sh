# Shared paths and helpers for the staging scripts (docs/staging.md). Sourced, never run.
# Every path can be overridden from the environment so tests and a local trial run without root.
# shellcheck shell=bash
# shellcheck disable=SC2034 # every variable here is read by the scripts that source this file

STG_HOME="${ACHILLES_STAGING_HOME:-/opt/achilles-staging}"
STG_ETC="${ACHILLES_STAGING_ETC:-/etc/achilles-staging}"
STG_BACKUPS="${ACHILLES_STAGING_BACKUPS:-/var/backups/achilles-staging}"
STG_LOCK="${ACHILLES_STAGING_LOCK:-/run/lock/achilles-staging.lock}"
# One object copy at a time (object-backup.sh). Separate from STG_LOCK, which backup.sh releases
# before the copy, so a deploy never waits for a copy that may run for hours.
STG_OBJECT_LOCK="${ACHILLES_STAGING_OBJECT_LOCK:-/run/lock/achilles-staging-object.lock}"
STG_REGISTRY="${ACHILLES_REGISTRY:-ghcr.io/rantai-dev}"
STG_PROJECT="${ACHILLES_COMPOSE_PROJECT:-achilles-staging}"
STG_REPO_URL="${ACHILLES_REPO_URL:-https://github.com/RantAI-dev/achilles.git}"

STG_REPO="$STG_HOME/repo"
STG_STATE="$STG_HOME/state"
STG_ENV_FILE="$STG_ETC/staging.env"
STG_RELEASE_FILE="$STG_STATE/release.env"
# Mail-delivery lines saved before the server container is recreated, so invite and reset links
# survive a deploy, rollback or restore (docs/staging.md, "Invite links"). The state directory is
# root-only (install.sh creates it 700) and the file itself is written under umask 077.
STG_MAIL_LINKS="$STG_STATE/mail-links.log"
# Lines older than the longest-lived token can never match an unused one again: invites stay valid
# for 7 days (INVITE_TTL_SECONDS in crates/achilles-auth/src/service.rs), resets for 1 hour.
STG_MAIL_LINKS_TTL_DAYS=7
STG_COMPOSE_FILE="$STG_REPO/deploy/staging/compose.yaml"
STG_RECORDER_PROJECT="${ACHILLES_RECORDER_PROJECT:-${STG_PROJECT}-recorder}"
STG_RECORDER_COMPOSE_FILE="$STG_REPO/deploy/staging/recorder.compose.yaml"
STG_SERVER_IMAGE="$STG_REGISTRY/achilles-server"
STG_WEB_IMAGE="$STG_REGISTRY/achilles-web"
STG_MOVING_TAG="${ACHILLES_MOVING_TAG:-staging}"
STG_REVISION_LABEL="org.opencontainers.image.revision"
# Where Caddy keeps its local CA inside the caddy container; the probe trusts this root.
STG_CADDY_ROOT_IN_CONTAINER="/var/lib/caddy/data/caddy/pki/authorities/local/root.crt"

stg_log() { printf 'achilles-staging: %s\n' "$*" >&"${STG_LOG_FD:-2}" || true; }
stg_die() { stg_log "$*"; exit 1; }

# For a script that has to finish what it began. From here on its log lines go to the stderr it was
# started with (fd 3), also while a command's own output is redirected. A log whose reader has gone
# (`2>&1 | tee log` after Ctrl-C ends tee first) no longer ends the script halfway.
stg_keep_log() {
  exec 3>&2
  trap '' PIPE
  STG_LOG_FD=3
}

# While STG_DOCKER_OWN_GROUP is 1, docker runs in a process group of its own, so a Ctrl-C in the
# terminal, which goes to the script's group, cannot kill the client halfway: a killed `compose stop`
# leaves Docker still stopping, so a start that follows it does nothing.
docker() {
  if [ "${STG_DOCKER_OWN_GROUP:-0}" -eq 1 ]; then
    setsid --wait docker "$@"
  else
    command docker "$@"
  fi
}

# Takes the one lock shared by deploy, rollback, restore and backup. `stg_lock` waits up to
# ACHILLES_STAGING_LOCK_WAIT_SECONDS (default 3600); `stg_lock --try` returns 1 at once when busy.
stg_lock() {
  mkdir -p "$(dirname "$STG_LOCK")"
  exec 9>"$STG_LOCK"
  if [ "${1:-}" = --try ]; then
    flock -n 9
  else
    flock -w "${ACHILLES_STAGING_LOCK_WAIT_SECONDS:-3600}" 9 || stg_die "timed out waiting for $STG_LOCK"
  fi
}

# State is one small file per key under $STG_STATE. Writes are atomic (temp file + rename).
stg_state_get() { [ -f "$STG_STATE/$1" ] && cat "$STG_STATE/$1" || true; }
stg_state_set() {
  mkdir -p "$STG_STATE"
  printf '%s\n' "$2" >"$STG_STATE/.$1.tmp" && mv -f "$STG_STATE/.$1.tmp" "$STG_STATE/$1"
}
stg_state_clear() { rm -f "$STG_STATE/$1"; }
stg_state_has() { [ -f "$STG_STATE/$1" ]; }

# The release the stack runs, as written to release.env (`ACHILLES_IMAGE_TAG=sha-<sha>`).
stg_release_sha() {
  [ -f "$STG_RELEASE_FILE" ] || return 0
  sed -n 's/^ACHILLES_IMAGE_TAG=sha-//p' "$STG_RELEASE_FILE"
}
stg_release_set() {
  mkdir -p "$STG_STATE"
  printf 'ACHILLES_IMAGE_TAG=sha-%s\n' "$1" >"$STG_RELEASE_FILE.tmp" && mv -f "$STG_RELEASE_FILE.tmp" "$STG_RELEASE_FILE"
}

# The value of KEY in $STG_ENV_FILE, or in FILE when a second argument names one (the R2 keys file):
# the first match, CR removed, nothing when the file is missing. A quoted empty value ("" or '')
# counts as empty, the same as unset. Callers never print it.
env_get() {
  # The body below traces the value under bash -x; env_get always runs in a command
  # substitution, so the subshell drops the trace state and no restore is needed.
  { set +x; } 2>/dev/null
  local v file="${2:-$STG_ENV_FILE}"
  [ -r "$file" ] || return 0
  v="$(sed -n "s/^${1}=//p" "$file" | head -n1 | tr -d '\r')"
  case "$v" in '""'|"''") v="" ;; esac
  printf '%s' "$v"
}

# bash -x prints every command and assignment with its expanded value, so a secret is read, checked
# and used with xtrace off. stg_xtrace_off turns it off and records whether it was on;
# stg_xtrace_restore turns it back on only then. The record is one variable, so pair each off with
# the next restore and never nest them. A function that only runs in a command substitution can
# skip the restore: the subshell takes its trace state with it.
stg_xtrace_off() {
  case "$-" in *x*) STG_XTRACE_WAS_ON=1 ;; *) STG_XTRACE_WAS_ON=0 ;; esac
  { set +x; } 2>/dev/null
}
stg_xtrace_restore() {
  if [ "${STG_XTRACE_WAS_ON:-0}" -eq 1 ]; then set -x; fi
}

# The curl config line that gives curl the S3 user pair, `user = "<key ID>:<secret>"`, with both values
# escaped for curl's quoted config syntax. Callers pipe it to `curl -K -`, so the pair never reaches a
# command line. The values are read and printed with xtrace off.
curl_s3_auth() {
  local esc_id esc_sec
  stg_xtrace_off
  esc_id="$(printf '%s' "$S3_ACCESS_KEY_ID" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  esc_sec="$(printf '%s' "$S3_SECRET_ACCESS_KEY" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  printf 'user = "%s:%s"\n' "$esc_id" "$esc_sec"
  stg_xtrace_restore
}

# The ACHILLES_S3_ENDPOINT value in $STG_ENV_FILE (empty when unset or no file).
stg_s3_endpoint() {
  [ -r "$STG_ENV_FILE" ] || return 0
  sed -n 's/^ACHILLES_S3_ENDPOINT=//p' "$STG_ENV_FILE" | head -n1 | tr -d '\r'
}

# True when staging.env points S3 at an external endpoint (Cloudflare R2) instead of the
# local SeaweedFS container. Unset, empty, or the SeaweedFS service URL means local mode,
# which is exactly the behaviour before external S3 existed.
stg_external_s3_enabled() {
  local endpoint
  endpoint="$(stg_s3_endpoint)"
  endpoint="${endpoint%/}"
  [ -n "$endpoint" ] && [ "$endpoint" != "http://seaweedfs:8333" ]
}

# True when optional LiveKit Egress and Valkey are enabled in $STG_ENV_FILE.
stg_egress_enabled() {
  [ -r "$STG_ENV_FILE" ] || return 1
  local v
  v="$(sed -n 's/^ACHILLES_LIVEKIT_EGRESS_ENABLED=//p' "$STG_ENV_FILE" | head -n1 | tr -d '\r')"
  [ "$v" = "true" ]
}

# Prints the media server that ACHILLES_MEDIA_SERVER in $STG_ENV_FILE names: livekit (also when it is
# empty) or achilles. Returns 1 and prints nothing for any other value.
stg_media_server() {
  case "$(env_get ACHILLES_MEDIA_SERVER)" in
    ""|livekit) printf 'livekit\n' ;;
    achilles) printf 'achilles\n' ;;
    *) return 1 ;;
  esac
}

# The compose service of media server $1, which is also the name of its profile.
stg_media_service() {
  case "$1" in achilles) printf 'media\n' ;; *) printf 'livekit\n' ;; esac
}

# Checks that media server $1 (default: the one in $STG_ENV_FILE) can be the one that runs. Returns 1
# with a message, so a caller can refuse before it touches anything.
stg_check_media_server() {
  local server="${1:-}"
  if [ -z "$server" ]; then
    server="$(stg_media_server)" || {
      stg_log "invalid ACHILLES_MEDIA_SERVER in $STG_ENV_FILE: expected empty, livekit, or achilles"
      return 1
    }
  fi
  if [ "$server" = achilles ] && stg_egress_enabled; then
    stg_log "ACHILLES_LIVEKIT_EGRESS_ENABLED=true in $STG_ENV_FILE needs LiveKit: Egress cannot record on our own media server. Turn Egress off (docs/staging.md, Optional Egress & Valkey) or run media-server.sh use livekit"
    return 1
  fi
}

# Prints the id of the local image that variable $1 names in $STG_ENV_FILE; $2 is what to call it in
# a message. For images that are built elsewhere and loaded by hand, never pulled.
stg_local_image_id() {
  local img id
  img="$(env_get "$1")"
  [ -n "$img" ] || { stg_log "$1 is not set in $STG_ENV_FILE"; return 1; }
  id="$(docker image inspect --format '{{.Id}}' "$img" 2>/dev/null || true)"
  [ -n "$id" ] || { stg_log "$2 image $img is not loaded locally; load it with docker load"; return 1; }
  printf '%s\n' "$id"
}

# Checks ACHILLES_RECORDING_LOG_KEY in $STG_ENV_FILE using a bash pattern only (never an external
# command line) and with xtrace off. When $1 is "required", an empty or missing key also fails.
# Valid form: 42 chars of A-Za-z0-9+/, one canonical char of AEIMQUYcgkosw048, then '=' (32 bytes).
stg_check_recording_log_key() {
  local required="${1:-}" key LC_ALL=C rc=0
  stg_xtrace_off
  key="$(env_get ACHILLES_RECORDING_LOG_KEY)"
  if [ -z "$key" ]; then
    if [ "$required" = "required" ]; then
      stg_log "ACHILLES_RECORDING_BACKEND=rust requires ACHILLES_RECORDING_LOG_KEY in $STG_ENV_FILE"
      rc=1
    fi
  elif ! [[ "$key" =~ ^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$ ]]; then
    stg_log "invalid ACHILLES_RECORDING_LOG_KEY in $STG_ENV_FILE: expected canonical padded base64 of 32 bytes"
    rc=1
  fi
  stg_xtrace_restore
  return "$rc"
}

# Checks app-side recording settings (backend value and log key format) without touching or
# requiring the standalone recorder project. Returns non-zero with a message instead of exiting.
stg_check_recording_config() {
  local backend
  backend="$(env_get ACHILLES_RECORDING_BACKEND)"
  case "$backend" in
    ""|egress)
      stg_check_recording_log_key || return 1
      ;;
    rust)
      stg_check_recording_log_key required || return 1
      ;;
    *)
      stg_log "invalid ACHILLES_RECORDING_BACKEND in $STG_ENV_FILE: expected empty, egress, or rust"
      return 1
      ;;
  esac
}

# Runs docker compose for the standalone recorder project joined to $STG_NETWORK (used by up).
stg_recorder_compose() {
  ACHILLES_STAGING_NETWORK="$STG_NETWORK" \
    docker compose -p "$STG_RECORDER_PROJECT" -f "$STG_RECORDER_COMPOSE_FILE" \
      --env-file "$STG_ENV_FILE" "$@"
}

# Runs project-only compose commands (ps, stop, start, down, logs) without requiring the compose
# file or env file, so they still work after a rollback or when env vars are removed.
stg_recorder_ctl() {
  docker compose -p "$STG_RECORDER_PROJECT" "$@"
}

# True when the standalone recorder project has a container matching the ps flags ($1: -q or -aq).
# Returns 0 when found, 1 when absent (or a test stub returned a different project's container),
# and 2 when docker ps or docker inspect failed so callers fail closed instead of assuming absent.
stg_recorder_project_has() {
  local flag="$1" out cid proj
  out="$(docker ps "$flag" --filter "label=com.docker.compose.project=$STG_RECORDER_PROJECT" 2>/dev/null)" || return 2
  cid="$(head -n1 <<<"$out")"
  [ -n "$cid" ] || return 1
  if ! proj="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' "$cid" 2>/dev/null)"; then
    return 2
  fi
  [ "$proj" = "$STG_RECORDER_PROJECT" ]
}

stg_recorder_is_running() { stg_recorder_project_has -q; }
stg_recorder_has_containers() { stg_recorder_project_has -aq; }

# Counts rust recordings in PostgreSQL. Mode "active" counts starting/recording/stopping; mode
# "unfinished" (default) counts everything not ready or failed (including composing and processing).
# Fails when PostgreSQL cannot answer.
stg_rust_recordings_count() {
  local where
  case "${1:-unfinished}" in
    active) where="status IN ('starting', 'recording', 'stopping')" ;;
    unfinished) where="status NOT IN ('ready', 'failed')" ;;
    *) stg_log "unknown stg_rust_recordings_count mode: ${1:-}"; return 1 ;;
  esac
  local pg_out pg_cid out
  pg_out="$(docker ps -q --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=postgres" 2>/dev/null)" || return 1
  pg_cid="$(head -n1 <<<"$pg_out")"
  [ -n "$pg_cid" ] || return 1
  out="$(stg_compose exec -T postgres psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d achilles \
    -c "SELECT count(*) FROM meeting_recordings WHERE recorder_backend = 'rust' AND ${where};" \
    </dev/null 2>/dev/null | tr -d '[:space:]')" || return 1
  [[ "$out" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$out"
}

# Runs docker compose with the project, file, and caller-supplied profile/env flags.
stg_compose_raw() {
  [ -f "$STG_RELEASE_FILE" ] || stg_die "no release yet: $STG_RELEASE_FILE is missing"
  ACHILLES_STAGING_ETC="$STG_ETC" ACHILLES_REGISTRY="$STG_REGISTRY" \
    docker compose -p "$STG_PROJECT" -f "$STG_COMPOSE_FILE" "$@"
}

# Sets STG_PROFILE_ARGS to the --profile flags that $STG_ENV_FILE asks for.
stg_set_profile_args() {
  STG_PROFILE_ARGS=()
  # One media server at a time. An invalid setting turns on neither, so commands that need no media
  # server (the backup, the logs) still work; stg_check_media_server refuses it before an up.
  case "$(stg_media_server || true)" in
    achilles) STG_PROFILE_ARGS+=(--profile media) ;;
    livekit)
      STG_PROFILE_ARGS+=(--profile livekit)
      # Egress records only on LiveKit.
      if stg_egress_enabled; then STG_PROFILE_ARGS+=(--profile egress); fi
      ;;
  esac
  # Local SeaweedFS runs only in local S3 mode; external S3 (R2) leaves the profile off so
  # seaweedfs and seaweedfs-init never start and the server never waits on them.
  if ! stg_external_s3_enabled; then
    STG_PROFILE_ARGS+=(--profile seaweedfs)
  fi
}

# Every Compose call goes through here, so manual commands and scripts use the same project,
# file, secrets and deployed tag.
stg_compose() {
  local STG_PROFILE_ARGS
  stg_set_profile_args
  stg_compose_raw "${STG_PROFILE_ARGS[@]}" --env-file "$STG_ENV_FILE" --env-file "$STG_RELEASE_FILE" "$@"
}

# Like stg_compose, but includes every profile so down/rm also reaches containers left behind after a
# setting changed. Never for an up without a service name: it would start both media servers.
stg_compose_all_profiles() {
  stg_compose_raw --profile egress --profile seaweedfs --profile livekit --profile media --env-file "$STG_ENV_FILE" --env-file "$STG_RELEASE_FILE" "$@"
}

# The compose network every service joins (compose.yaml, networks.achilles).
STG_NETWORK="${STG_PROJECT}_achilles"

# True when container $2 answers to service name $1 on the compose network. Compose 2.40.3, when it
# recreates the network for a changed IPAM, reattaches a running container without its service
# alias, so the name stops resolving although the container runs (docs/staging.md, "Changing the
# network").
stg_container_has_dns_name() {
  docker inspect --format '{{json .NetworkSettings.Networks}}' "$2" 2>/dev/null \
    | jq -e --arg net "$STG_NETWORK" --arg svc "$1" \
      '.[$net] | ((.DNSNames // []) + (.Aliases // [])) | index($svc) != null' >/dev/null 2>&1
}

# Appends the server log's mail-delivery lines to $STG_MAIL_LINKS: whole lines, deduplicated
# against what is already kept and pruned past the invite TTL, so the file cannot grow forever.
# Called before every `up` that can recreate the server container. It never fails the caller and
# never prints a link: log content reaches only stdin and files, never a command's argv (an argv
# sits on the process, readable by any local user from /proc/<pid>/cmdline), compose's stderr is
# discarded, and any failure becomes one warning line that carries no log content.
stg_save_mail_links() {
  local tmp="$STG_STATE/.mail-links.tmp" new="$STG_STATE/.mail-links.new"
  local cutoff line ts epoch
  (
    umask 077
    mkdir -p "$STG_STATE" || exit 1
    if ! stg_compose logs server 2>/dev/null | sed -n '/"msg":"mail delivered to log"/p' >"$tmp"; then
      # A host that has never deployed has no server container, so a failing logs there is the
      # normal first-deploy case with nothing to save; anywhere else it still warns.
      [ -f "$STG_STATE/current-sha" ] || exit 0
      exit 1
    fi
    [ -s "$tmp" ] || exit 0
    cutoff=$(( $(date -u +%s) - STG_MAIL_LINKS_TTL_DAYS * 86400 ))
    # The kept file feeds in first, so a delivery still in the live log dedupes against it. The
    # dedupe runs over the whole merged stream: a line's fate in the loop depends only on the line
    # itself, so dropping a duplicate before the loop cannot change which lines survive. Lines ride
    # stdin and files only: a line handed to grep as a pattern would sit on its argv.
    # errexit is suppressed inside this subshell (it is the left side of an ||), so the merge
    # checks its own status: pipefail fails the pipeline when the kept file cannot be read or awk
    # dies, and every write in the loop carries `|| exit 1`, because a loop's own status is its
    # last command's, not that of a write that failed earlier: a full disk would otherwise pass.
    # Only then does mv replace the kept file.
    set -o pipefail
    { if [ -e "$STG_MAIL_LINKS" ]; then cat "$STG_MAIL_LINKS" 2>/dev/null || exit 1; fi; cat "$tmp"; } |
      awk '!seen[$0]++' |
      while IFS= read -r line; do
        [ -n "$line" ] || continue
        # sed exits 0 when nothing matches, so a non-zero exit means sed itself failed: abort rather than drop a kept line (date below continues, since its non-zero means a malformed timestamp).
        ts="$(sed -n 's/.*"ts":"\([^"]*\)".*/\1/p' <<<"$line")" || exit 1
        [ -n "$ts" ] || continue
        [[ "$ts" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z$ ]] || continue
        epoch="$(date -u -d "$ts" +%s 2>/dev/null)" || continue
        [ "$epoch" -ge "$cutoff" ] || continue
        printf '%s\n' "$line" || exit 1
      done >"$new" || exit 1
    mv -f "$new" "$STG_MAIL_LINKS" || exit 1
  ) || { rm -f "$tmp" "$new"; stg_log "warning: could not save mail links before the server was recreated"; return 0; }
  rm -f "$tmp"
}

# Removes the media server that $STG_ENV_FILE does not choose. Both use the same address and ports, so
# the chosen one could not start next to it, and Compose never takes a service whose profile is off
# for an orphan.
stg_remove_other_media_server() {
  local other=media out
  if [ "$(stg_media_server)" = achilles ]; then
    other=livekit
    if ! grep -Eq '^  media:' "$STG_COMPOSE_FILE" 2>/dev/null; then
      stg_log "ACHILLES_MEDIA_SERVER=achilles in $STG_ENV_FILE, but $STG_COMPOSE_FILE has no media service; run media-server.sh use livekit"
      return 1
    fi
  fi
  grep -Eq "^  $other:" "$STG_COMPOSE_FILE" 2>/dev/null || return 0
  out="$(docker ps -aq --filter "label=com.docker.compose.project=$STG_PROJECT" \
    --filter="label=com.docker.compose.service=$other" 2>/dev/null)" \
    || { stg_log "could not tell whether a $other container is left"; return 1; }
  [ -n "$out" ] || return 0
  stg_log "removing the $other container: ACHILLES_MEDIA_SERVER in $STG_ENV_FILE chooses the other media server"
  stg_compose_all_profiles rm -sf "$other" >/dev/null 2>&1 \
    || { stg_log "could not remove the $other container"; return 1; }
}

# Brings containers up after saving the server's mail lines: an `up` recreates the server container
# whenever its configuration changed, and Docker drops a recreated container's log, which is where
# Wave 1's invite and reset links exist (docs/staging.md, "Invite links"). The up's own output stays
# discarded, as at every caller, while a failed save still warns on stderr.
stg_up() {
  local arg whole=1
  stg_check_media_server || return 1
  for arg in "$@"; do
    case "$arg" in -*) ;; *) whole=0 ;; esac
  done
  stg_save_mail_links
  # An up of named services (restore.sh starts only the server) leaves the media servers alone.
  if [ "$whole" -eq 1 ]; then stg_remove_other_media_server || return 1; fi
  stg_compose up "$@" >/dev/null 2>&1 || return $?
  # Compose does not treat inactive-profile services as orphans on up --remove-orphans, so
  # remove leftover egress/valkey containers when the flag is turned off.
  if ! stg_egress_enabled && grep -Eq '^  (egress|valkey):' "$STG_COMPOSE_FILE" 2>/dev/null; then
    stg_compose_all_profiles rm -sf egress valkey >/dev/null 2>&1 || true
  fi
  # Same leftover removal for SeaweedFS after the switch to external S3.
  if stg_external_s3_enabled && grep -Eq '^  (seaweedfs|seaweedfs-init):' "$STG_COMPOSE_FILE" 2>/dev/null; then
    stg_compose_all_profiles rm -sf seaweedfs seaweedfs-init >/dev/null 2>&1 || true
  fi
}

# True when any ACHILLES_BACKUP_S3_* variable has a value in $STG_ENV_FILE (W4-11). Nothing set
# means the S3 object backup is off and backup.sh skips it. A partly set destination is not a skip:
# object-backup.sh fails and names the variable that is missing. An empty or quoted empty value ("" or
# '') is unset. grep reads the file itself, so under bash -x no value reaches the trace.
stg_object_backup_enabled() {
  [ -r "$STG_ENV_FILE" ] || return 1
  grep -Eq "^ACHILLES_BACKUP_S3_[A-Z_]+=([^[:space:]\"']|\"[^\"]|'[^'])" "$STG_ENV_FILE"
}

# Writes a custom-format dump of the live database to $1, over the postgres container's local
# socket (no password on any command line). The file appears only when the dump is complete.
# zstd at level 1 replaces pg_dump's default gzip (W4-11). pg_restore reads both formats.
# The rows of meeting_recording_log_keys stay out: a deleted key must not come back from a dump.
stg_pg_dump() {
  local dest="$1" tmp="$1.partial"
  mkdir -p "$(dirname "$dest")"
  ( umask 077; stg_compose exec -T postgres pg_dump -Fc --compress=zstd:1 \
      --exclude-table-data=public.meeting_recording_log_keys -U achilles -d achilles >"$tmp" ) \
    || { rm -f "$tmp"; return 1; }
  [ -s "$tmp" ] || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$dest"
}
