#!/usr/bin/env bash
# Tests for deploy/staging/bin/clean-day-collect.sh, clean-day-judge.sh, clean-day.sh and
# clean-day-patterns.tsv.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
BIN="$here/../staging/bin"
COLLECT="$BIN/clean-day-collect.sh"
JUDGE="$BIN/clean-day-judge.sh"
WRAPPER="$BIN/clean-day.sh"
PATTERNS="$BIN/clean-day-patterns.tsv"

failures=0
passed=0
case_name=""
case_ok=1
T=""

fail() {
  echo "FAIL [$case_name] $*"
  failures=$((failures + 1))
  case_ok=0
}

setup() {
  case_name="$1"
  case_ok=1
  T="$(mktemp -d)"
  mkdir -p "$T/days/2026-12-24" "$T/days/2026-12-25"
}

teardown() {
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}

write_day() {
  local dir="$1" date="$2"
  shift 2
  mkdir -p "$dir"
  python3 -I - "$dir/day.json" "$date" "$@" <<'PY'
import json, sys
from datetime import datetime, timedelta, timezone

out_path, date = sys.argv[1], sys.argv[2]
overrides = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
next_date = (datetime.strptime(date, "%Y-%m-%d").replace(tzinfo=timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")

doc = {
    "schemaVersion": 1,
    "date": date,
    "collectedAt": f"{next_date}T00:15:00Z",
    "windowStart": f"{date}T00:00:00Z",
    "windowEnd": f"{next_date}T00:00:00Z",
    "mediaContainers": [
        {
            "name": "achilles-staging-media-1",
            "present": True,
            "imageDigest": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
            "status": "running",
            "running": True,
            "restartCount": 0,
            "exitCode": 0,
            "oomKilled": False,
            "createdAt": "2026-12-20T00:00:00Z",
            "startedAt": "2026-12-20T00:00:00Z",
            "finishedAt": "",
            "logs": {
                "readable": True,
                "lineCount": 100,
                "oldestTs": "2026-12-20T00:00:05.000Z",
                "firstTs": f"{date}T00:00:10.000Z",
                "lastTs": f"{date}T23:59:50.000Z",
                "gaps": [],
                "events": [],
                "httpRefusals": {"401": 0, "403": 0},
            },
        }
    ],
    "apiContainer": {
        "name": "achilles-staging-server-1",
        "present": True,
        "imageDigest": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "status": "running",
        "running": True,
        "restartCount": 0,
        "exitCode": 0,
        "oomKilled": False,
        "createdAt": "2026-12-20T00:00:00Z",
        "startedAt": "2026-12-20T00:00:00Z",
        "finishedAt": "",
        "logs": {
            "readable": True,
            "lineCount": 50,
            "oldestTs": "2026-12-20T00:00:05.000Z",
            "firstTs": f"{date}T00:00:10.000Z",
            "lastTs": f"{date}T23:59:50.000Z",
            "gaps": [],
            "events": [],
            "httpRefusals": {"401": 2, "403": 1},
        },
    },
    "database": {
        "collected": True,
        "meetingsHeld": 4,
        "meetingWindows": [],
        "recordingsStarted": 3,
        "recordingsReady": 3,
        "recordingsFailed": 0,
        "recordingsOpen": 0,
        "recordingsOpenStale": 0,
        "recordingsWithoutFile": 0,
        "longestDurationSeconds": 1800,
        "byBackend": [],
    },
    "deploys": {
        "releaseSha": "0123456789abcdef0123456789abcdef01234567",
        "releaseUpdatedAt": "2026-12-20T00:00:00Z",
        "currentSha": "0123456789abcdef0123456789abcdef01234567",
        "previousSha": "",
        "pinnedSha": "",
        "events": [],
    },
}

def merge(dst, src):
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(dst.get(k), dict):
            merge(dst[k], v)
        else:
            dst[k] = v

merge(doc, overrides)
with open(out_path, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, indent=2)
PY
}

media_json() {
  python3 -I - "$@" <<'PY'
import json, sys
patch = json.loads(sys.argv[1])
c = {
    "name": "achilles-staging-media-1",
    "present": True,
    "imageDigest": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    "status": "running",
    "running": True,
    "restartCount": 0,
    "exitCode": 0,
    "oomKilled": False,
    "createdAt": "2026-12-20T00:00:00Z",
    "startedAt": "2026-12-20T00:00:00Z",
    "finishedAt": "",
    "logs": {
        "readable": True,
        "lineCount": 10,
        "oldestTs": "2026-12-20T00:00:05.000Z",
        "firstTs": "2026-12-25T00:00:10.000Z",
        "lastTs": "2026-12-25T23:59:50.000Z",
        "gaps": [],
        "events": [],
        "httpRefusals": {"401": 0, "403": 0},
    },
}
for k, v in patch.items():
    if k == "logs":
        c["logs"].update(v)
    else:
        c[k] = v
print(json.dumps({"mediaContainers": [c]}))
PY
}

judge_case() {
  bash "$JUDGE" --day "$T/days/2026-12-25" "$@" --patterns "$PATTERNS" >"$T/line" 2>"$T/err"
  echo $? >"$T/rc"
}

assert_row() {
  local row_name="$1" want_status="$2" want_substr="${3:-}"
  python3 -I - "$T/days/2026-12-25/verdict.json" "$row_name" "$want_status" "$want_substr" <<'PY' || fail "row '$row_name' did not match status='$want_status' substr='$want_substr'"
import json, sys
path, rname, want_st, want_sub = sys.argv[1:5]
v = json.load(open(path, "r", encoding="utf-8"))
for r in v["rows"]:
    if r["name"] == rname:
        if r["status"] != want_st:
            print(f"got status={r['status']!r} reason={r['reason']!r}", file=sys.stderr)
            raise SystemExit(1)
        if want_sub and want_sub not in r["reason"]:
            print(f"reason={r['reason']!r} missing {want_sub!r}", file=sys.stderr)
            raise SystemExit(1)
        raise SystemExit(0)
print(f"row {rname!r} not found", file=sys.stderr)
raise SystemExit(1)
PY
}

assert_verdict() {
  local want="$1"
  python3 -I - "$T/days/2026-12-25/verdict.json" "$want" <<'PY' || fail "verdict mismatch (want '$want')"
import json, sys
v = json.load(open(sys.argv[1], "r", encoding="utf-8"))
if v["verdict"] != sys.argv[2]:
    print(f"got verdict={v['verdict']!r}, want {sys.argv[2]!r}", file=sys.stderr)
    raise SystemExit(1)
PY
}

# 1. Clean baseline (mid-day gaps are informational only when oldestTs <= dayStart).
setup "clean baseline passes six active rows and ignores mid-day gaps"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"gaps":[{"fromTs":"2026-12-25T02:00:00.000Z","toTs":"2026-12-25T06:00:00.000Z","seconds":14400}]}}')"
judge_case --prev "$T/days/2026-12-24"
[ "$(cat "$T/rc")" = 0 ] || fail "exit $(cat "$T/rc"): $(cat "$T/err")"
assert_row "same program" "clean" "compared with 2026-12-24"
assert_row "restarts" "clean" "compared with 2026-12-24"
assert_row "panics" "clean"
assert_row "lost work" "clean"
assert_row "refused access" "clean" "API 401=2 403=1"
assert_row "meetings and recordings" "clean"
assert_row "consent" "can not be told" "not read yet"
assert_row "made meeting" "can not be told" "not read yet"
assert_verdict "CAN NOT BE TOLD"
teardown

