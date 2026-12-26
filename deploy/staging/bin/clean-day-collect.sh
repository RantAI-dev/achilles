#!/usr/bin/env bash
# Collects one UTC day of read-only container state, reduced log signals, deploy traces and
# database counts into a numbered day-<n>.json file outside the repository.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

usage() {
  stg_die "usage: clean-day-collect.sh --out <dir> [--date YYYY-MM-DD] [--media-server <name>] [--api-container <name>] [--pg-container <name>] [--deploy-state-dir <dir>] [--backups-dir <dir>] [--patterns <tsv>] <media-container>..."
}

out_dir=""
day=""
media_server=""
api_container=""
pg_container=""
deploy_state_dir="$STG_STATE"
backups_dir="$STG_BACKUPS"
bin_dir="$(dirname "$0")"
patterns_file="$bin_dir/clean-day-patterns.tsv"
collector_py="$bin_dir/clean_day_collect.py"
sql_file="$bin_dir/clean-day.sql"
containers=()

while [ $# -gt 0 ]; do
  case "$1" in
    --out) [ $# -ge 2 ] || usage; out_dir="$2"; shift 2 ;;
    --date) [ $# -ge 2 ] || usage; day="$2"; shift 2 ;;
    --media-server) [ $# -ge 2 ] || usage; media_server="$2"; shift 2 ;;
    --api-container) [ $# -ge 2 ] || usage; api_container="$2"; shift 2 ;;
    --pg-container) [ $# -ge 2 ] || usage; pg_container="$2"; shift 2 ;;
    --deploy-state-dir) [ $# -ge 2 ] || usage; deploy_state_dir="$2"; shift 2 ;;
    --backups-dir) [ $# -ge 2 ] || usage; backups_dir="$2"; shift 2 ;;
    --patterns) [ $# -ge 2 ] || usage; patterns_file="$2"; shift 2 ;;
    --) shift; while [ $# -gt 0 ]; do containers+=("$1"); shift; done ;;
    -*) usage ;;
    *) containers+=("$1"); shift ;;
  esac
done

[ -n "$out_dir" ] || usage
[ "${#containers[@]}" -gt 0 ] || usage
[ -r "$patterns_file" ] || stg_die "patterns file not readable: $patterns_file"
[ -r "$collector_py" ] || stg_die "collector helper not readable: $collector_py"
[ -r "$sql_file" ] || stg_die "database query not readable: $sql_file"
command -v python3 >/dev/null 2>&1 || stg_die "python3 is required for clean-day-collect.sh"
command -v docker >/dev/null 2>&1 || stg_die "docker is required for clean-day-collect.sh"

if [ -z "$day" ]; then
  day="$(date -u -d yesterday +%Y-%m-%d)"
fi
[[ "$day" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || stg_die "invalid date (want YYYY-MM-DD): $day"
date -u -d "${day}T00:00:00Z" +%Y-%m-%d >/dev/null 2>&1 || stg_die "invalid calendar date: $day"
today_utc="$(date -u +%Y-%m-%d)"
[[ "$day" < "$today_utc" ]] || stg_die "date must be before today UTC ($today_utc): $day"

valid_name() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]]; }
for c in "${containers[@]}"; do valid_name "$c" || stg_die "invalid container name: $c"; done
[ -z "$api_container" ] || valid_name "$api_container" || stg_die "invalid api container name: $api_container"
[ -z "$pg_container" ] || valid_name "$pg_container" || stg_die "invalid pg container name: $pg_container"

out_abs="$(realpath -m -- "$out_dir")"
repo_root="$(git -C "$bin_dir" rev-parse --show-toplevel 2>/dev/null || true)"
if [ -n "$repo_root" ]; then
  repo_abs="$(cd "$repo_root" && pwd -P)"
  case "$out_abs/" in
    "$repo_abs/"*) stg_die "output directory must be outside the repository: $out_abs" ;;
  esac
fi
mkdir -p "$out_abs"

day_start="${day}T00:00:00Z"
next_day="$(date -u -d "${day}T00:00:00Z +1 day" +%Y-%m-%d)"
day_end="${next_day}T00:00:00Z"
collected_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
started="$(date +%s)"

# A restart since the earlier day needs the deploys and the joins since then.
if ! compared_start="$(python3 -ISB "$collector_py" compared-start "$out_abs" "$day" 2>/dev/null)"; then
  stg_log "the earlier day can not be read, so deploys and joins are read since $day_start only"
  compared_start="$day_start"
fi

day_dir="$out_abs/$day"
mkdir -p "$day_dir"
chmod 700 "$out_abs" "$day_dir"

