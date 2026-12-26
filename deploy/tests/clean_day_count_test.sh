#!/usr/bin/env bash
# Tests for the count of clean days, most of them from end to end through clean-day.sh.
set -uo pipefail
# shellcheck source=clean_day_test_lib.sh
. "$(cd "$(dirname "$0")" && pwd)/clean_day_test_lib.sh"

# A machine whose days can be clean. Nothing reads the rows "consent" and "made meeting" yet, so with
# the judge as it is no day is. The copy that runs here leaves these two rows out.
machine_with_clean_days() {
  machine
  cp -r "$BIN" "$T/bin"
  sed -i 's/for name in ("consent", "made meeting")/for name in ()/' "$T/bin/clean_day_judge.py"
  ! grep -q '"consent"' "$T/bin/clean_day_judge.py" || fail "the two rows nobody reads are still in the copy"
  CLEAN_DAY="$T/bin/clean-day.sh"
}

# day_is <date> <verdict> <the count that is printed> [the time it runs at]
day_is() {
  run_day "$1" "${4:-}" || fail "$1: $(cat "$T/err")"
  grep -q "^$1 $2 (" "$T/line" || fail "$1 is not $2: $(cat "$T/line")"
  grep -qF "count: $3" "$T/line" || fail "after $1 the count is not '$3': $(cat "$T/line")"
}

setup "each day adds to the count and the result shows its dates and sums"
machine_with_clean_days
day_is 2026-12-08 "CAN NOT BE TOLD" "0 clean day(s) [], 0 day(s) from the first to the last, 0 can not be told, 0 not collected, 0 meeting(s), 0 recording(s)"
day_is 2026-12-09 CLEAN "1 clean day(s) [2026-12-09], 1 day(s) from the first to the last, 0 can not be told, 0 not collected, 2 meeting(s), 1 recording(s)"
printf 'broken: not a line of the log\n' >"$M/media.log"
day_is 2026-12-10 "CAN NOT BE TOLD" "1 clean day(s) [2026-12-09], 1 day(s)"
: >"$M/media.log"
day_is 2026-12-12 CLEAN "2 clean day(s) [2026-12-09, 2026-12-12], 4 day(s) from the first to the last, 1 can not be told, 1 not collected, 4 meeting(s), 2 recording(s)"
teardown

setup "a day found not clean after later days were judged starts the count again on its date"
machine_with_clean_days
for day in 08 09 10 11; do run_day "2026-12-$day" || fail "$(cat "$T/err")"; done
grep -qF "count: 3 clean day(s) [2026-12-09, 2026-12-10, 2026-12-11]" "$T/line" || fail "$(cat "$T/line")"
database_is 1
day_is 2026-12-10 "NOT CLEAN" "1 clean day(s) [2026-12-11]" 2026-12-12T09:00:00Z
database_is
day_is 2026-12-12 CLEAN "2 clean day(s) [2026-12-11, 2026-12-12]"
# A third collection that finds nothing does not make the day better.
day_is 2026-12-10 "NOT CLEAN" "2 clean day(s) [2026-12-11, 2026-12-12]" 2026-12-13T09:00:00Z
teardown

setup "a missed day that is collected later and is not clean starts the count again on its date"
machine_with_clean_days
for day in 08 09 11; do run_day "2026-12-$day" || fail "$(cat "$T/err")"; done
grep -qF "count: 2 clean day(s) [2026-12-09, 2026-12-11], 3 day(s) from the first to the last, 0 can not be told, 1 not collected" "$T/line" || fail "$(cat "$T/line")"
printf '%s\n' "2026-12-10T09:00:00.000000000Z thread 'main' (7) panicked at src/main.rs:4:5:" >"$M/media.log"
day_is 2026-12-10 "NOT CLEAN" "1 clean day(s) [2026-12-11]" 2026-12-12T09:00:00Z
: >"$M/media.log"
day_is 2026-12-12 CLEAN "2 clean day(s) [2026-12-11, 2026-12-12]"
teardown

setup "collecting the day before again after a crash does not hide the crash"
machine_with_clean_days
for day in 08 09 10; do run_day "2026-12-$day" || fail "$(cat "$T/err")"; done
container_is 1 2026-12-11T15:00:00Z
day_is 2026-12-10 CLEAN "2 clean day(s) [2026-12-09, 2026-12-10]" 2026-12-11T20:00:00Z
day_is 2026-12-11 "NOT CLEAN" "0 clean day(s)"
assert_row "restarts" "not clean" "crash restart (count 0->1)" "$M/out/2026-12-11"
teardown

