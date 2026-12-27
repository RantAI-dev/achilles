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

# The days 08 to 10 with nothing wrong, collected once through clean-day.sh for all tests that begin so.
setup "each day adds to the count and the result shows its dates and sums"
machine_with_clean_days
day_is 2026-12-08 "CAN NOT BE TOLD" "0 clean day(s) [], 0 day(s) from the first to the last, 1 can not be told [2026-12-08], 0 not collected in time [], 0 meeting(s), 0 recording(s)"
day_is 2026-12-09 CLEAN "1 clean day(s) [2026-12-09], 1 day(s) from the first to the last, 1 can not be told [2026-12-08], 0 not collected in time [], 2 meeting(s), 1 recording(s)"
day_is 2026-12-10 CLEAN "2 clean day(s) [2026-12-09, 2026-12-10], 2 day(s) from the first to the last"
BEGIN="$(mktemp -d)"
cp -r "$M"/out/2026-12-* "$BEGIN"
teardown

# machine_after <day of December>...: a machine on which these of the three days are collected.
machine_after() {
  machine_with_clean_days
  local day
  for day in "$@"; do cp -r "$BEGIN/2026-12-$day" "$M/out"; done
}

setup "the result shows the dates that can not be told or were missed"
machine_after 08 09
printf 'broken: not a line of the log\n' >"$M/media.log"
day_is 2026-12-10 "CAN NOT BE TOLD" "1 clean day(s) [2026-12-09], 1 day(s) from the first to the last, 2 can not be told [2026-12-08, 2026-12-10], 0 not"
: >"$M/media.log"
day_is 2026-12-12 CLEAN "2 clean day(s) [2026-12-09, 2026-12-12], 4 day(s) from the first to the last, 2 can not be told [2026-12-08, 2026-12-10], 1 not collected in time [2026-12-11], 4 meeting(s), 2 recording(s)"
teardown

setup "a day found not clean after later days were judged starts the count again on its date"
machine_after 08 09 10
run_day 2026-12-11 || fail "$(cat "$T/err")"
grep -qF "count: 3 clean day(s) [2026-12-09, 2026-12-10, 2026-12-11]" "$T/line" || fail "$(cat "$T/line")"
database_is 1
day_is 2026-12-10 "NOT CLEAN" "1 clean day(s) [2026-12-11]" 2026-12-12T09:00:00Z
database_is
day_is 2026-12-12 CLEAN "2 clean day(s) [2026-12-11, 2026-12-12]"
# A third collection that finds nothing does not make the day better.
day_is 2026-12-10 "NOT CLEAN" "2 clean day(s) [2026-12-11, 2026-12-12]" 2026-12-13T09:00:00Z
teardown

setup "a missed day that is collected later and is not clean starts the count again on its date"
machine_after 08 09
run_day 2026-12-11 || fail "$(cat "$T/err")"
grep -qF "count: 2 clean day(s) [2026-12-09, 2026-12-11], 3 day(s) from the first to the last, 1 can not be told [2026-12-08], 1 not collected in time [2026-12-10]" "$T/line" || fail "$(cat "$T/line")"
printf '%s\n' "2026-12-10T09:00:00.000000000Z thread 'main' (7) panicked at src/main.rs:4:5:" >"$M/media.log"
day_is 2026-12-10 "NOT CLEAN" "1 clean day(s) [2026-12-11]" 2026-12-12T09:00:00Z
: >"$M/media.log"
day_is 2026-12-12 CLEAN "2 clean day(s) [2026-12-11, 2026-12-12]"
teardown

setup "collecting the day before again after a crash does not hide the crash"
machine_after 08 09 10
container_is 1 2026-12-11T15:00:00Z
day_is 2026-12-10 CLEAN "2 clean day(s) [2026-12-09, 2026-12-10]" 2026-12-11T20:00:00Z
day_is 2026-12-11 "NOT CLEAN" "0 clean day(s)"
assert_row "restarts" "not clean" "crash restart (count 0->1)" "$M/out/2026-12-11"
teardown

setup "a crash on a day that was first collected late shows on the next day"
machine_after 08 09
container_is 1 2026-12-10T15:00:00Z
day_is 2026-12-10 "CAN NOT BE TOLD" "1 clean day(s) [2026-12-09]" 2026-12-11T20:00:00Z
assert_row "restarts" "can not be told" "first collected at 2026-12-11T20:00:00Z" "$M/out/2026-12-10"
day_is 2026-12-11 "NOT CLEAN" "0 clean day(s)"
assert_row "restarts" "not clean" "crash restart (count 0->1)" "$M/out/2026-12-11"
teardown

