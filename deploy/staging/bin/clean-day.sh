#!/usr/bin/env bash
# Daily wrapper for the staging clean-day report: collects yesterday (UTC) and judges it against
# the newest earlier day folder and verdict. Keeps all output outside the repository.
# Note: recorder containers and restarts/panics of the API server are not read.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

out_dir="${ACHILLES_CLEAN_DAY_DIR:-/var/lib/achilles-staging/clean-day}"
day="${1:-$(date -u -d yesterday +%Y-%m-%d)}"
[[ "$day" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || stg_die "invalid date (want YYYY-MM-DD): $day"
date -u -d "${day}T00:00:00Z" +%Y-%m-%d >/dev/null 2>&1 || stg_die "invalid calendar date: $day"
today_utc="$(date -u +%Y-%m-%d)"
[[ "$day" < "$today_utc" ]] || stg_die "date must be before today UTC ($today_utc): $day"

bin_dir="$(dirname "$0")"
out_abs="$(python3 -I -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$out_dir")"
repo_root="$(git -C "$bin_dir" rev-parse --show-toplevel 2>/dev/null || true)"
if [ -n "$repo_root" ]; then
  repo_abs="$(cd "$repo_root" && pwd -P)"
  case "$out_abs/" in
    "$repo_abs/"*) stg_die "output directory must be outside the repository: $out_abs" ;;
  esac
fi
mkdir -p "$out_abs"
exec 9>"$out_abs/.clean-day.lock"
flock -n 9 || stg_die "another clean-day run is already holding $out_abs/.clean-day.lock"

api_container="${ACHILLES_CLEAN_DAY_API_CONTAINER:-${STG_PROJECT}-server-1}"
pg_container="${ACHILLES_CLEAN_DAY_PG_CONTAINER:-${STG_PROJECT}-postgres-1}"

media_server="$(stg_media_server 2>/dev/null || printf 'invalid')"
if [ "$media_server" = invalid ]; then
  media_service="media"
else
  media_service="$(stg_media_service "$media_server")"
fi
media_list="${ACHILLES_CLEAN_DAY_MEDIA_CONTAINERS:-${STG_PROJECT}-${media_service}-1}"

read -r -a media_containers <<<"$media_list"
[ "${#media_containers[@]}" -gt 0 ] || stg_die "ACHILLES_CLEAN_DAY_MEDIA_CONTAINERS is empty"

"$bin_dir/clean-day-collect.sh" \
  --out "$out_abs" \
  --date "$day" \
  --media-server "$media_server" \
  --api-container "$api_container" \
  --pg-container "$pg_container" \
  --deploy-state-dir "$STG_STATE" \
  --backups-dir "$STG_BACKUPS" \
  "${media_containers[@]}" >/dev/null

# Find the newest earlier date folder with day-*.json and the newest earlier verdict.json.
prev_day_dir=""
prev_verdict_file=""
prev_verdict_date=""
if [ -d "$out_dir" ]; then
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    name="${d##*/}"
    [[ "$name" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    [[ "$name" < "$day" ]] || continue
    if compgen -G "$d/day-*.json" >/dev/null; then
      prev_day_dir="$d"
    fi
    if [ -f "$d/verdict.json" ]; then
      prev_verdict_file="$d/verdict.json"
      prev_verdict_date="$name"
    fi
  done < <(find "$out_dir" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort)
fi

# Fill any missed calendar days between the newest earlier verdict and this day.
if [ -n "$prev_verdict_date" ]; then
  gap_day="$(date -u -d "${prev_verdict_date}T00:00:00Z +1 day" +%Y-%m-%d)"
  while [[ "$gap_day" < "$day" ]]; do
    missed_args=(--missed "$out_dir/$gap_day" --date "$gap_day")
    [ -n "$prev_verdict_file" ] && missed_args+=(--prev-verdict "$prev_verdict_file")
    "$bin_dir/clean-day-judge.sh" "${missed_args[@]}"
    prev_verdict_file="$out_dir/$gap_day/verdict.json"
    gap_day="$(date -u -d "${gap_day}T00:00:00Z +1 day" +%Y-%m-%d)"
  done
fi

judge_args=(--day "$out_dir/$day")
[ -n "$prev_day_dir" ] && judge_args+=(--prev "$prev_day_dir")
[ -n "$prev_verdict_file" ] && judge_args+=(--prev-verdict "$prev_verdict_file")
"$bin_dir/clean-day-judge.sh" "${judge_args[@]}"
