#!/usr/bin/env bash
# Judges the newest day-<n>.json in a day folder, writes verdict-<n>.json without overwriting
# earlier verdicts, and updates verdict.json to the worst verdict of that day.
set -euo pipefail

usage() {
  printf 'achilles-staging: usage: clean-day-judge.sh --day <dir> [--prev <dir>] [--prev-verdict <file>] [--patterns <tsv>]\n' >&2
  printf '   or: clean-day-judge.sh --missed <dir> --date YYYY-MM-DD [--prev-verdict <file>]\n' >&2
  printf '   or: clean-day-judge.sh --count <verdict.json>...\n' >&2
  exit 1
}

day_dir=""
prev_dir=""
prev_verdict_file=""
missed_date=""
bin_dir="$(dirname "$0")"
patterns_file="$bin_dir/clean-day-patterns.tsv"
judge_py="$bin_dir/clean_day_judge.py"
mode="judge"
count_files=()

while [ $# -gt 0 ]; do
  case "$1" in
    --day) [ $# -ge 2 ] || usage; day_dir="$2"; shift 2 ;;
    --prev) [ $# -ge 2 ] || usage; prev_dir="$2"; shift 2 ;;
    --prev-verdict) [ $# -ge 2 ] || usage; prev_verdict_file="$2"; shift 2 ;;
    --patterns) [ $# -ge 2 ] || usage; patterns_file="$2"; shift 2 ;;
    --missed) [ $# -ge 2 ] || usage; mode="missed"; day_dir="$2"; shift 2 ;;
    --date) [ $# -ge 2 ] || usage; missed_date="$2"; shift 2 ;;
    --count)
      mode="count"
      shift
      while [ $# -gt 0 ]; do count_files+=("$1"); shift; done
      ;;
    *) usage ;;
  esac
done

command -v python3 >/dev/null 2>&1 || {
  printf 'achilles-staging: python3 is required for clean-day-judge.sh\n' >&2
  exit 1
}
[ -r "$judge_py" ] || {
  printf 'achilles-staging: judge helper not readable: %s\n' "$judge_py" >&2
  exit 1
}

if [ "$mode" = "count" ]; then
  [ "${#count_files[@]}" -gt 0 ] || usage
  exec python3 -IB "$judge_py" count "${count_files[@]}"
fi
if [ "$mode" = "missed" ]; then
  [ -n "$day_dir" ] && [ -n "$missed_date" ] || usage
  exec python3 -IB "$judge_py" missed "$day_dir" "$missed_date" "$prev_verdict_file"
fi

[ -n "$day_dir" ] || usage
exec python3 -IB "$judge_py" judge "$day_dir" "$prev_dir" "$prev_verdict_file" "$patterns_file"
