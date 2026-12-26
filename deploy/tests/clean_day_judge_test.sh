#!/usr/bin/env bash
# Tests for deploy/staging/bin/clean-day-judge.sh rows.
set -uo pipefail
# shellcheck source=clean_day_test_lib.sh
. "$(cd "$(dirname "$0")" && pwd)/clean_day_test_lib.sh"

setup "clean baseline passes six active rows and ignores mid-day gaps"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"gaps":[{"fromTs":"2026-12-25T02:00:00.000Z","toTs":"2026-12-25T06:00:00.000Z","seconds":14400}]}}')"
judge_case --prev "$T/days/2026-12-24"
[ "$(cat "$T/rc")" = 0 ] || fail "exit $(cat "$T/rc"): $(cat "$T/err")"
assert_row "media server" "clean" "achilles media server"
assert_row "same program" "clean" "compared with 2026-12-24"
assert_row "restarts" "clean" "compared with 2026-12-24"
assert_row "panics" "clean"
assert_row "lost work" "clean" "1st, 2nd, 4th, 8th"
assert_row "refused access" "clean" "API 401=2 403=1"
assert_row "meetings and recordings" "clean"
assert_row "consent" "can not be told" "not read yet"
assert_row "made meeting" "can not be told" "not read yet"
assert_verdict "CAN NOT BE TOLD"
teardown

setup "crash restart count rise next to a deploy is not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"restartCount":1,"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

setup "recreated container with nonzero restart count next to a deploy is not clean"
write_day "$T/days/2026-12-24" 2026-12-24 "$(media_json '{"restartCount":3}')"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"restartCount":1,"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z"}}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

setup "recreated container marks panics and lost work can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z"}}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "clean" "nobody joined in 24h before"
assert_row "panics" "can not be told" "went with the old container"
assert_row "lost work" "can not be told" "went with the old container"
teardown

setup "recreated container with a panic line still turns panics not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z","events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","patternId":"media_engine_panic","reason":"media engine panicked"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "not clean" "media engine panicked"
assert_row "lost work" "can not be told" "went with the old container"
teardown

setup "container not running turns restarts not clean"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"running":false,"status":"exited"}')"
judge_case
assert_row "restarts" "not clean" "container not running"
assert_verdict "NOT CLEAN"
teardown

setup "unexplained start time change turns restarts not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T11:00:00Z"}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "unexplained restart"
assert_verdict "NOT CLEAN"
teardown

setup "deploy restart with same bytes and no meeting running stays clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
d["database"]["sessionJoinEpochs"] = [1798174800]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "clean"
assert_row "restarts" "clean" "nobody joined in 24h before"
teardown

setup "deploy restart with a running meeting turns restarts not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
d["database"]["openMeetingStartEpochs"] = [1798167000]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "cut a running meeting"
assert_verdict "NOT CLEAN"
teardown

setup "no day before turns same program and restarts can not be told"
write_day "$T/days/2026-12-25" 2026-12-25
judge_case
assert_row "same program" "can not be told" "no day before"
assert_row "restarts" "can not be told" "day before was not read"
teardown

setup "container absent on day before turns same program and restarts can not be told"
write_day "$T/days/2026-12-24" 2026-12-24 '{"mediaContainers":[]}'
write_day "$T/days/2026-12-25" 2026-12-25
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "can not be told" "no earlier digest"
assert_row "restarts" "can not be told" "not present on 2026-12-24"
teardown

setup "other bytes restarts the count"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"imageDigest":"sha256:2222222222222222222222222222222222222222222222222222222222222222","startedAt":"2026-12-25T03:02:00Z"}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "not clean" "count starts again"
assert_row "restarts" "not clean" "count starts again"
assert_verdict "NOT CLEAN"
teardown

setup "panic log line turns panics not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","patternId":"media_engine_panic","reason":"media engine panicked"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "not clean" "media engine panicked"
teardown

setup "exit code 70 turns panics not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"running":false,"status":"exited","exitCode":70}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "not clean" "exit code 70"
teardown