# 2. Point 1: RestartCount rise next to a deploy is still a crash (not clean).
setup "crash restart count rise next to a deploy is not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"restartCount":1,"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day.json" <<'PY'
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
python3 -I - "$T/days/2026-12-25/day.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "crash restart"
assert_verdict "NOT CLEAN"
teardown

# 3. Point 2: New container created today hides old container's log.
setup "recreated container marks panics and lost work can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"createdAt":"2026-12-25T03:01:00Z","startedAt":"2026-12-25T03:02:00Z","logs":{"oldestTs":"2026-12-25T03:02:05.000Z"}}')"
python3 -I - "$T/days/2026-12-25/day.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "clean" "no meeting running"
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

# 4. Point 3: Stopped container is always not clean.
setup "container not running turns restarts not clean"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"running":false,"status":"exited"}')"
judge_case
assert_row "restarts" "not clean" "container not running"
assert_verdict "NOT CLEAN"
teardown

# 5. Unexplained restart & deploy restart with/without running meeting.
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
python3 -I - "$T/days/2026-12-25/day.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
d["database"]["meetingWindows"] = [{"startEpoch":1798174800,"endEpoch":1798178400}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "clean"
assert_row "restarts" "clean" "no meeting running"
teardown

setup "deploy restart with a running meeting turns restarts not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"startedAt":"2026-12-25T03:02:00Z"}')"
python3 -I - "$T/days/2026-12-25/day.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["deploys"]["events"] = [{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":False}]
d["database"]["meetingWindows"] = [{"startEpoch":1798167000,"endEpoch":1798169000}]
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "cut a running meeting"
assert_verdict "NOT CLEAN"
teardown

