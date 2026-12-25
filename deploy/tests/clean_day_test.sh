#!/usr/bin/env bash
# Tests for deploy/staging/bin/clean-day-collect.sh, clean-day-judge.sh and clean-day-patterns.tsv.
# Covers every judge row broken once, the pattern table against its own sample lines, the 10-day
# streak counter, and collect with a fake docker checking read-only calls and redaction.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
BIN="$here/../staging/bin"
COLLECT="$BIN/clean-day-collect.sh"
JUDGE="$BIN/clean-day-judge.sh"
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
  python3 -I - "$dir/day.json" "$date" "$@" <<'PY'
import json, sys

out_path, date = sys.argv[1], sys.argv[2]
overrides = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}

doc = {
    "schemaVersion": 1,
    "date": date,
    "windowStart": f"{date}T00:00:00Z",
    "windowEnd": "2026-12-26T00:00:00Z" if date == "2026-12-25" else "2026-12-25T00:00:00Z",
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
        "recordingsWithoutFile": 0,
        "longestDurationSeconds": 1800,
        "byBackend": [{"backend": "egress", "started": 3, "ready": 3, "failed": 0, "withoutFile": 0, "longestDurationSeconds": 1800}],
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

judge_case() {
  local extra=("$@")
  bash "$JUDGE" --day "$T/days/2026-12-25" "${extra[@]}" --patterns "$PATTERNS" >"$T/line" 2>"$T/err"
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

# 1. Clean baseline (part 1 keeps consent and made meeting as can not be told: not read yet).
setup "clean baseline has six clean rows and two not read yet"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25
judge_case --prev "$T/days/2026-12-24"
[ "$(cat "$T/rc")" = 0 ] || fail "exit $(cat "$T/rc"): $(cat "$T/err")"
assert_row "same program" "clean"
assert_row "restarts" "clean"
assert_row "panics" "clean"
assert_row "lost work" "clean"
assert_row "refused access" "clean" "API 401=2 403=1"
assert_row "meetings and recordings" "clean"
assert_row "consent" "can not be told" "not read yet"
assert_row "made meeting" "can not be told" "not read yet"
assert_verdict "CAN NOT BE TOLD"
grep -q '^2026-12-25 CAN NOT BE TOLD ' "$T/line" || fail "bad summary line: $(cat "$T/line")"
teardown

# 2. Unexplained restart.
setup "unexplained restart turns restarts not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":1,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-25T11:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "unexplained restart"
assert_verdict "NOT CLEAN"
teardown

# 3. Restart explained by deploy with same bytes and no meeting running.
setup "deploy restart with same bytes and no meeting running stays clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-25T03:02:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}],"deploys":{"events":[{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":false}]},"database":{"collected":true,"meetingsHeld":2,"meetingWindows":[{"startEpoch":1798174800,"endEpoch":1798178400}],"recordingsStarted":1,"recordingsReady":1,"recordingsFailed":0,"recordingsWithoutFile":0,"longestDurationSeconds":600,"byBackend":[]}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "clean"
assert_row "restarts" "clean" "no meeting running"
assert_verdict "CAN NOT BE TOLD"
teardown

# 4. Restart explained by deploy with same bytes while a meeting was running.
setup "deploy restart with a running meeting turns restarts not clean"
write_day "$T/days/2026-12-24" 2026-12-24
# 2026-12-25T03:02:00Z = 1798167720
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-25T03:02:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}],"deploys":{"events":[{"source":"last-deploy","ts":"2026-12-25T03:00:00Z","sha":"0123456789abcdef0123456789abcdef01234567","status":"ok","mediaWaitTimeout":false}]},"database":{"collected":true,"meetingsHeld":1,"meetingWindows":[{"startEpoch":1798167000,"endEpoch":1798169000}],"recordingsStarted":1,"recordingsReady":1,"recordingsFailed":0,"recordingsWithoutFile":0,"longestDurationSeconds":600,"byBackend":[]}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "restarts" "not clean" "cut a running meeting"
assert_verdict "NOT CLEAN"
teardown

