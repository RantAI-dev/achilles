#!/usr/bin/env bash
# Tests for the rows of deploy/staging/bin/clean_day_judge.py.
set -uo pipefail
# shellcheck source=clean_day_test_lib.sh
. "$(cd "$(dirname "$0")" && pwd)/clean_day_test_lib.sh"

setup "clean baseline passes seven active rows and ignores mid-day gaps"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"gaps":[{"fromTs":"2026-12-25T02:00:00.000Z","toTs":"2026-12-25T06:00:00.000Z","seconds":14400}]}}'
judge_case
assert_row "media server" "clean" "achilles media server"
assert_row "same program" "clean" "compared with 2026-12-24"
assert_row "restarts" "clean" "compared with 2026-12-24"
assert_row "panics" "clean"
assert_row "lost work" "clean" "1st, 2nd, 4th, 8th"
assert_row "unknown errors" "clean"
assert_row "refused access" "clean" "API 401=2 403=1"
assert_row "meetings and recordings" "clean"
assert_row "consent" "can not be told" "not read yet"
assert_row "made meeting" "can not be told" "not read yet"
assert_verdict "CAN NOT BE TOLD"
teardown

setup "crash restart count rise next to a deploy is not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"restartCount":1,"startedAt":"2026-12-25T03:02:00Z"}' "{$DEPLOY}"
judge_case
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

setup "recreated container with nonzero restart count next to a deploy is not clean"
write_day 2026-12-24 '{"restartCount":3}'
write_day 2026-12-25 '{"restartCount":1,"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z"}}' "{$DEPLOY}"
judge_case
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

setup "recreated container marks panics and lost work can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z"}}' "{$DEPLOY}"
judge_case
assert_row "restarts" "clean" "nobody joined in the 24h before"
assert_row "panics" "can not be told" "went with the old container"
assert_row "lost work" "can not be told" "went with the old container"
teardown

setup "recreated container with a panic line still turns panics not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z","events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","patternId":"media_engine_panic","reason":"media engine panicked"}]}}'
judge_case
assert_row "panics" "not clean" "media engine panicked"
assert_row "lost work" "can not be told" "went with the old container"
teardown

setup "container not running turns restarts not clean"
write_day 2026-12-25 '{"running":false,"status":"exited"}'
judge_case
assert_row "restarts" "not clean" "container not running"
assert_verdict "NOT CLEAN"
teardown

setup "unexplained start time change turns restarts not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"startedAt":"2026-12-25T11:00:00Z"}'
judge_case
assert_row "restarts" "not clean" "unexplained restart"
assert_verdict "NOT CLEAN"
teardown

setup "deploy restart with same bytes and no meeting running stays clean"
write_day 2026-12-24
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00Z"}' "{$DEPLOY,\"database\":{\"sessionJoinEpochs\":[1798174800]}}"
judge_case
assert_row "same program" "clean"
assert_row "restarts" "clean" "nobody joined in the 24h before"
teardown

setup "deploy restart with a running meeting turns restarts not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00Z"}' "{$DEPLOY,\"database\":{\"openMeetingStartEpochs\":[1798167000]}}"
judge_case
assert_row "restarts" "not clean" "cut a running meeting"
assert_verdict "NOT CLEAN"
teardown

setup "no day before turns same program and restarts can not be told"
write_day 2026-12-25
judge_case
assert_row "same program" "can not be told" "no earlier digest"
assert_row "restarts" "can not be told" "no earlier state"
teardown

setup "container absent on day before turns same program and restarts can not be told"
write_day 2026-12-24 '{}' '{"mediaContainers":[]}'
write_day 2026-12-25
judge_case
assert_row "same program" "can not be told" "no earlier digest"
assert_row "restarts" "can not be told" "no earlier state"
teardown

setup "other bytes restarts the count"
write_day 2026-12-24
write_day 2026-12-25 '{"imageDigest":"sha256:2222222222222222222222222222222222222222222222222222222222222222","startedAt":"2026-12-25T03:02:00Z"}'
judge_case
assert_row "same program" "not clean" "count starts again"
assert_row "restarts" "not clean" "count starts again"
assert_verdict "NOT CLEAN"
teardown

setup "panic log line turns panics not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","patternId":"media_engine_panic","reason":"media engine panicked"}]}}'
judge_case
assert_row "panics" "not clean" "media engine panicked"
teardown

setup "exit code 70 turns panics not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"running":false,"status":"exited","exitCode":70}'
judge_case
assert_row "panics" "not clean" "exit code 70"
teardown