setup "a crash on a day that was first collected late shows on the next day"
machine_with_clean_days
for day in 08 09; do run_day "2026-12-$day" || fail "$(cat "$T/err")"; done
container_is 1 2026-12-10T15:00:00Z
day_is 2026-12-10 "CAN NOT BE TOLD" "1 clean day(s) [2026-12-09]" 2026-12-11T20:00:00Z
assert_row "restarts" "can not be told" "first collected at 2026-12-11T20:00:00Z" "$M/out/2026-12-10"
day_is 2026-12-11 "NOT CLEAN" "0 clean day(s)"
assert_row "restarts" "not clean" "crash restart (count 0->1)" "$M/out/2026-12-11"
teardown

setup "a second collection keeps the first one and its verdict"
machine
run_day 2026-12-09 || fail "$(cat "$T/err")"
cp -r "$M/out/2026-12-09" "$T/kept"
run_day 2026-12-09 || fail "$(cat "$T/err")"
for name in day-1.json verdict-1.json; do
  cmp -s "$T/kept/$name" "$M/out/2026-12-09/$name" || fail "$name was written over"
done
[ -f "$M/out/2026-12-09/day-2.json" ] && [ -f "$M/out/2026-12-09/verdict-2.json" ] || fail "no second collection"
teardown

# count_is <clean/can not be told/not collected/meetings/recordings after each day>...; stdin: <date> <verdict> <digest> <meetings> <recordings>
count_is() {
  python3 -IB - "$BIN" "$T/days" "$(cat)" "$@" <<'PY' || fail "wrong count"
import json, os, sys
sys.path.insert(0, sys.argv[1])
from clean_day_count import count_days
out, days, wanted = sys.argv[2], sys.argv[3], sys.argv[4:]
got = []
for line in days.splitlines():
    date, verdict, digest, meetings, recordings = line.split()
    os.makedirs(os.path.join(out, date))
    with open(os.path.join(out, date, "verdict-1.json"), "w") as fh:
        json.dump({"verdict": verdict.replace("_", " "), "digestKey": digest.strip("-"),
                   "meetingsHeld": int(meetings), "recordingsReady": int(recordings)}, fh)
    c = count_days(out)
    got.append("/".join(str(n) for n in (len(c["cleanDays"]), c["canNotBeTold"], c["notCollected"], c["meetings"], c["recordings"])))
if got != wanted:
    print(f"got    {got}\nwanted {wanted}", file=sys.stderr)
    raise SystemExit(1)
PY
}

setup "counter over ten made days handles clean, unknown, not clean, and other bytes"
count_is 1/0/0/3/2 2/0/0/7/5 2/0/0/7/5 3/1/0/9/7 0/0/0/0/0 1/0/0/3/3 2/0/0/5/4 1/0/0/6/5 1/0/0/6/5 2/1/0/10/9 <<'DAYS'
2026-12-10 CLEAN d1 3 2
2026-12-11 CLEAN d1 4 3
2026-12-12 CAN_NOT_BE_TOLD - 1 1
2026-12-13 CLEAN d1 2 2
2026-12-14 NOT_CLEAN d1 5 4
2026-12-15 CLEAN d1 3 3
2026-12-16 CLEAN d1 2 1
2026-12-17 CLEAN d2 6 5
2026-12-18 CAN_NOT_BE_TOLD d2 9 9
2026-12-19 CLEAN d2 4 4
DAYS
teardown

setup "other bytes on a day that can not be told start the count again"
count_is 1/0/0/1/1 0/0/0/0/0 1/0/0/1/1 <<'DAYS'
2026-12-10 CLEAN d1 1 1
2026-12-11 CAN_NOT_BE_TOLD d2 1 1
2026-12-12 CLEAN d2 1 1
DAYS
teardown

setup "missed days: one in 7 holds the count, two 7 days apart hold it, two in 7 start it again"
count_is 1/0/0/2/1 2/0/1/5/3 2/0/1/5/3 2/0/1/5/3 2/0/1/5/3 2/0/1/5/3 2/0/1/5/3 3/5/2/6/4 3/5/2/6/4 1/0/0/4/3 2/0/0/8/6 <<'DAYS'
2026-12-01 CLEAN d1 2 1
2026-12-03 CLEAN d1 3 2
2026-12-04 CAN_NOT_BE_TOLD - 0 0
2026-12-05 CAN_NOT_BE_TOLD - 0 0
2026-12-06 CAN_NOT_BE_TOLD - 0 0
2026-12-07 CAN_NOT_BE_TOLD - 0 0
2026-12-08 CAN_NOT_BE_TOLD - 0 0
2026-12-10 CLEAN d1 1 1
2026-12-11 CAN_NOT_BE_TOLD - 0 0
2026-12-13 CLEAN d1 4 3
2026-12-14 CLEAN d1 4 3
DAYS
teardown

finish_suite "clean_day_count_test"