# 5. Other bytes (deploy changed digest).
setup "other bytes restarts the count"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:2222222222222222222222222222222222222222222222222222222222222222","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-25T03:02:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}],"deploys":{"events":[{"source":"pre-deploy-dump","ts":"2026-12-25T03:00:00Z","sha":"fedcba9876543210fedcba9876543210fedcba98","status":"ok","mediaWaitTimeout":false}]}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "not clean" "count starts again"
assert_row "restarts" "not clean" "count starts again"
assert_verdict "NOT CLEAN"
teardown

# 6. Panic log line.
setup "panic log line turns panics not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[{"ts":"2026-12-25T09:00:00.000Z","category":"panic","patternId":"media_engine_panic","reason":"media engine panicked"}],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "not clean" "media engine panicked"
assert_verdict "NOT CLEAN"
teardown

# 7. Panic exit code 70.
setup "exit code 70 turns panics not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"exited","running":false,"restartCount":0,"exitCode":70,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"2026-12-25T09:00:00Z","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T09:00:00.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "not clean" "exit code 70"
assert_verdict "NOT CLEAN"
teardown

# 8. Lost end of a room.
setup "lost end of a room turns lost work not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"lost_work","patternId":"room_end_not_told","reason":"the end of a room was not told"}],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "lost work" "not clean" "the end of a room was not told"
assert_verdict "NOT CLEAN"
teardown

# 9. Cut-off exit code 3.
setup "exit code 3 turns lost work not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"exited","running":false,"restartCount":0,"exitCode":3,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"2026-12-25T12:00:00Z","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T12:00:00.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "lost work" "not clean" "exit code 3"
assert_verdict "NOT CLEAN"
teardown

# 10. Known refusal stays clean; unknown refusal is can not be told and shows reason.
setup "known refusal stays clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","known":true,"reason":"invalid token: expired"}],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "clean" "1 known refusal(s)"
teardown

setup "unknown refusal is can not be told and shows the reason"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[{"ts":"2026-12-25T12:00:00.000Z","category":"refusal","known":false,"reason":"brand new refusal code"}],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "refused access" "can not be told" "brand new refusal code"
assert_verdict "CAN NOT BE TOLD"
teardown

# 11. Failed recording and ready recording without file, and zero meetings.
setup "failed recording turns meetings and recordings not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"recordingsFailed":1}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "not clean" "1 recording(s) failed"
assert_verdict "NOT CLEAN"
teardown

setup "ready recording without file turns meetings and recordings not clean"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"recordingsWithoutFile":2}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "not clean" "2 ready recording(s) have no file"
assert_verdict "NOT CLEAN"
teardown

setup "zero meetings turns meetings and recordings can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"database":{"meetingsHeld":0,"recordingsStarted":0,"recordingsReady":0}}'
judge_case --prev "$T/days/2026-12-24"
assert_row "meetings and recordings" "can not be told" "no meeting on that day"
assert_verdict "CAN NOT BE TOLD"
teardown

# 12. Log hole mid-day and start-of-day rotation hole.
setup "mid-day log hole over 5 minutes turns panics and lost work can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T00:00:10.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[{"fromTs":"2026-12-25T10:00:00.000Z","toTs":"2026-12-25T10:06:00.000Z","seconds":360}],"events":[],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "can not be told" "360s gap"
assert_row "lost work" "can not be told" "360s gap"
teardown

setup "first line late on an older container flags rotation hole"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":true,"imageDigest":"sha256:1111111111111111111111111111111111111111111111111111111111111111","status":"running","running":true,"restartCount":0,"exitCode":0,"oomKilled":false,"createdAt":"2026-12-20T00:00:00Z","startedAt":"2026-12-20T00:00:00Z","finishedAt":"","logs":{"readable":true,"lineCount":10,"firstTs":"2026-12-25T02:00:00.000Z","lastTs":"2026-12-25T23:59:50.000Z","gaps":[],"events":[],"httpRefusals":{"401":0,"403":0}}}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "panics" "can not be told" "rotated"
assert_row "lost work" "can not be told" "rotated"
teardown