# 6. Point 5: No day before / container absent on day before / other bytes.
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

# 7. Panics, exit codes (stopped only), lost work.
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

# 8. Point 7: Refusal classification (expected, fault, going away in/out of deploy, unknown).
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
python3 -I - "$T/days/2026-12-25/day.json" <<'PY'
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

setup "unknown refusal is can not be told and shows the reason"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"logs":{"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","reason":"brand new refusal code"}]}}')"
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "can not be told" "brand new refusal code"
assert_verdict "CAN NOT BE TOLD"
teardown

# 9. Point 6: Meetings and recordings (failed, missing file, open, open stale > 6h, zero).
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

# 10. Point 8: Log wholeness uses oldestTs only.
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

setup "missing container turns same program can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":false}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "can not be told" "container missing"
teardown

setup "one of two containers missing keeps the count"
write_day "$T/days/2026-12-24" 2026-12-24
printf '%s\n' '{"date":"2026-12-24","verdict":"CLEAN","streakDigestKey":"m-1=sha256:11;m-2=sha256:22","streakDays":5,"totalMeetings":12,"totalRecordings":10}' >"$T/days/2026-12-24/verdict.json"
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"m-1","present":true,"running":true,"imageDigest":"sha256:11"},{"name":"m-2","present":false}]}'
judge_case --prev "$T/days/2026-12-24"
grep -q 'streak=5 meetings=12 recordings=10' "$T/line" || fail "count was not kept: $(cat "$T/line")"
teardown

# 11. Pattern table self-check (8 columns, valid kind, matches sample).
setup "every pattern in the table has valid kind and matches its sample line"
python3 -I - "$PATTERNS" <<'PY' || fail "pattern table check failed"
import json, re, sys
count = 0
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for lineno, raw in enumerate(fh, 1):
        raw = raw.rstrip("\r\n")
        if not raw or raw.startswith("#"):
            continue
        parts = raw.split("\t")
        if len(parts) != 8:
            print(f"line {lineno}: expected 8 tab-separated columns, got {len(parts)}", file=sys.stderr)
            raise SystemExit(1)
        pid, cat, field, kind_match, pat, ref_kind, reason, sample = parts
        if cat == "refusal" and ref_kind not in ("expected", "fault"):
            print(f"line {lineno} ({pid}): invalid refusal kind {ref_kind!r}", file=sys.stderr)
            raise SystemExit(1)
        if cat != "refusal" and ref_kind != "-":
            print(f"line {lineno} ({pid}): non-refusal kind must be '-'", file=sys.stderr)
            raise SystemExit(1)
        hay = sample if field == "line" else str(json.loads(sample).get(field, ""))
        ok = (hay == pat) if kind_match == "exact" else bool(re.search(pat, hay))
        if not ok:
            print(f"line {lineno} ({pid}): pattern {pat!r} did not match sample {hay!r}", file=sys.stderr)
            raise SystemExit(1)
        count += 1
if count < 10:
    raise SystemExit(1)
PY
teardown

# 12. Point 10: Counter over ten made days (single step_count function).
setup "counter over ten made days handles clean, unknown, not clean, and other bytes"
python3 -I - "$T/seq" <<'PY'
import json, os, sys
os.makedirs(sys.argv[1], exist_ok=True)
days = [
    ("2026-12-10", "CLEAN",           "d1", 3, 2),
    ("2026-12-11", "CLEAN",           "d1", 4, 3),
    ("2026-12-12", "CAN NOT BE TOLD", "d1", 1, 1),
    ("2026-12-13", "CLEAN",           "d1", 2, 2),
    ("2026-12-14", "NOT CLEAN",       "d1", 5, 4),
    ("2026-12-15", "CLEAN",           "d1", 3, 3),
    ("2026-12-16", "CLEAN",           "d1", 2, 1),
    ("2026-12-17", "CLEAN",           "d2", 6, 5),
    ("2026-12-18", "CAN NOT BE TOLD", "d2", 9, 9),
    ("2026-12-19", "CLEAN",           "d2", 4, 4),
]
for d, v, dig, m, r in days:
    json.dump({"date": d, "verdict": v, "digestKey": dig, "meetingsHeld": m, "recordingsReady": r}, open(os.path.join(sys.argv[1], f"{d}.json"), "w"))
