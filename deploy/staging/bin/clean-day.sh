#!/usr/bin/env bash
# Daily wrapper for the staging clean-day report: collects yesterday (UTC) and judges it against
# the day before. Keeps all output outside the repository.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

out_dir="${ACHILLES_CLEAN_DAY_DIR:-/var/lib/achilles-staging/clean-day}"
day="${1:-$(date -u -d yesterday +%Y-%m-%d)}"
[[ "$day" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || stg_die "invalid date (want YYYY-MM-DD): $day"
prev_day="$(date -u -d "${day}T00:00:00Z -1 day" +%Y-%m-%d)"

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

prev_args=()
if [ -d "$out_dir/$prev_day" ]; then
  prev_args=(--prev "$out_dir/$prev_day")
fi
"$bin_dir/clean-day-judge.sh" --day "$out_dir/$day" "${prev_args[@]}"