setup "lost end of a room turns lost work not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"lost_work","patternId":"room_end_not_told","reason":"the end of a room was not told"}]}}'
judge_case
assert_row "lost work" "not clean" "the end of a room was not told"
teardown

setup "exit code 3 turns lost work not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"running":false,"status":"exited","exitCode":3}'
judge_case
assert_row "lost work" "not clean" "exit code 3"
teardown

setup "expected refusal stays clean"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"invalid token: expired"}]}}'
judge_case
assert_row "refused access" "clean" "1 expected refusal(s)"
teardown

setup "fault refusal turns refused access not clean with reason and count"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"internal error"},{"ts":"2026-12-25T12:01:00.000Z","category":"refusal","reason":"internal error"},{"ts":"2026-12-25T12:02:00.000Z","category":"refusal","reason":"the server is busy"}]}}'
judge_case
assert_row "refused access" "not clean" "internal error (2), the server is busy (1)"
assert_verdict "NOT CLEAN"
teardown

setup "server going away inside a deploy window stays clean"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T03:01:00.000Z","category":"refusal","reason":"the server is going away"}]}}' "{$DEPLOY}"
judge_case
assert_row "refused access" "clean" "1 expected refusal(s)"
teardown

setup "server going away outside a deploy window is a fault"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"the server is going away"}]}}'
judge_case
assert_row "refused access" "not clean" "the server is going away (1)"
assert_verdict "NOT CLEAN"
teardown

setup "unknown refusal is can not be told and shows only sha256 hash"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","unknownSha256":"a1b2c3d4e5f6"}]}}'
judge_case
assert_row "refused access" "can not be told" "sha256:a1b2c3d4e5f6 (count=1"
assert_verdict "CAN NOT BE TOLD"
teardown

setup "not found and metadata refusals are expected and engine busy is a fault"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"room not found"},{"ts":"2026-12-25T12:01:00.000Z","category":"refusal","reason":"participant not found"},{"ts":"2026-12-25T12:02:00.000Z","category":"refusal","reason":"track not found"},{"ts":"2026-12-25T12:03:00.000Z","category":"refusal","reason":"permissions denied: cannot update metadata"}]}}'
judge_case
assert_row "refused access" "clean" "4 expected refusal(s)"
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"the media engine is busy"}]}}'
judge_case
assert_row "refused access" "not clean" "the media engine is busy (1)"
teardown

setup "unhealthy container turns restarts not clean"
write_day 2026-12-25 '{"health":"unhealthy"}'
judge_case
assert_row "restarts" "not clean" "unhealthy at collection time"
teardown

setup "unknown error lines have a row of their own that says how to see them"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T08:05:00.250Z","category":"unknown_error","unknownSha256":"deadbeef0123"},{"ts":"2026-12-25T08:00:00.500Z","category":"unknown_error","msg":"cannot accept a signalling connection"},{"ts":"2026-12-25T12:00:00.000Z","category":"lost_work","reason":"the end of a room was not told"}]}}'
judge_case
assert_row "lost work" "not clean" "the end of a room was not told"
assert_row "unknown errors" "can not be told" "2 error line(s) nobody has named, first at 2026-12-25T08:00:00.500Z"
assert_row "unknown errors" "can not be told" "cannot accept a signalling connection (count=1"
assert_row "unknown errors" "can not be told" "sha256:deadbeef0123 (count=1"
assert_row "unknown errors" "can not be told" "docker logs --since 2026-12-25T08:00:00.500Z --until 2026-12-25T08:05:01.250Z $MEDIA"
teardown

setup "an event that was sent again and never seen taken turns lost work can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T08:00:00.000Z","category":"unanswered"}]}}'
judge_case
assert_row "lost work" "can not be told" "sent again at 2026-12-25T08:00:00.000Z and never seen taken"
teardown

setup "unreadable API or media logs turn refused access can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"apiContainer":{"name":"achilles-staging-server-1","present":true,"logs":{"readable":false,"httpRefusals":{"401":0,"403":0}}}}'
judge_case
assert_row "refused access" "can not be told" "achilles-staging-server-1: logs unreadable"
write_day 2026-12-25 '{"logs":{"readable":false}}'
judge_case
assert_row "panics" "can not be told" "logs unreadable"
assert_row "lost work" "can not be told" "logs unreadable"
assert_row "unknown errors" "can not be told" "logs unreadable"
assert_row "refused access" "can not be told" "logs unreadable"
teardown