# 13. Container missing and day before missing.
setup "missing container turns same program can not be told"
write_day "$T/days/2026-12-24" 2026-12-24
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"achilles-staging-media-1","present":false}]}'
judge_case --prev "$T/days/2026-12-24"
assert_row "same program" "can not be told" "container missing"
teardown

setup "missing day before turns restarts can not be told"
write_day "$T/days/2026-12-25" 2026-12-25
judge_case
assert_row "restarts" "can not be told" "day before was not read"
teardown

# 14. Pattern table self-check: every row matches its sample line.
setup "every pattern in the table matches its own sample line"
python3 -I - "$PATTERNS" <<'PY' || fail "pattern table check failed"
import json, re, sys
count = 0
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    for lineno, raw in enumerate(fh, 1):
        raw = raw.rstrip("\r\n")
        if not raw or raw.startswith("#"):
            continue
        parts = raw.split("\t")
        if len(parts) != 7:
            print(f"line {lineno}: expected 7 tab-separated columns, got {len(parts)}", file=sys.stderr)
            raise SystemExit(1)
        pid, cat, field, kind, pat, reason, sample = parts
        if field == "line":
            hay = sample
        else:
            obj = json.loads(sample)
            hay = str(obj.get(field, ""))
        ok = (hay == pat) if kind == "exact" else bool(re.search(pat, hay))
        if not ok:
            print(f"line {lineno} ({pid}): pattern {pat!r} did not match sample field {field!r}: {hay!r}", file=sys.stderr)
            raise SystemExit(1)
        count += 1
if count < 10:
    print(f"too few patterns: {count}", file=sys.stderr)
    raise SystemExit(1)
PY
teardown

# 15. Counter over ten made days.
setup "counter over ten made days handles clean, unknown, not clean, and other bytes"
python3 -I - "$T/seq" <<'PY'
import json, os, sys
base = sys.argv[1]
os.makedirs(base, exist_ok=True)
days = [
    ("2026-12-10", "CLEAN",           "d1", 3, 2),
    ("2026-12-11", "CLEAN",           "d1", 4, 3),
    ("2026-12-12", "CAN NOT BE TOLD", "d1", 1, 1),  # holds streak=2, meetings=7, recordings=5
    ("2026-12-13", "CLEAN",           "d1", 2, 2),  # streak=3, meetings=9, recordings=7
    ("2026-12-14", "NOT CLEAN",       "d1", 5, 4),  # reset -> 0
    ("2026-12-15", "CLEAN",           "d1", 3, 3),  # streak=1, meetings=3, recordings=3
    ("2026-12-16", "CLEAN",           "d1", 2, 1),  # streak=2, meetings=5, recordings=4
    ("2026-12-17", "CLEAN",           "d2", 6, 5),  # other bytes -> reset then +1 -> streak=1, meetings=6, recordings=5
    ("2026-12-18", "CAN NOT BE TOLD", "d2", 9, 9),  # holds streak=1, meetings=6, recordings=5
    ("2026-12-19", "CLEAN",           "d2", 4, 4),  # streak=2, meetings=10, recordings=9
]
for d, v, dig, m, r in days:
    with open(os.path.join(base, f"{d}.json"), "w", encoding="utf-8") as fh:
        json.dump({"date": d, "verdict": v, "digestKey": dig, "meetingsHeld": m, "recordingsReady": r}, fh)