setup "lost end of a room turns lost work not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"lost_work","patternId":"room_end_not_told","reason":"the end of a room was not told"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "lost work" "not clean" "the end of a room was not told"
teardown

setup "exit code 3 turns lost work not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"running":false,"status":"exited","exitCode":3}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "lost work" "not clean" "exit code 3"
teardown

setup "expected refusal stays clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"invalid token: expired"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "clean" "1 expected refusal(s)"
teardown

setup "fault refusal turns refused access not clean with reason and count"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"internal error"},{"ts":"2026-12-25T12:01:00.000Z","category":"refusal","reason":"internal error"},{"ts":"2026-12-25T12:02:00.000Z","category":"refusal","reason":"the server is busy"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "not clean" "internal error (2), the server is busy (1)"
assert_verdict "NOT CLEAN"
teardown

setup "server going away inside a deploy window stays clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T03:01:00.000Z","category":"refusal","reason":"the server is going away"}]}}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "clean" "1 expected refusal(s)"
teardown

setup "server going away outside a deploy window is a fault"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"the server is going away"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "not clean" "the server is going away (1)"
assert_verdict "NOT CLEAN"
teardown

setup "unknown refusal is can not be told and shows only sha256 hash"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","unknownSha256":"a1b2c3d4e5f6"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "can not be told" "sha256:a1b2c3d4e5f6 (count=1"
assert_verdict "CAN NOT BE TOLD"
teardown

setup "M6 not found and metadata refusals are expected and engine busy is a fault"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"room not found"},{"ts":"2026-12-25T12:01:00.000Z","category":"refusal","reason":"participant not found"},{"ts":"2026-12-25T12:02:00.000Z","category":"refusal","reason":"track not found"},{"ts":"2026-12-25T12:03:00.000Z","category":"refusal","reason":"permissions denied: cannot update metadata"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "clean" "4 expected refusal(s)"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"the media engine is busy"}]}}')"
rm -f "$T/days/2026-12-25/verdict-1.json" "$T/days/2026-12-25/verdict.json"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "not clean" "the media engine is busy (1)"
teardown

setup "M2 unhealthy container turns restarts not clean"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"health":"unhealthy"}')"
judge_case
assert_row "restarts" "not clean" "unhealthy at collection time"
teardown

setup "M3 unknown error lines mark lost work can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T08:00:00.000Z","category":"unknown_error","msg":"cannot accept a signalling connection"},{"ts":"2026-12-25T08:05:00.000Z","category":"unknown_error","unknownSha256":"deadbeef0123"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "lost work" "can not be told" "cannot accept a signalling connection (count=1"
assert_row "lost work" "can not be told" "sha256:deadbeef0123 (count=1"
teardown

setup "M4 unreadable API or media logs turn refused access can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"apiContainer":{"name":"achilles-staging-server-1","present":true,"logs":{"readable":false,"httpRefusals":{"401":0,"403":0}}}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "can not be told" "API container logs unreadable"
rm -f "$T/days/2026-12-25/verdict-1.json" "$T/days/2026-12-25/verdict.json"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"readable":false}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "can not be told" "logs unreadable"
assert_row "lost work" "can not be told" "logs unreadable"
assert_row "refused access" "can not be told" "logs unreadable"
teardown

setup "M9 no log line kept turns panics, lost work and refused access can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"oldestTs":null}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "can not be told" "no log line kept"
assert_row "lost work" "can not be told" "no log line kept"
assert_row "refused access" "can not be told" "no log line kept"
teardown

setup "M9 OOM killed container turns restarts not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"oomKilled":true}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "OOM killed"
teardown

setup "M9 media-wait-timeout and database not read on deploy restart and missing db row"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":True}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "cut a running meeting"
rm -f "$T/days/2026-12-25/verdict-1.json" "$T/days/2026-12-25/verdict.json"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
d["database"] = {"collected": False, "reason": "database read failed"}
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "can not be told" "database not read"
assert_row "meetings and recordings" "can not be told" "database read failed"
teardown