setup "no log line kept turns panics, lost work and refused access can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"oldestTs":null}}'
judge_case
assert_row "panics" "can not be told" "no log line kept"
assert_row "lost work" "can not be told" "no log line kept"
assert_row "refused access" "can not be told" "no log line kept"
teardown

setup "OOM killed container turns restarts not clean"
write_day 2026-12-24
write_day 2026-12-25 '{"oomKilled":true}'
judge_case
assert_row "restarts" "not clean" "OOM killed"
teardown

setup "media-wait-timeout and database not read on deploy restart and missing db row"
write_day 2026-12-24
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00Z"}' "{${DEPLOY/false/true}}"
judge_case
assert_row "restarts" "not clean" "cut a running meeting"
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00Z"}' "{$DEPLOY,\"database\":{\"collected\":false,\"reason\":\"database read failed\"}}"
judge_case
assert_row "restarts" "can not be told" "database not read"
assert_row "meetings and recordings" "can not be told" "database read failed"
teardown

setup "a deploy explains no restart before its start or after its end"
write_day 2026-12-24
for at in 02:59:59 03:05:01; do
  write_day 2026-12-25 "{\"startedAt\":\"2026-12-25T${at}Z\"}" "{$DEPLOY}"
  judge_case
  assert_row "restarts" "not clean" "unexplained restart"
done
teardown

setup "one missing container does not hide a crash on another container"
write_day 2026-12-24 '{}' '{"mediaContainers":[{"name":"m-1"},{"name":"m-2"}]}'
write_day 2026-12-25 '{}' '{"mediaContainers":[{"name":"m-1","restartCount":3,"startedAt":"2026-12-25T05:00:00Z"},{"name":"m-2","present":false}]}'
judge_case
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

setup "failed recording turns meetings and recordings not clean"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"database":{"recordingsFailed":1}}'
judge_case
assert_row "meetings and recordings" "not clean" "1 recording(s) failed"
teardown

setup "ready recording without file turns meetings and recordings not clean"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"database":{"recordingsWithoutFile":2}}'
judge_case
assert_row "meetings and recordings" "not clean" "2 ready recording(s) have no file"
teardown

setup "deleted recording turns meetings and recordings can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"database":{"recordingsDeleted":1}}'
judge_case
assert_row "meetings and recordings" "can not be told" "1 recording(s) deleted"
teardown

setup "open recording under 6 hours turns meetings and recordings can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"database":{"recordingsOpen":1,"recordingsOpenStale":0}}'
judge_case
assert_row "meetings and recordings" "can not be told" "1 recording(s) still open"
assert_verdict "CAN NOT BE TOLD"
teardown

setup "open recording over 6 hours turns meetings and recordings not clean"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"database":{"recordingsOpen":1,"recordingsOpenStale":1}}'
judge_case
assert_row "meetings and recordings" "not clean" "1 recording(s) still open over 6 hours"
assert_verdict "NOT CLEAN"
teardown

setup "zero meetings turns meetings and recordings can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"database":{"meetingsHeld":0,"recordingsStarted":0,"recordingsReady":0}}'
judge_case
assert_row "meetings and recordings" "can not be told" "no meeting on that day"
teardown

setup "oldest log line after day start flags incomplete log"
write_day 2026-12-24
write_day 2026-12-25 '{"logs":{"oldestTs":"2026-12-25T02:00:00.000Z"}}'
judge_case
assert_row "panics" "can not be told" "the oldest line is from 2026-12-25T02:00:00.000Z"
assert_row "lost work" "can not be told" "the oldest line is from 2026-12-25T02:00:00.000Z"
write_day 2026-12-25 '{"logs":{"oldestTs":"2026-12-25T00:00:00.000Z"}}'
judge_case
assert_row "panics" "can not be told" "the oldest line is from 2026-12-25T00:00:00.000Z"
teardown

setup "new container with oldest line over 5 minutes after creation flags incomplete log"
write_day 2026-12-24 '{}' '{"mediaContainers":[]}'
write_day 2026-12-25 '{"createdAt":"2026-12-25T03:00:00Z","startedAt":"2026-12-25T03:00:05Z","logs":{"oldestTs":"2026-12-25T03:06:00.000Z"}}'
judge_case
assert_row "panics" "can not be told" "the oldest line is from 2026-12-25T03:06:00.000Z"
assert_row "lost work" "can not be told" "the oldest line is from 2026-12-25T03:06:00.000Z"
teardown

