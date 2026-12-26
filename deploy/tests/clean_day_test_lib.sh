# Shared helpers for deploy/tests/clean_day_*_test.sh. Sourced, never run.
# shellcheck shell=bash
# shellcheck disable=SC2034 # variables here are read by the test files that source this file

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$here/../staging/bin"
PATTERNS="$BIN/clean-day-patterns.tsv"
MEDIA=achilles-staging-media-1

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
  mkdir -p "$T/days"
}

teardown() {
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
  rm -rf "$T"
}

finish_suite() {
  echo "$1: $passed passed, $failures failed"
  [ "$failures" -eq 0 ]
}

# --- made folders, for the judge alone ------------------------------------------------------------

# One deploy that worked, for the second JSON of write_day.
DEPLOY='"deploys":[{"from":"2026-12-25T03:00:00.000Z","to":"2026-12-25T03:05:00.000Z","sha":"0123456","mediaWaitTimeout":false}]'

# write_day <date> [changes to the media container] [changes to the document]: the first collection of
# a day on which nothing is wrong, with these changes.
write_day() {
  mkdir -p "$T/days/$1"
  python3 -I - "$T/days/$1/day-1.json" "$1" "${2:-"{}"}" "${3:-"{}"}" <<'PY'
import json, sys
from datetime import date, timedelta

path, day, container, changes = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4])
after = (date.fromisoformat(day) + timedelta(days=1)).isoformat()

def merged(base, change):
    both = {**base, **change}
    return {k: merged(base[k], v) if isinstance(v, dict) and isinstance(base.get(k), dict) else v for k, v in both.items()}

base = {
    "name": "achilles-staging-media-1", "present": True, "imageDigest": "sha256:1111", "status": "running",
    "health": "healthy", "running": True, "restartCount": 0, "exitCode": 0, "oomKilled": False,
    "createdAt": "2026-12-20T00:00:00Z", "startedAt": "2026-12-20T00:00:00Z",
    "logs": {"readable": True, "oldestTs": "2026-12-20T00:00:05.000Z", "gaps": [], "events": [], "httpRefusals": {}},
}
changes["mediaContainers"] = [merged(base, c) for c in changes.get("mediaContainers", [container])]
doc = {
    "date": day, "collectedAt": f"{after}T00:15:00Z", "windowStart": f"{day}T00:00:00Z", "windowEnd": f"{after}T00:00:00Z",
    "mediaServer": "achilles", "mediaContainers": [], "deploys": [],
    "apiContainer": merged(base, {"name": "achilles-staging-server-1", "logs": {"httpRefusals": {"401": 2, "403": 1}}}),
    "database": {
        "collected": True, "meetingsHeld": 4, "openMeetingStartEpochs": [], "sessionJoinEpochs": [],
        "recordingsStarted": 3, "recordingsReady": 3, "recordingsFailed": 0, "recordingsOpen": 0,
        "recordingsOpenStale": 0, "recordingsWithoutFile": 0, "recordingsDeleted": 0, "longestDurationSeconds": 1800,
    },
}
json.dump(merged(doc, changes), open(path, "w", encoding="utf-8"), indent=2)
PY
}

# Judges 2026-12-25 anew.
judge_case() {
  rm -f "$T"/days/2026-12-25/verdict-*.json
  python3 -IB "$BIN/clean_day_judge.py" "$T/days" 2026-12-25 >"$T/line" 2>"$T/err" || fail "judge failed: $(cat "$T/err")"
}

# assert_row <row> <status> [part of the reason] [day folder]
assert_row() {
  python3 -I - "${4:-$T/days/2026-12-25}" "$1" "$2" "${3:-}" <<'PY' || fail "row '$1' is not '$2' with '${3:-}'"
import glob, json, os, sys
day, name, status, part = sys.argv[1:]
newest = max(glob.glob(os.path.join(day, "verdict-*.json")), key=lambda p: int(p.rsplit("-", 1)[1][:-5]))
row = next(r for r in json.load(open(newest, encoding="utf-8"))["rows"] if r["name"] == name)
if row["status"] != status or part not in row["reason"]:
    print(f"got {row}", file=sys.stderr)
    raise SystemExit(1)
PY
}