setup "an earlier day that can not be read costs neither the collection of the day nor makes it clean"
machine_after 08 09 10
printf '2026-12-11T%s.000000000Z {"level":"info","msg":"x"}\n' 09:00:00 09:10:00 >"$M/media.log"
for broken in '' '{"date": "2026-12-10", "windowStart'; do
  printf '%s' "$broken" >"$M/out/2026-12-10/day-1.json"
  rm -rf "$M/out/2026-12-11"
  day_is 2026-12-11 "CAN NOT BE TOLD" "2 clean day(s) [2026-12-09, 2026-12-10]"
  grep -qF "the earlier day can not be read, so deploys and joins are read since 2026-12-11T00:00:00Z only" "$T/err" || fail "nothing says so: $(cat "$T/err")"
  py collected "$M/out/2026-12-11" 'assert m["logs"]["readable"] and len(m["logs"]["gaps"]) == 1 and d["database"]["collected"] and d["apiContainer"]["present"], d' \
    || fail "the collection is not whole"
  assert_row "same program" "can not be told" "no earlier digest to compare" "$M/out/2026-12-11"
  assert_row "restarts" "can not be told" "no earlier state to compare" "$M/out/2026-12-11"
done
teardown

setup "a second collection keeps the first one and its verdict"
machine_after 09
cp -r "$M/out/2026-12-09" "$T/kept"
rm "$M/docker.journal"
# It was collected in time once, so it is not a missed day.
day_is 2026-12-09 "CAN NOT BE TOLD" "0 clean day(s) [], 0 day(s) from the first to the last, 1 can not be told [2026-12-09], 0 not collected in time []" 2026-12-12T09:00:00Z
for name in day-1.json verdict-1.json; do
  cmp -s "$T/kept/$name" "$M/out/2026-12-09/$name" || fail "$name was written over"
done
[ -f "$M/out/2026-12-09/day-2.json" ] && [ -f "$M/out/2026-12-09/verdict-2.json" ] || fail "no second collection"
grep -qF '"seenInTime": true' "$M/out/2026-12-09/verdict-2.json" || fail "the second verdict takes the time of its own collection"
teardown

setup "a day whose first collection is damaged is not clean by a later one"
machine_after 08 09 10
rm "$M/out/2026-12-10/verdict-1.json"
printf '{"date": "2026-12-10", "windowSt' >"$M/out/2026-12-10/day-1.json"
# The time of the file says whether that collection was made in time.
touch -d 2026-12-11T00:15:00Z "$M/out/2026-12-10/day-1.json"
day_is 2026-12-10 "CAN NOT BE TOLD" "1 clean day(s) [2026-12-09], 1 day(s) from the first to the last, 2 can not be told [2026-12-08, 2026-12-10], 0 not" 2026-12-11T00:45:00Z
py row "$M/out/2026-12-10" "restarts" "can not be told" "day-1.json can not be read" || fail "the later collection was not judged"
grep -qF '"verdict": "CAN NOT BE TOLD"' "$M/out/2026-12-10/verdict-2.json" || fail "the later collection makes it clean"
rm "$M/out/2026-12-10/verdict-2.json"
touch -d 2026-12-11T01:00:01Z "$M/out/2026-12-10/day-1.json"
py judge "$M/out" 2026-12-10 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
grep -qF "[2026-12-08], 1 not collected in time [2026-12-10]" "$T/line" || fail "$(cat "$T/line")"
teardown

setup "other bytes of a day still start the count again when its first collection is damaged later"
machine_after 08 09 10
sed -i 's/"digestKey": "/&other /' "$M/out/2026-12-10/verdict-1.json"
printf '{' >"$M/out/2026-12-10/day-1.json"
day_is 2026-12-10 "CAN NOT BE TOLD" "0 clean day(s) [], 0 day(s) from the first to the last, 1 can not be told [2026-12-10], 0 not" 2026-12-11T00:45:00Z
teardown

setup "a damaged verdict is judged again, and a whole one is never written over"
write_day 2026-12-24
write_day 2026-12-25 '{"oomKilled":true}'
judge_case
verdict="$T/days/2026-12-25/verdict-1.json"
cp "$verdict" "$T/kept"
whole="$(stat -c %i "$T/days/2026-12-24/verdict-1.json")"
for damaged in "$(head -c 60 "$T/kept")" '' null '[]' '{}' '"CLEAN"' '{"verdict":"CLEAN"}' "$(sed 's/"NOT CLEAN"/"FINE"/' "$T/kept")" \
  "$(sed 's/"seenInTime": true/"seenInTime": 1/' "$T/kept")" "$(sed 's/"meetingsHeld": 4/"meetingsHeld": "4"/' "$T/kept")" \
  "$(sed 's/"digestKey": .*,/"digestKey": null,/' "$T/kept")" "$(sed 's/"reason": .*,/"reason": null,/' "$T/kept")"; do
  printf '%s' "$damaged" >"$verdict"
  py judge "$T/days" 2026-12-25 "$T/line" "$T/err" || fail "judge failed on $damaged: $(tail -n 1 "$T/err")"
  assert_verdict "NOT CLEAN"
  cmp -s "$T/kept" "$verdict" || fail "still there: $damaged"