setup "missing container turns same program, restarts, panics, lost work and refused access can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{}' '{"mediaContainers":[{"name":"achilles-staging-media-1","present":false}]}'
judge_case
assert_row "same program" "can not be told" "container missing"
assert_row "restarts" "can not be told" "container missing"
assert_row "panics" "can not be told" "container missing"
assert_row "lost work" "can not be told" "container missing"
assert_row "refused access" "can not be told" "container missing"
teardown

setup "deploy restart with a recent join in prior 24h turns restarts can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00Z"}' "{$DEPLOY,\"database\":{\"sessionJoinEpochs\":[1798167000]}}"
judge_case
assert_row "restarts" "can not be told" "someone joined in the 24h before"
teardown

setup "livekit media server turns media server row can not be told"
write_day 2026-12-24 '{}' '{"mediaServer":"livekit"}'
write_day 2026-12-25 '{}' '{"mediaServer":"livekit"}'
judge_case
assert_row "media server" "can not be told" "not achilles"
teardown

setup "media server switch from livekit to achilles turns media server row can not be told"
write_day 2026-12-24 '{}' '{"mediaServer":"livekit"}'
write_day 2026-12-25 '{}' '{"mediaServer":"achilles"}'
judge_case
assert_row "media server" "can not be told" "changed from livekit"
teardown

setup "new media container without a deploy turns media server row can not be told"
write_day 2026-12-24
write_day 2026-12-25 '{"createdAt":"2026-12-25T05:00:00Z","startedAt":"2026-12-25T05:00:05Z","logs":{"oldestTs":"2026-12-25T05:00:10.000Z"}}'
judge_case
assert_row "media server" "can not be told" "without a deploy"
teardown

setup "a restart after midnight counts on this day, also when the day before has seen it"
write_day 2026-12-24 '{"startedAt":"2026-12-25T00:10:00Z"}'
write_day 2026-12-25 '{"startedAt":"2026-12-25T00:10:00Z"}'
judge_case
assert_row "restarts" "not clean" "unexplained restart"
teardown

setup "a container made after midnight tells nothing of the log of this day"
write_day 2026-12-25 '{"createdAt":"2026-12-26T00:05:00Z","startedAt":"2026-12-26T00:05:01Z","logs":{"oldestTs":"2026-12-26T00:05:02.000Z"}}'
judge_case
assert_row "panics" "can not be told" "went with the old container"
teardown

setup "a day first collected more than an hour after its end tells no state of the containers"
write_day 2026-12-24
write_day 2026-12-25 '{"restartCount":1,"running":false,"exitCode":70}' '{"collectedAt":"2026-12-26T01:00:01Z"}'
judge_case
for row in "media server" "same program" "restarts"; do
  assert_row "$row" "can not be told" "first collected at 2026-12-26T01:00:01Z"
done
assert_row "panics" "clean"
write_day 2026-12-25 '{}' '{"collectedAt":"2026-12-26T01:00:00Z"}'
judge_case
assert_row "restarts" "clean"
teardown

setup "the state is that of the first collection, the log and the database that of the newest"
write_day 2026-12-24
write_day 2026-12-25 '{"restartCount":2,"startedAt":"2026-12-26T09:00:00Z","logs":{"events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","reason":"rust thread panic"}]}}' '{"collectedAt":"2026-12-26T10:00:00Z","database":{"recordingsFailed":1}}'
mv "$T/days/2026-12-25/day-1.json" "$T/days/2026-12-25/day-2.json"
write_day 2026-12-25
judge_case
assert_row "restarts" "clean"
assert_row "panics" "not clean" "rust thread panic"
assert_row "meetings and recordings" "not clean" "1 recording(s) failed"
teardown

setup "other bytes that came just after midnight are not hidden by a second collection of the day before"
write_day 2026-12-24 '{"imageDigest":"sha256:2222"}' '{"collectedAt":"2026-12-25T00:50:00Z"}'
mv "$T/days/2026-12-24/day-1.json" "$T/days/2026-12-24/day-2.json"
write_day 2026-12-24
write_day 2026-12-25 '{"imageDigest":"sha256:2222"}'
judge_case
assert_row "same program" "not clean" "other bytes"
teardown

