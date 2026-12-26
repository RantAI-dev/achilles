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

out_abs="$(python3 -I -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$out_dir")"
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

day_dir="$out_abs/$day"
mkdir -p "$day_dir"
chmod 700 "$out_abs" "$day_dir" 2>/dev/null || true

day_tmp="$(mktemp -d "$day_dir/.tmp.XXXXXX")"
trap 'rm -rf "$day_tmp"' EXIT

# Read-only SQL over numeric counts and anonymous epoch timestamps only.
# A recording counts as ready on the day it became ready: nothing writes to the row after that, and
# with its end as well one that ends before midnight would count on two days.
read_db_json() {
  local sql out_file="$day_tmp/db.json"
  if [ -z "$pg_container" ]; then
    printf '{"collected":false,"reason":"no database container given"}\n' >"$out_file"
    return 0
  fi
  sql="$(cat <<SQL
SELECT json_build_object(
  'collected', true,
  'meetingsHeld', COALESCE((
    SELECT COUNT(*) FROM (
      SELECT DISTINCT meeting_id, session_number
      FROM meeting_participant_sessions
      WHERE joined_at >= '${day_start}'::timestamptz AND joined_at < '${day_end}'::timestamptz
    ) s
  ), 0),
  'openMeetingStartEpochs', COALESCE((
    SELECT json_agg(EXTRACT(EPOCH FROM started_at)::bigint ORDER BY started_at)
    FROM meetings
    WHERE status = 'live' AND started_at IS NOT NULL
  ), '[]'::json),
  'sessionJoinEpochs', COALESCE((
    SELECT json_agg(e ORDER BY e) FROM (
      SELECT DISTINCT EXTRACT(EPOCH FROM joined_at)::bigint AS e
      FROM meeting_participant_sessions
      WHERE joined_at >= ('${day_start}'::timestamptz - interval '24 hours')
        AND joined_at < '${day_end}'::timestamptz
    ) s
  ), '[]'::json),
  'recordingsStarted', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE started_at >= '${day_start}'::timestamptz AND started_at < '${day_end}'::timestamptz
  ), 0),
  'recordingsReady', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status = 'ready'
      AND updated_at >= '${day_start}'::timestamptz AND updated_at < '${day_end}'::timestamptz
  ), 0),
  'recordingsFailed', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status = 'failed' AND started_at < '${day_end}'::timestamptz
      AND ((ended_at >= '${day_start}'::timestamptz AND ended_at < '${day_end}'::timestamptz)
        OR (updated_at >= '${day_start}'::timestamptz AND updated_at < '${day_end}'::timestamptz))
  ), 0),
  'recordingsOpen', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status NOT IN ('ready', 'failed') AND started_at < '${day_end}'::timestamptz
  ), 0),
  'recordingsOpenStale', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings
    WHERE status NOT IN ('ready', 'failed') AND started_at < '${day_end}'::timestamptz
      AND started_at < ('${collected_at}'::timestamptz - interval '6 hours')
  ), 0),
  'recordingsWithoutFile', COALESCE((
    SELECT COUNT(*) FROM meeting_recordings r
    LEFT JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id
    WHERE r.status = 'ready' AND r.started_at < '${day_end}'::timestamptz
      AND ((r.ended_at >= '${day_start}'::timestamptz AND r.ended_at < '${day_end}'::timestamptz)
        OR (r.updated_at >= '${day_start}'::timestamptz AND r.updated_at < '${day_end}'::timestamptz))
      AND (r.blob_id IS NULL OR b.id IS NULL OR r.size_bytes IS NULL OR r.size_bytes <= 0 OR b.status <> 'ready')
  ), 0),
  'longestDurationSeconds', COALESCE((
    SELECT MAX(duration_seconds) FROM meeting_recordings
    WHERE started_at < '${day_end}'::timestamptz
      AND (status NOT IN ('ready', 'failed')
        OR (ended_at >= '${day_start}'::timestamptz AND ended_at < '${day_end}'::timestamptz)
        OR (updated_at >= '${day_start}'::timestamptz AND updated_at < '${day_end}'::timestamptz))
  ), 0),
  'byBackend', COALESCE((
    SELECT json_agg(row_to_json(t) ORDER BY t.backend) FROM (
      SELECT
        r.recorder_backend AS backend,
        COUNT(*) FILTER (WHERE r.started_at >= '${day_start}'::timestamptz AND r.started_at < '${day_end}'::timestamptz) AS started,
        COUNT(*) FILTER (WHERE r.status = 'ready' AND r.updated_at >= '${day_start}'::timestamptz AND r.updated_at < '${day_end}'::timestamptz) AS ready,
        COUNT(*) FILTER (WHERE r.status = 'failed' AND ((r.ended_at >= '${day_start}'::timestamptz AND r.ended_at < '${day_end}'::timestamptz) OR (r.updated_at >= '${day_start}'::timestamptz AND r.updated_at < '${day_end}'::timestamptz))) AS failed,
        COUNT(*) FILTER (WHERE r.status NOT IN ('ready', 'failed')) AS open,
        COUNT(*) FILTER (WHERE r.status NOT IN ('ready', 'failed') AND r.started_at < ('${collected_at}'::timestamptz - interval '6 hours')) AS "openStale",
        COUNT(*) FILTER (WHERE r.status = 'ready' AND ((r.ended_at >= '${day_start}'::timestamptz AND r.ended_at < '${day_end}'::timestamptz) OR (r.updated_at >= '${day_start}'::timestamptz AND r.updated_at < '${day_end}'::timestamptz)) AND (r.blob_id IS NULL OR b.id IS NULL OR r.size_bytes IS NULL OR r.size_bytes <= 0 OR b.status <> 'ready')) AS "withoutFile",
        COALESCE(MAX(r.duration_seconds), 0) AS "longestDurationSeconds"
      FROM meeting_recordings r
      LEFT JOIN blobs b ON b.org_id = r.org_id AND b.id = r.blob_id
      WHERE r.started_at < '${day_end}'::timestamptz
        AND (r.status NOT IN ('ready', 'failed')
          OR (r.ended_at >= '${day_start}'::timestamptz AND r.ended_at < '${day_end}'::timestamptz)
          OR (r.updated_at >= '${day_start}'::timestamptz AND r.updated_at < '${day_end}'::timestamptz))
      GROUP BY r.recorder_backend
    ) t
  ), '[]'::json)
);
SQL
)"
  if ! docker exec -i -e PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=30s -c lock_timeout=2s" "$pg_container" \
    psql -X -A -t -v ON_ERROR_STOP=1 -U achilles -d achilles <<<"$sql" >"$day_tmp/db.raw" 2>/dev/null; then
    printf '{"collected":false,"reason":"database read failed"}\n' >"$out_file"
    return 0
  fi
  if [ -s "$day_tmp/db.raw" ]; then
    cp "$day_tmp/db.raw" "$out_file"
  else
    printf '{"collected":false,"reason":"database returned no row"}\n' >"$out_file"
  fi
}

