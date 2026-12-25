#!/usr/bin/env bash
# Daily wrapper for the staging clean-day report: collects yesterday (UTC) and judges it against
# the newest earlier day folder and verdict. Keeps all output outside the repository.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

out_dir="${ACHILLES_CLEAN_DAY_DIR:-/var/lib/achilles-staging/clean-day}"
day="${1:-$(date -u -d yesterday +%Y-%m-%d)}"
[[ "$day" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || stg_die "invalid date (want YYYY-MM-DD): $day"

api_container="${ACHILLES_CLEAN_DAY_API_CONTAINER:-${STG_PROJECT}-server-1}"
pg_container="${ACHILLES_CLEAN_DAY_PG_CONTAINER:-${STG_PROJECT}-postgres-1}"
media_list="${ACHILLES_CLEAN_DAY_MEDIA_CONTAINERS:-${STG_PROJECT}-livekit-1}"

read -r -a media_containers <<<"$media_list"
[ "${#media_containers[@]}" -gt 0 ] || stg_die "ACHILLES_CLEAN_DAY_MEDIA_CONTAINERS is empty"

bin_dir="$(dirname "$0")"
"$bin_dir/clean-day-collect.sh" \
  --out "$out_dir" \
  --date "$day" \
  --api-container "$api_container" \
  --pg-container "$pg_container" \
  --deploy-state-dir "$STG_STATE" \
  --backups-dir "$STG_BACKUPS" \
  "${media_containers[@]}" >/dev/null

# Find the newest earlier date folder with day.json and the newest earlier verdict.json, so a
# missed timer run does not reset the count or drop restart comparisons.
prev_day_dir=""
prev_verdict_file=""
if [ -d "$out_dir" ]; then
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    name="${d##*/}"
    [[ "$name" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || continue
    [[ "$name" < "$day" ]] || continue
    if [ -f "$d/day.json" ]; then
      prev_day_dir="$d"
    fi
    if [ -f "$d/verdict.json" ]; then
      prev_verdict_file="$d/verdict.json"
    fi
  done < <(find "$out_dir" -mindepth 1 -maxdepth 1 -type d | LC_ALL=C sort)
fi

judge_args=(--day "$out_dir/$day")
[ -n "$prev_day_dir" ] && judge_args+=(--prev "$prev_day_dir")
[ -n "$prev_verdict_file" ] && judge_args+=(--prev-verdict "$prev_verdict_file")
"$bin_dir/clean-day-judge.sh" "${judge_args[@]}"