setup "a run that was stopped while it wrote its verdict does not change it on the next run"
write_day 2026-12-24
write_day 2026-12-25 '{"oomKilled":true}'
py judge "$T/days" 2026-12-24 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
rm "$T/days/2026-12-25/verdict-1.json"
py judge_cut "$T/days" os.remove || fail "the run was not stopped"
cp "$T/days/2026-12-25/verdict-1.json" "$T/kept"
write_day 2026-12-25 '{}' '{"database":{"recordingsFailed":1}}'
mv "$T/days/2026-12-25/day-1.json" "$T/days/2026-12-25/day-2.json"
write_day 2026-12-25 '{"oomKilled":true}'
py judge "$T/days" 2026-12-25 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
[ -f "$T/days/2026-12-25/verdict-2.json" ] || fail "no second verdict"
cmp -s "$T/kept" "$T/days/2026-12-25/verdict-1.json" || fail "the first verdict was written over"
teardown

setup "a fault that only the collection of a stopped run saw still counts"
write_day 2026-12-24
py judge "$T/days" 2026-12-24 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
write_day 2026-12-25 '{}' '{"database":{"recordingsFailed":1}}'
py judge_cut "$T/days" os.link || fail "the run was not stopped"
[ ! -e "$T/days/2026-12-25/verdict-1.json" ] || fail "the run was stopped after its verdict"
mv "$T/days/2026-12-25/day-1.json" "$T/kept"
write_day 2026-12-25 '{}' '{"database":{"recordingsDeleted":1}}'
mv "$T/days/2026-12-25/day-1.json" "$T/days/2026-12-25/day-2.json"
mv "$T/kept" "$T/days/2026-12-25/day-1.json"
py judge "$T/days" 2026-12-25 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
assert_verdict "NOT CLEAN"
grep -qF "1 recording(s) failed" "$T/line" || fail "the fault is not named: $(cat "$T/line")"
teardown

setup "a day that was collected and not judged is judged on the next run, whatever its date"
write_day 2026-12-24
write_day 2026-12-25
write_day 2026-12-26
py judge "$T/days" 2026-12-25 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
[ -f "$T/days/2026-12-26/verdict-1.json" ] || fail "2026-12-26 has no verdict"
grep -qF "3 can not be told [2026-12-24, 2026-12-25, 2026-12-26], 0 not collected in time []" "$T/line" || fail "$(cat "$T/line")"
teardown

setup "a collection that can not be judged is listed by date, as missed only when it was made late"
write_day 2026-12-24
write_day 2026-12-25
printf '{"date": "2026-12-25", "windowSt' >"$T/days/2026-12-25/day-1.json"
touch -d 2026-12-26T00:15:00Z "$T/days/2026-12-25/day-1.json"
judge_case
assert_verdict "CAN NOT BE TOLD"
grep -qF "(judge: day-1.json can not be judged)" "$T/line" || fail "$(cat "$T/line")"
grep -qF "2 can not be told [2026-12-24, 2026-12-25], 0 not collected in time []" "$T/line" || fail "$(cat "$T/line")"
grep -qF "2026-12-25/day-1.json can not be judged: JSONDecodeError" "$T/err" || fail "nothing says so: $(cat "$T/err")"
touch -d 2026-12-26T01:00:01Z "$T/days/2026-12-25/day-1.json"
judge_case
grep -qF "1 can not be told [2026-12-24], 1 not collected in time [2026-12-25]" "$T/line" || fail "$(cat "$T/line")"
# Beside it, a verdict that is worse stays the verdict of the day, and one that is better does not.
write_day 2026-12-25 '{"oomKilled":true}'
printf '{' >"$T/days/2026-12-25/day-2.json"
judge_case
assert_verdict "NOT CLEAN"
write_day 2026-12-25
judge_case
sed -i 's/"verdict": "CAN NOT BE TOLD"/"verdict": "CLEAN"/' "$T/days/2026-12-25/verdict-1.json"
py judge "$T/days" 2026-12-25 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
assert_verdict "CAN NOT BE TOLD"
grep -qF "(judge: day-2.json can not be judged)" "$T/line" || fail "$(cat "$T/line")"
# The first collection was judged, and its verdict says that it was made in time.
grep -qF "2 can not be told [2026-12-24, 2026-12-25], 0 not collected in time []" "$T/line" || fail "$(cat "$T/line")"
teardown

setup "a damaged first collection hides no fault that a later one shows, and nothing stands in for its state"
write_day 2026-12-24
for damaged in '' '{"date": "2026-12-25", "windowSt' '{}'; do
  write_day 2026-12-25 '{"imageDigest":"sha256:2222","oomKilled":true,"logs":{"events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","reason":"media engine panicked"}]}}' '{"database":{"recordingsFailed":1}}'
  mv "$T/days/2026-12-25/day-1.json" "$T/days/2026-12-25/day-2.json"
  printf '%s' "$damaged" >"$T/days/2026-12-25/day-1.json"
  judge_case
  assert_verdict "NOT CLEAN"
  assert_row "panics" "not clean" "media engine panicked"
  assert_row "meetings and recordings" "not clean" "1 recording(s) failed"
  for row in "media server" "same program" "restarts"; do
    assert_row "$row" "can not be told" "day-1.json can not be read"
  done
