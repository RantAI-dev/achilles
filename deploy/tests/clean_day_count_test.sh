#!/usr/bin/env bash
# Tests for clean-day streak counting and wrapper gap lookup.
set -uo pipefail
# shellcheck source=clean_day_test_lib.sh
. "$(cd "$(dirname "$0")" && pwd)/clean_day_test_lib.sh"

setup "one of two containers missing keeps the count"
write_day "$T/days/2026-12-24" 2026-12-24
printf '%s\n' '{"date":"2026-12-24","verdict":"CLEAN","streakDigestKey":"m-1=sha256:11;m-2=sha256:22","streakDays":5,"totalMeetings":12,"totalRecordings":10}' >"$T/days/2026-12-24/verdict.json"
write_day "$T/days/2026-12-25" 2026-12-25 '{"mediaContainers":[{"name":"m-1","present":true,"running":true,"imageDigest":"sha256:11"},{"name":"m-2","present":false}]}'
judge_case --prev "$T/days/2026-12-24"
grep -q 'streak=5 meetings=12 recordings=10' "$T/line" || fail "count was not kept: $(cat "$T/line")"
teardown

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

setup "wrapper keeps count and restart comparison across a missing day"
mkdir -p "$T/wrap/2026-12-22" "$T/wrap/fakebin" "$T/wrap/state" "$T/wrap/backups" "$T/wrap/etc"
printf 'ACHILLES_MEDIA_SERVER=achilles\n' >"$T/wrap/etc/staging.env"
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
  exec) printf '{"collected":true,"meetingsHeld":2,"openMeetingStartEpochs":[],"sessionJoinEpochs":[],"recordingsStarted":1,"recordingsReady":1,"recordingsFailed":0,"recordingsOpen":0,"recordingsOpenStale":0,"recordingsWithoutFile":0,"longestDurationSeconds":120,"byBackend":[]}\n' ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$T/wrap/fakebin/docker"
PATH="$T/wrap/fakebin:$PATH" \
  ACHILLES_CLEAN_DAY_DIR="$T/wrap" \
  ACHILLES_CLEAN_DAY_API_CONTAINER="achilles-staging-server-1" \
  ACHILLES_CLEAN_DAY_PG_CONTAINER="achilles-staging-postgres-1" \
  ACHILLES_STAGING_ETC="$T/wrap/etc" \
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

setup "re-evaluating a day keeps numbered files and preserves worst NOT CLEAN verdict"
write_day "$T/days/2026-12-24" 2026-12-24
printf '%s\n' '{"date":"2026-12-24","verdict":"CLEAN","streakDigestKey":"achilles-staging-media-1=sha256:1111111111111111111111111111111111111111111111111111111111111111","streakDays":6,"totalMeetings":18,"totalRecordings":15}' >"$T/days/2026-12-24/verdict.json"
write_day "$T/days/2026-12-25" 2026-12-25 "$(media_json '{"running":false,"status":"exited","exitCode":70}')"
judge_case --prev "$T/days/2026-12-24"
assert_verdict "NOT CLEAN"
[ -f "$T/days/2026-12-25/verdict-1.json" ] || fail "missing verdict-1.json"
# Write a second collection with missing logs (CAN NOT BE TOLD).
cp "$T/days/2026-12-25/day-1.json" "$T/days/2026-12-25/day-2.json"
python3 -I - "$T/days/2026-12-25/day-2.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["mediaContainers"][0]["running"] = True
d["mediaContainers"][0]["exitCode"] = 0
d["mediaContainers"][0]["logs"]["readable"] = False
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
judge_case --prev "$T/days/2026-12-24"
[ -f "$T/days/2026-12-25/verdict-2.json" ] || fail "missing verdict-2.json"
assert_verdict "NOT CLEAN"
grep -q 'streak=0 meetings=0 recordings=0' "$T/line" || fail "worst verdict lost streak=0: $(cat "$T/line")"
teardown

finish_suite "clean_day_count_test"