setup "M9 deploy status filter and deploy window bounds"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"fail-probe","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "unexplained restart"
rm -f "$T/days/2026-12-25/verdict-1.json" "$T/days/2026-12-25/verdict.json"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:15:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "unexplained restart"
teardown

setup "M7 one missing container does not hide a crash on another container"
write_day "$T/days/2026-12-24" 2026-12-24 '{"mediaContainers":[{"name":"m-1","present":true,"running":true,"restartCount":0,"imageDigest":"sha256:11","createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","logs":{"readable":true,"oldestTs":"2026-12-20T00:00:05.000Z","gaps":[],"events":[]}},{"name":"m-2","present":true,"running":true,"restartCount":0,"imageDigest":"sha256:22","createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","logs":{"readable":true,"oldestTs":"2026-12-20T00:00:05.000Z","gaps":[],"events":[]}}]}'
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"m-1","present":true,"running":true,"restartCount":3,"imageDigest":"sha256:11","createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-25T05:00:00Z","logs":{"readable":true,"oldestTs":"2026-12-20T00:00:05.000Z","gaps":[],"events":[]}},{"name":"m-2","present":false}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

setup "failed recording turns meetings and recordings not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"recordingsFailed":1}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "not clean" "1 recording(s) failed"
teardown

setup "ready recording without file turns meetings and recordings not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"recordingsWithoutFile":2}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "not clean" "2 ready recording(s) have no file"
teardown

setup "open recording under 6 hours turns meetings and recordings can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"recordingsOpen":1,"recordingsOpenStale":0}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "can not be told" "1 recording(s) still open"
assert_verdict "CAN NOT BE TOLD"
teardown

setup "open recording over 6 hours turns meetings and recordings not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"recordingsOpen":1,"recordingsOpenStale":1}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "not clean" "1 recording(s) still open over 6 hours"
assert_verdict "NOT CLEAN"
teardown

setup "zero meetings turns meetings and recordings can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"meetingsHeld":0,"recordingsStarted":0,"recordingsReady":0}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "can not be told" "no meeting on that day"
teardown

setup "oldest log line after day start flags incomplete log"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"oldestTs":"2026-12-25T02:00:00.000Z"}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "can not be told" "after day start"
assert_row "lost work" "can not be told" "after day start"
teardown

setup "new container with oldest line over 5 minutes after creation flags incomplete log"
write_day "$T/days/2026-12-24" 2026-12-24 '{"mediaContainers":[]}'
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"createdAt":"2026-12-25T03:00:00Z","startedAt":"2026-12-25T03:00:05Z","logs":{"oldestTs":"2026-12-25T03:06:00.000Z"}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "can not be told" "after container creation"
assert_row "lost work" "can not be told" "after container creation"
teardown

setup "missing container turns same program, panics, lost work and refused access can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":false}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "can not be told" "container missing"
assert_row "panics" "can not be told" "container missing"
assert_row "lost work" "can not be told" "container missing"
assert_row "refused access" "can not be told" "container missing"
teardown

setup "deploy restart with a recent join in prior 24h turns restarts can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day-1.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
d["database"]["sessionJoinEpochs"] = [1798167000]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "can not be told" "someone joined in the 24h before"
teardown

setup "livekit media server turns media server row can not be told"
write_day "$T/days/2026-12-24" 2026-12-24 '{"mediaServer":"livekit"}'
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaServer":"livekit"}'
judge_case --prev "$T/days/2026-12-24"
assert_row "media server" "can not be told" "not achilles"
teardown

setup "media server switch from livekit to achilles turns media server row can not be told"
write_day "$T/days/2026-12-24" 2026-12-24 '{"mediaServer":"livekit"}'
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaServer":"achilles"}'
judge_case --prev "$T/days/2026-12-24"
assert_row "media server" "can not be told" "changed from livekit to achilles"
teardown

setup "new media container without a deploy turns media server row can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"createdAt":"2026-12-25T05:00:00Z","startedAt":"2026-12-25T05:00:05Z","logs":{"oldestTs":"2026-12-25T05:00:10.000Z"}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "media server" "can not be told" "without a deploy"
teardown

finish_suite "clean_day_judge_test"