day_tmp="$(mktemp -d "$day_dir/.tmp.XXXXXX")"
trap 'rm -rf "$day_tmp"' EXIT

read_db_json() {
  local out_file="$day_tmp/db.json" reason
  if [ -z "$pg_container" ]; then
    reason="no database container given"
  elif ! docker exec -i -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=30s -c lock_timeout=2s" "$pg_container" \
    psql -X -A -t -v ON_ERROR_STOP=1 -v day_start="$day_start" -v day_end="$day_end" -v collected_at="$collected_at" \
    -v compared_start="$compared_start" \
    -U achilles -d achilles <"$sql_file" >"$out_file" 2>/dev/null; then
    reason="database read failed"
  elif [ ! -s "$out_file" ]; then
    reason="database returned no row"
  else
    return 0
  fi
  printf '{"collected":false,"reason":"%s"}\n' "$reason" >"$out_file"
}

# Docker skips the rest of a log file from the first line it can not read, and tells only its own journal.
logs_were_whole() {
  local journal
  journal="$(journalctl -u docker.service --since "@$started" -o cat 2>/dev/null)" || return 1
  [[ "$journal" != *"Error decoding log file"* ]]
}

# Only these fields: the environment of a container holds secrets and is never read.
# ID, as docker calls the field: with Id it reads plain JSON instead, where a container without a health
# check has no Health, and fails.
run_format='{{.ID}} {{.State.StartedAt}}'
state_format='{"createdAt":{{json .Created}},"restartCount":{{.RestartCount}},"status":{{json .State.Status}},"running":{{.State.Running}},"exitCode":{{.State.ExitCode}},"oomKilled":{{.State.OOMKilled}},"startedAt":{{json .State.StartedAt}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}"none"{{end}}}'

collect_one() {
  local name="$1" out_file="$2" is_api="${3:-0}"
  local state_file="$day_tmp/${name}.state.json"
  local digest_file="$day_tmp/${name}.digests.json"
  local log_rc=0 found id started_at image state

  if ! found="$(docker inspect --format "$run_format {{.Image}} $state_format" "$name" 2>/dev/null)"; then
    printf '{"name":"%s","present":false}\n' "$name" >"$out_file"
    return 0
  fi
  read -r id started_at image state <<<"$found"
  printf '%s\n' "$state" >"$state_file"
  docker image inspect --format '{{json .RepoDigests}}' "$image" >"$digest_file" 2>/dev/null || printf '[]\n' >"$digest_file"

  # One read from the oldest line on, because docker can drop old lines between two reads: the oldest line
  # has to be from the read that gives the events. No --until: docker stops at the first line after it,
  # also when lines of the day follow. Reduce drops what is not from the day.
  docker logs --timestamps "$name" 2>&1 \
    | python3 -ISB "$collector_py" reduce "$patterns_file" "$is_api" "$day_start" "$day_end" >"$day_tmp/${name}.logs.json" \
    || log_rc=1
  # The log has to be that of the container whose state was read, up to the end of the read.
  [ "$(docker inspect --format "$run_format" "$name" 2>/dev/null)" = "$id $started_at" ] || log_rc=1

  python3 -ISB "$collector_py" container "$name" "$image" "$state_file" "$digest_file" "$day_tmp/${name}.logs.json" "$log_rc" >"$out_file"
}

mkdir -p "$day_tmp/media"
for c in "${containers[@]}"; do collect_one "$c" "$day_tmp/media/${c}.json" 0; done
if [ -n "$api_container" ]; then
  collect_one "$api_container" "$day_tmp/api.json" 1
else
  printf 'null\n' >"$day_tmp/api.json"
fi
read_db_json

logs_whole=0
if logs_were_whole; then logs_whole=1; fi
{ journalctl -u achilles-staging-deploy.service --since "@$(date -u -d "$compared_start" +%s)" -o short-unix 2>/dev/null || true; } \
  | python3 -ISB "$collector_py" assemble "$day" "$day_start" "$day_end" "$collected_at" "$media_server" "$logs_whole" \
    "$day_tmp" "$deploy_state_dir" "$backups_dir" >"$day_tmp/day.json"
chmod 600 "$day_tmp/day.json"

# Numbered files: a collection never writes over an earlier one of the same day.
next_n=1
while [ -e "$day_dir/day-${next_n}.json" ]; do next_n=$((next_n + 1)); done
dest="$day_dir/day-${next_n}.json"
mv -f "$day_tmp/day.json" "$dest"
printf 'clean-day-collect: wrote %s\n' "$dest"