assert_verdict() {
  grep -q "^2026-12-25 $1 (" "$T/line" || fail "verdict is not $1: $(cat "$T/line")"
}

# --- a stand-in machine, for clean-day.sh from end to end ------------------------------------------

# Its docker, its journal and its clock read files under $M, which a test changes from day to day.
machine() {
  M="$T/machine"
  CLEAN_DAY="$BIN/clean-day.sh"
  mkdir -p "$M/fakebin" "$M/etc" "$M/state" "$M/backups" "$M/out"
  printf 'ACHILLES_MEDIA_SERVER=achilles\n' >"$M/etc/staging.env"
  : >"$M/calls"
  : >"$M/api.log"
  : >"$M/docker.journal"
  : >"$M/deploy.journal"
  printf '2026-12-01T00:00:05.000000000Z {"level":"info","msg":"the media server is running"}\n' >"$M/oldest.log"
  : >"$M/media.log"
  printf '0\n' >"$M/logs.rc"
  container_is 0 2026-12-01T00:00:00Z
  database_is
  cat >"$M/fakebin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$M/calls"
case "\$1 \$*" in
  "inspect "*'{{.Image}}'*) echo sha256:9999 ;;
  "inspect "*'--format {"image"'*) cat "$M/container.json" ;;
  # What an inspect without a choice of fields would say.
  "inspect "*) printf '[{"Image":"sha256:9999","Config":{"Env":["KEY=planted-environment"]}}]\n' ;;
  "image "*) printf '["ghcr.io/example/media@sha256:1111"]\n' ;;
  "logs "*--since*server-1) cat "$M/api.log" ;;
  "logs "*--since*) cat "$M/media.log"; exit "\$(cat "$M/logs.rc")" ;;
  "logs "*) cat "$M/oldest.log" ;;
  "exec "*) cat >"$M/query.sql"; cat "$M/db.json" ;;
  *) exit 99 ;;
esac
EOF
  cat >"$M/fakebin/journalctl" <<EOF
#!/usr/bin/env bash
case "\$*" in
  "-u docker.service "*) cat "$M/docker.journal" ;;
  "-u achilles-staging-deploy.service "*) cat "$M/deploy.journal" ;;
  *) exit 99 ;;
esac
EOF
  cat >"$M/fakebin/date" <<EOF
#!/usr/bin/env bash
case " \$* " in *" -d "*) exec "$(command -v date)" "\$@" ;; esac
exec "$(command -v date)" -d "\$(cat "$M/now")" "\$@"
EOF
  chmod +x "$M"/fakebin/*
}

# container_is <restart count> <start time>
container_is() {
  printf '{"image":"sha256:9999","createdAt":"2026-12-01T00:00:00Z","restartCount":%s,"status":"running","running":true,"exitCode":0,"oomKilled":false,"startedAt":"%s","health":"healthy"}\n' \
    "$1" "$2" >"$M/container.json"
}

# database_is [failed recordings]
database_is() {
  printf '{"collected":true,"meetingsHeld":2,"openMeetingStartEpochs":[],"sessionJoinEpochs":[],"recordingsStarted":1,"recordingsReady":1,"recordingsFailed":%s,"recordingsOpen":0,"recordingsOpenStale":0,"recordingsWithoutFile":0,"recordingsDeleted":0,"longestDurationSeconds":60}\n' \
    "${1:-0}" >"$M/db.json"
}

# run_day <date> [the time it runs at, by default when the timer does]
run_day() {
  date -u -d "${2:-$1T00:15:00Z +1 day}" +%Y-%m-%dT%H:%M:%SZ >"$M/now"
  PATH="$M/fakebin:$PATH" ACHILLES_CLEAN_DAY_DIR="$M/out" ACHILLES_STAGING_ETC="$M/etc" \
    ACHILLES_STAGING_HOME="$M" ACHILLES_STAGING_BACKUPS="$M/backups" \
    bash "$CLEAN_DAY" "$1" >"$T/line" 2>"$T/err"
}