PY
bash "$JUDGE" --count "$T"/seq/*.json >"$T/count.json" 2>"$T/err" || fail "counter exited non-zero: $(cat "$T/err")"
python3 -I - "$T/count.json" <<'PY' || fail "counter history mismatch"
import json, sys
c = json.load(open(sys.argv[1]))
want = [
    (1, 3, 2, "d1"), (2, 7, 5, "d1"), (2, 7, 5, "d1"), (3, 9, 7, "d1"), (0, 0, 0, "d1"),
    (1, 3, 3, "d1"), (2, 5, 4, "d1"), (1, 6, 5, "d2"), (1, 6, 5, "d2"), (2, 10, 9, "d2"),
]
got = [(d["streakDays"], d["totalMeetings"], d["totalRecordings"], d["digestKey"]) for d in c["days"]]
if got != want or (c["streakDays"], c["totalMeetings"], c["totalRecordings"]) != (2, 10, 9):
    print(f"got={got}\nwant={want}", file=sys.stderr)
    raise SystemExit(1)
PY
teardown

# 13. Point 9: Wrapper picks newest earlier day and verdict across a missing day gap.
setup "wrapper keeps count and restart comparison across a missing day"
mkdir -p "$T/wrap/2026-12-22" "$T/wrap/fakebin" "$T/wrap/state" "$T/wrap/backups"
write_day "$T/wrap/2026-12-22" 2026-12-22
cat >"$T/wrap/2026-12-22/verdict.json" <<'JSON'
{"date":"2026-12-22","verdict":"CLEAN","digestKey":"achilles-staging-media-1=sha256:1111111111111111111111111111111111111111111111111111111111111111","streakDigestKey":"achilles-staging-media-1=sha256:1111111111111111111111111111111111111111111111111111111111111111","streakDays":5,"totalMeetings":12,"totalRecordings":10}
JSON
cat >"$T/wrap/fakebin/docker" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  inspect) printf '[{"Image":"sha256:9999","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z","FinishedAt":"0001-01-01T00:00:00Z"}}]\n' ;;
  image) printf '["ghcr.io/example/media@sha256:1111111111111111111111111111111111111111111111111111111111111111"]\n' ;;
  logs) printf '2026-12-20T00:00:05.000000000Z {"ts":"2026-12-20T00:00:05.000Z","level":"info","msg":"up"}\n' ;;
  exec) printf '{"collected":true,"meetingsHeld":2,"meetingWindows":[],"recordingsStarted":1,"recordingsReady":1,"recordingsFailed":0,"recordingsOpen":0,"recordingsOpenStale":0,"recordingsWithoutFile":0,"longestDurationSeconds":120,"byBackend":[]}\n' ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$T/wrap/fakebin/docker"
PATH="$T/wrap/fakebin:$PATH" \
  ACHILLES_CLEAN_DAY_DIR="$T/wrap" \
  ACHILLES_CLEAN_DAY_MEDIA_CONTAINERS="achilles-staging-media-1" \
  ACHILLES_CLEAN_DAY_API_CONTAINER="achilles-staging-server-1" \
  ACHILLES_CLEAN_DAY_PG_CONTAINER="achilles-staging-postgres-1" \
  ACHILLES_STAGING_HOME="$T/wrap" \
  bash "$WRAPPER" 2026-12-25 >"$T/wline" 2>"$T/werr" || fail "wrapper failed: $(cat "$T/werr")"
python3 -I - "$T/wrap/2026-12-25/verdict.json" <<'PY' || fail "wrapper gap verdict mismatch"
import json, sys
v = json.load(open(sys.argv[1]))
assert v["comparedWithDate"] == "2026-12-22", v
assert v["countFromDate"] == "2026-12-22", v
assert v["streakDays"] == 5, v
assert v["totalMeetings"] == 12, v
assert v["totalRecordings"] == 10, v
rs = [r for r in v["rows"] if r["name"] == "restarts"][0]
assert rs["status"] == "clean" and "2026-12-22" in rs["reason"], rs
PY
teardown

# 14. Collect with stand-in docker: read-only calls, oldestTs, redaction, no known field, repo guard.
setup "collect calls only read commands and drops planted token, name and address"
mkdir -p "$T/fakebin" "$T/out" "$T/state" "$T/backups"
printf '2026-12-25T03:00:00Z 0123456789abcdef0123456789abcdef01234567 ok\n' >"$T/state/last-deploy"
printf 'ACHILLES_IMAGE_TAG=sha-0123456789abcdef0123456789abcdef01234567\n' >"$T/state/release.env"
: >"$T/backups/pre-deploy-20261225T025900Z-0123456789abcdef0123456789abcdef01234567.dump"
: >"$T/docker.calls"

cat >"$T/fakebin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/docker.calls"
cmd="\${1:-}"
shift || true
case "\$cmd" in
  inspect)
    printf '[{"Image":"sha256:9999999999999999999999999999999999999999999999999999999999999999","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z","FinishedAt":"0001-01-01T00:00:00Z"}}]\n'
    ;;
  image)
    [ "\${1:-}" = "inspect" ] && printf '["ghcr.io/example/media@sha256:1111111111111111111111111111111111111111111111111111111111111111"]\n' || exit 99
    ;;
  logs)
    if [[ "\$*" == *"--since"* ]]; then
      cat <<'LOGS'
2026-12-25T00:00:10.000000000Z {"ts":"2026-12-25T00:00:10.000Z","level":"info","msg":"joined","name":"Alice Example","token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.sig_secret_value","addr":"203.0.113.42","room":"room-secret-title"}
2026-12-25T00:02:00.000000000Z {"ts":"2026-12-25T00:02:00.000Z","level":"info","msg":"join refused","status":401,"reason":"invalid token: expired","name":"Alice Example","token":"tok_planted_secret_9876543210","addr":"203.0.113.42"}
2026-12-25T00:10:00.000000000Z {"ts":"2026-12-25T00:10:00.000Z","level":"info","msg":"join refused","status":400,"reason":"weird bearer tok_reason_secret_123456 from alice@example.com at 203.0.113.42"}
2026-12-25T00:11:00.000000000Z {"ts":"2026-12-25T00:11:00.000Z","level":"info","msg":"request completed","status":403,"route":"/api/v1/meetings","request_id":"req-123"}
LOGS
    else
      printf '2026-12-20T00:00:05.000000000Z {"ts":"2026-12-20T00:00:05.000Z","level":"info","msg":"started"}\n'
    fi
    ;;
  exec)
    printf '{"collected":true,"meetingsHeld":3,"meetingWindows":[],"recordingsStarted":2,"recordingsReady":2,"recordingsFailed":0,"recordingsOpen":0,"recordingsOpenStale":0,"recordingsWithoutFile":0,"longestDurationSeconds":900,"byBackend":[]}\n'
    ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$T/fakebin/docker"

PATH="$T/fakebin:$PATH" bash "$COLLECT" \
  --out "$T/out" \
  --date 2026-12-25 \
  --api-container fake-api \
  --pg-container fake-pg \
  --deploy-state-dir "$T/state" \
  --backups-dir "$T/backups" \
  fake-media >"$T/out.log" 2>"$T/err.log" || fail "collect failed: $(cat "$T/err.log")"

day_json="$T/out/2026-12-25/day.json"
[ -f "$day_json" ] || fail "missing $day_json"
python3 -I - "$day_json" <<'PY' || fail "collected day.json shape mismatch"
import json, sys
d = json.load(open(sys.argv[1]))
mc = d["mediaContainers"][0]
assert mc["logs"]["oldestTs"] == "2026-12-20T00:00:05.000Z", mc["logs"]
assert len(mc["logs"]["gaps"]) == 1, mc["logs"]
for ev in mc["logs"]["events"]:
    assert "known" not in ev, f"known must only be computed in judge: {ev}"
PY

if grep -qvE '^(inspect |image inspect |logs --timestamps |exec -i -e PGOPTIONS=-c default_transaction_read_only=on )' "$T/docker.calls"; then
  fail "non-read-only docker call found: $(cat "$T/docker.calls")"
fi
if grep -qE 'PGPASSWORD|postgres://' "$T/docker.calls"; then
  fail "password or DSN passed to docker: $(cat "$T/docker.calls")"
fi
for secret in "Alice Example" "eyJhbGciOiJIUzI1NiJ9" "tok_planted_secret_9876543210" "tok_reason_secret_123456" "alice@example.com" "203.0.113.42" "room-secret-title"; do
  if grep -rqF -- "$secret" "$T/out"; then
    fail "planted value '$secret' leaked into $T/out"
  fi
done

if PATH="$T/fakebin:$PATH" bash "$COLLECT" --out "$here/.should-not-exist" --date 2026-12-25 fake-media >/dev/null 2>&1; then
  fail "collect allowed output inside the repository"
fi
[ ! -e "$here/.should-not-exist" ] || { rm -rf "$here/.should-not-exist"; fail "created dir inside repo"; }

bash "$JUDGE" --day "$T/out/2026-12-25" --patterns "$PATTERNS" >"$T/jline" 2>"$T/jerr" || fail "judge failed on collected folder: $(cat "$T/jerr")"
grep -q 'unknown refusal reason:' "$T/jline" || fail "expected unknown refusal reason in: $(cat "$T/jline")"
teardown

echo "clean_day_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