done
# The later one knows the deploys of the day as well.
write_day 2026-12-25 '{"logs":{"events":[{"ts":"2026-12-25T03:01:00.000Z","category":"refusal","reason":"the server is going away"}]}}' "{$DEPLOY}"
mv "$T/days/2026-12-25/day-1.json" "$T/days/2026-12-25/day-2.json"
printf '{' >"$T/days/2026-12-25/day-1.json"
judge_case
assert_row "refused access" "clean" "1 expected refusal(s)"
teardown

setup "the log of the API container has to cover the day as well"
write_day 2026-12-24
api_logs() { write_day 2026-12-25 '{}' "{\"apiContainer\":$1}"; judge_case; }
api_logs '{"logs":{"oldestTs":null}}'
assert_row "refused access" "can not be told" "achilles-staging-server-1: no log line kept by docker"
api_logs '{"logs":{"oldestTs":"2026-12-25T12:00:00.000Z"}}'
assert_row "refused access" "can not be told" "achilles-staging-server-1: incomplete log, the oldest line is from 2026-12-25T12:00:00.000Z"
assert_row "panics" "clean"
api_logs '{"createdAt":"2026-12-25T03:00:00Z","logs":{"oldestTs":"2026-12-25T03:05:01.000Z"}}'
assert_row "refused access" "can not be told" "achilles-staging-server-1: incomplete log"
api_logs '{"createdAt":"2026-12-26T00:05:00Z","logs":{"oldestTs":"2026-12-26T00:05:02.000Z"}}'
assert_row "refused access" "can not be told" "went with the old container (achilles-staging-server-1)"
api_logs '{"present":false}'
assert_row "refused access" "can not be told" "API container missing"
teardown

setup "the row says from when the numbers of a replaced API container are"
new_api='{"apiContainer":{"createdAt":"2026-12-25T03:00:00Z","logs":{"oldestTs":"2026-12-25T03:00:02.000Z"}}}'
write_day 2026-12-24
write_day 2026-12-25 '{}' "$new_api"
judge_case
assert_row "refused access" "clean" "API 401=2 403=1 since 2026-12-25T03:00:00Z, the log before went with the old container"
teardown

setup "the row says nothing of a log before when no earlier API container is known"
nothing_said() {
  judge_case
  assert_row "refused access" "clean"
  grep -qF 'API 401=2 403=1"' "$T/days/2026-12-25/verdict-1.json" || fail "$1: $(grep "API 401" "$T/days/2026-12-25/verdict-1.json")"
}
write_day 2026-12-25 '{}' "$new_api"
nothing_said "no earlier day"
for api in '{"present":false}' null; do
  write_day 2026-12-24 '{}' "{\"apiContainer\":$api}"
  nothing_said "$api on the earlier day"
done
write_day 2026-12-24
write_day 2026-12-25
nothing_said "the same container"
teardown

setup "a day without a collection is named"
write_day 2026-12-24
for folder in none empty; do
  [ "$folder" = none ] || mkdir "$T/days/2026-12-25"
  if py judge "$T/days" 2026-12-25 "$T/line" "$T/err"; then fail "judged a day that nobody collected"; fi
  grep -qF "achilles-staging: no day-<n>.json in $T/days/2026-12-25" "$T/err" || fail "$folder: $(tail -n 1 "$T/err")"
done
teardown

# 03:02:00 is 1798167720.
setup "someone who joined, or a meeting that began, a tenth of a second before a restart counts"
write_day 2026-12-24
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00.900000000Z"}' "{$DEPLOY,\"database\":{\"sessionJoinEpochs\":[1798167720.800000]}}"
judge_case
assert_row "restarts" "can not be told" "someone joined in the 24h before"
write_day 2026-12-25 '{"startedAt":"2026-12-25T03:02:00.900000000Z"}' "{$DEPLOY,\"database\":{\"openMeetingStartEpochs\":[1798167720.800000]}}"
judge_case
assert_row "restarts" "not clean" "cut a running meeting"
teardown

finish_suite "clean_day_judge_test"
