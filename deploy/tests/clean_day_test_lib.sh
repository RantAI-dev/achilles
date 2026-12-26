# Shared helpers for deploy/tests/clean_day_*_test.sh. Sourced, never run.
# shellcheck shell=bash
# shellcheck disable=SC2034 # variables here are read by the test files that source this file

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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
  python3 -I - "$dir/day-1.json" "$date" "$@" <<'PY'
import json, sys
from datetime import datetime, timedelta, timezone

out_path, date = sys.argv[1], sys.argv[2]
overrides = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
next_date = (datetime.strptime(date, "%Y-%m-%d").replace(tzinfo=timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")

doc = {
    "schemaVersion": 2,
    "date": date,
    "collectedAt": f"{next_date}T00:15:00Z",
    "windowStart": f"{date}T00:00:00Z",
    "windowEnd": f"{next_date}T00:00:00Z",
    "mediaServer": "achilles",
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
            "logs": {
                "readable": True,
                "oldestTs": "2026-12-20T00:00:05.000Z",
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
        "logs": {
            "readable": True,
            "oldestTs": "2026-12-20T00:00:05.000Z",
            "gaps": [],
            "events": [],
            "httpRefusals": {"401": 2, "403": 1},
        },
    },
    "database": {
        "collected": True,
        "meetingsHeld": 4,
        "openMeetingStartEpochs": [],
        "sessionJoinEpochs": [],
        "recordingsStarted": 3,
        "recordingsReady": 3,
        "recordingsFailed": 0,
        "recordingsOpen": 0,
        "recordingsOpenStale": 0,
        "recordingsWithoutFile": 0,
        "longestDurationSeconds": 1800,
        "byBackend": [],
    },
    "deploys": {"events": []},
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
    "logs": {
        "readable": True,
        "oldestTs": "2026-12-20T00:00:05.000Z",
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

finish_suite() {
  local label="$1"
  echo "$label: $passed passed, $failures failed"
  [ "$failures" -eq 0 ]
}