collect_one() {
  local name="$1" out_file="$2" is_api="${3:-0}"
  local insp_file="$day_tmp/${name}.inspect.json"
  local digest_file="$day_tmp/${name}.digests.json"
  local log_rc=0 oldest_ts=""

  if ! docker inspect "$name" >"$insp_file" 2>/dev/null; then
    CLEAN_NAME="$name" python3 -I -c 'import json,os; print(json.dumps({"name":os.environ["CLEAN_NAME"],"present":False}))' >"$out_file"
    return 0
  fi

  local img_id
  img_id="$(python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); x=d[0] if isinstance(d,list) and d else d; print(x.get("Image","") if isinstance(x,dict) else "")' "$insp_file")"
  if [ -n "$img_id" ]; then
    docker image inspect --format '{{json .RepoDigests}}' "$img_id" >"$digest_file" 2>/dev/null || printf '[]\n' >"$digest_file"
  else
    printf '[]\n' >"$digest_file"
  fi

  set +e
  docker logs --timestamps "$name" 2>&1 \
    | python3 -I "$collector_py" first-ts >"$day_tmp/oldest.ts"
  local oldest_rcs=("${PIPESTATUS[@]}")
  if { [ "${oldest_rcs[0]:-1}" -eq 0 ] || [ "${oldest_rcs[0]:-1}" -eq 141 ]; } && [ "${oldest_rcs[1]:-1}" -eq 0 ]; then
    oldest_ts="$(tr -d '\r\n' <"$day_tmp/oldest.ts")"
  fi
  docker logs --timestamps --since "$day_start" --until "$day_end" "$name" 2>&1 \
    | python3 -I "$collector_py" reduce "$patterns_file" "$is_api" >"$day_tmp/${name}.logs.json"
  local pipe_rcs=("${PIPESTATUS[@]}")
  set -e
  if [ "${pipe_rcs[0]:-1}" -ne 0 ] || [ "${pipe_rcs[1]:-1}" -ne 0 ]; then
    log_rc=1
  fi

  python3 -I "$collector_py" container "$name" "$insp_file" "$digest_file" "$day_tmp/${name}.logs.json" "$log_rc" "$oldest_ts" >"$out_file"
}

mkdir -p "$day_tmp/media"
for c in "${containers[@]}"; do collect_one "$c" "$day_tmp/media/${c}.json" 0; done
if [ -n "$api_container" ]; then
  collect_one "$api_container" "$day_tmp/api.json" 1
else
  printf 'null\n' >"$day_tmp/api.json"
fi
read_db_json

python3 -I "$collector_py" assemble "$day" "$day_start" "$day_end" "$collected_at" "$media_server" "$day_tmp/media" "$day_tmp/api.json" "$day_tmp/db.json" "$deploy_state_dir" "$backups_dir" >"$day_tmp/day.json"
chmod 600 "$day_tmp/day.json"

# Numbered immutable files: never overwrite an earlier collection of the same day.
# A day that was missed has a verdict without a collection, and its number is taken too.
next_n=1
while IFS= read -r existing; do
  [ -n "$existing" ] || continue
  base="$(basename "$existing")"
  num="${base##*-}"; num="${num%.json}"
  [[ "$num" =~ ^[0-9]+$ ]] || continue
  if [ "$num" -ge "$next_n" ]; then
    next_n=$((num + 1))
  fi
done < <(find "$day_dir" -mindepth 1 -maxdepth 1 -type f \( -name 'day-*.json' -o -name 'verdict-*.json' \) | LC_ALL=C sort)

dest="$day_dir/day-${next_n}.json"
mv -f "$day_tmp/day.json" "$dest"
printf 'clean-day-collect: wrote %s\n' "$dest"