PY
bash "$JUDGE" --count "$T"/seq/*.json >"$T/count.json" 2>"$T/err" || fail "counter exited non-zero: $(cat "$T/err")"
python3 -I - "$T/count.json" <<'PY' || fail "counter history mismatch"
import json, sys
c = json.load(open(sys.argv[1], "r", encoding="utf-8"))
want = [
    (1, 3, 2, "d1"),
    (2, 7, 5, "d1"),
    (2, 7, 5, "d1"),
    (3, 9, 7, "d1"),
    (0, 0, 0, "d1"),
    (1, 3, 3, "d1"),
    (2, 5, 4, "d1"),
    (1, 6, 5, "d2"),
    (1, 6, 5, "d2"),
    (2, 10, 9, "d2"),
]
got = [(d["streakDays"], d["totalMeetings"], d["totalRecordings"], d["digestKey"]) for d in c["days"]]
if got != want:
    print(f"got={got}\nwant={want}", file=sys.stderr)
    raise SystemExit(1)
if (c["streakDays"], c["totalMeetings"], c["totalRecordings"]) != (2, 10, 9):
    print(f"final mismatch: {c}", file=sys.stderr)
    raise SystemExit(1)
PY
teardown

# 16. Collect with a stand-in docker in PATH: read-only calls only, and planted secrets do not leak.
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
    name="\${1:-}"
    cat <<JSON
[{"Image":"sha256:9999999999999999999999999999999999999999999999999999999999999999","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z","FinishedAt":"0001-01-01T00:00:00Z"}}]
JSON
    ;;
  image)
    if [ "\${1:-}" = "inspect" ]; then
      printf '["ghcr.io/example/media@sha256:1111111111111111111111111111111111111111111111111111111111111111"]\n'
    else
      exit 99
    fi
    ;;
  logs)
    cat <<'LOGS'
2026-12-25T00:00:10.000000000Z {"ts":"2026-12-25T00:00:10.000Z","level":"info","msg":"joined","name":"Alice Example","token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.sig_secret_value","addr":"203.0.113.42","room":"room-secret-title"}
2026-12-25T00:02:00.000000000Z {"ts":"2026-12-25T00:02:00.000Z","level":"info","msg":"join refused","status":401,"reason":"invalid token: expired","name":"Alice Example","token":"tok_planted_secret_9876543210","addr":"203.0.113.42"}
2026-12-25T00:04:00.000000000Z {"ts":"2026-12-25T00:04:00.000Z","level":"info","msg":"join refused","status":400,"reason":"weird bearer tok_reason_secret_123456 from alice@example.com at 203.0.113.42"}
2026-12-25T00:05:00.000000000Z {"ts":"2026-12-25T00:05:00.000Z","level":"info","msg":"request completed","status":403,"route":"/api/v1/meetings","request_id":"req-123"}
LOGS
    ;;
  exec)
    printf '{"collected":true,"meetingsHeld":3,"meetingWindows":[],"recordingsStarted":2,"recordingsReady":2,"recordingsFailed":0,"recordingsWithoutFile":0,"longestDurationSeconds":900,"byBackend":[]}\n'
    ;;
  *)
    exit 99
    ;;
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

# Verify only read-only docker subcommands were invoked.
if grep -qvE '^(inspect |image inspect |logs --timestamps |exec -i -e PGOPTIONS=-c default_transaction_read_only=on )' "$T/docker.calls"; then
  fail "non-read-only docker call found: $(cat "$T/docker.calls")"
fi
if grep -qE 'PGPASSWORD|postgres://' "$T/docker.calls"; then
  fail "password or DSN passed to docker: $(cat "$T/docker.calls")"
fi

# Verify planted token, name, email, address and room title never reached the collected folder.
for secret in "Alice Example" "eyJhbGciOiJIUzI1NiJ9" "tok_planted_secret_9876543210" "tok_reason_secret_123456" "alice@example.com" "203.0.113.42" "room-secret-title"; do
  if grep -rqF -- "$secret" "$T/out"; then
    fail "planted value '$secret' leaked into $T/out"
  fi
done

# Verify collect refused output inside repository.
if PATH="$T/fakebin:$PATH" bash "$COLLECT" --out "$here/.should-not-exist" --date 2026-12-25 fake-media >/dev/null 2>&1; then
  fail "collect allowed output inside the repository"
fi
[ ! -e "$here/.should-not-exist" ] || { rm -rf "$here/.should-not-exist"; fail "created dir inside repo"; }

# Verify judge reads the collected day.json cleanly.
bash "$JUDGE" --day "$T/out/2026-12-25" --patterns "$PATTERNS" >"$T/jline" 2>"$T/jerr" || fail "judge failed on collected folder: $(cat "$T/jerr")"
grep -q 'unknown refusal reason:' "$T/jline" || fail "expected unknown refusal reason in: $(cat "$T/jline")"
teardown

echo "clean_day_test: $passed passed, $failures failed"
[ "$failures" -eq 0 ]