done
[ "$(stat -c %i "$T/days/2026-12-24/verdict-1.json")" = "$whole" ] || fail "a whole verdict was written anew"
teardown

setup "a day whose verdict and collection are both damaged can not be told, and the count goes on"
for day in 24 25 26; do write_day "2026-12-$day"; done
py judge "$T/days" 2026-12-26 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
printf '{' >"$T/days/2026-12-25/day-1.json"
: >"$T/days/2026-12-25/verdict-1.json"
touch -d 2026-12-26T00:15:00Z "$T"/days/2026-12-25/*
for step in "both are there" "the collection is gone"; do
  py judge "$T/days" 2026-12-26 "$T/line" "$T/err" || fail "judge failed: $(tail -n 1 "$T/err")"
  grep -qF "3 can not be told [2026-12-24, 2026-12-25, 2026-12-26], 0 not collected in time []" "$T/line" || fail "$step: $(cat "$T/line")"
  rm -f "$T/days/2026-12-25/day-1.json"
done
teardown

setup "a verdict gets its name when it is on the disk, never over another file, and leaves nothing beside it"
write_day 2026-12-25
py judge_publishing "$T/days" 2026-12-25 "$T/line" "$T/err" "" || fail "see above"
cp "$T/days/2026-12-25/verdict-1.json" "$T/other"
echo >>"$T/other"
rm "$T/days/2026-12-25/verdict-1.json"
py judge_publishing "$T/days" 2026-12-25 "$T/line" "$T/err" "$T/other" || fail "see above"
cmp -s "$T/other" "$T/days/2026-12-25/verdict-1.json" || fail "another file was written over"
[ "$(ls -A "$T/days/2026-12-25")" = $'day-1.json\nverdict-1.json' ] || fail "left behind: $(ls -A "$T/days/2026-12-25")"
teardown

setup "a missed day that is collected later does not bring back the days before it"
machine_after 09 10
run_day 2026-12-11 || fail "$(cat "$T/err")"
grep -qF "count: 3 clean day(s) [2026-12-09, 2026-12-10, 2026-12-11]" "$T/line" || fail "$(cat "$T/line")"
day_is 2026-12-14 CLEAN "1 clean day(s) [2026-12-14]"
rm "$M/docker.journal"
: >"$M/db.json"
day_is 2026-12-12 "CAN NOT BE TOLD" "1 clean day(s) [2026-12-14], 1 day(s) from the first to the last, 0 can not be told [], 1 not collected in time [2026-12-13]" 2026-12-15T09:00:00Z
: >"$M/docker.journal"
printf '%s\n' "2026-12-12T09:00:00.000000000Z thread 'main' (7) panicked at src/main.rs:4:5:" >"$M/media.log"
day_is 2026-12-12 "NOT CLEAN" "1 clean day(s) [2026-12-14]" 2026-12-15T10:00:00Z
teardown
rm -r "$BEGIN"

# count_is <clean/can not be told/missed/meetings/recordings after each day>...; stdin: <date> <verdict> <digest> <meetings> <recordings>
count_is() {
  py counts "$T/days" "$(cat)" "$@" || fail "wrong count"
}

setup "counter over ten made days handles clean, unknown, not clean, and other bytes"
count_is 1/0/0/3/2 2/0/0/7/5 2/1/0/7/5 3/1/0/9/7 0/0/0/0/0 1/0/0/3/3 2/0/0/5/4 1/0/0/6/5 1/1/0/6/5 2/1/0/10/9 <<'DAYS'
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
count_is 1/0/0/1/1 0/1/0/0/0 1/1/0/1/1 <<'DAYS'
2026-12-10 CLEAN d1 1 1
2026-12-11 CAN_NOT_BE_TOLD d2 1 1
2026-12-12 CLEAN d2 1 1
DAYS
teardown

setup "missed days: one in 7 holds the count, two 7 days apart hold it, two in 7 start it again"
count_is 1/0/0/2/1 2/0/1/5/3 2/1/1/5/3 2/2/1/5/3 2/3/1/5/3 2/4/1/5/3 2/5/1/5/3 3/5/2/6/4 3/6/2/6/4 1/0/1/4/3 2/0/1/8/6 <<'DAYS'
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
