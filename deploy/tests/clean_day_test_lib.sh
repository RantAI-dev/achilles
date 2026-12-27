# Shared helpers for deploy/tests/clean_day_*_test.sh. Sourced, never run.
# shellcheck shell=bash
# shellcheck disable=SC2034 # variables here are read by the test files that source this file

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$here/../staging/bin"
PATTERNS="$BIN/clean-day-patterns.tsv"
MEDIA=achilles-staging-media-1

coproc PY { exec python3 -IB "$here/clean_day_test_lib.py" "$BIN"; }

# py <call> <argument>...: a call to the one Python process of this file.
py() {
  local rc=1
  printf '%s\0' "$#" "$@" >&"${PY[1]}"
  read -r rc <&"${PY[0]}"
  return "$rc"
}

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
  py write_day "$T/days/$1/day-1.json" "$1" "${2:-"{}"}" "${3:-"{}"}" || fail "could not write $1"
}

# Judges 2026-12-25 anew.
judge_case() {
  rm -f "$T"/days/2026-12-25/verdict-*.json
  py judge "$T/days" 2026-12-25 "$T/line" "$T/err" || fail "judge failed: $(cat "$T/err")"
}

# assert_row <row> <status> [part of the reason] [day folder]
assert_row() {
  py row "${4:-$T/days/2026-12-25}" "$1" "$2" "${3:-}" || fail "row '$1' is not '$2' with '${3:-}'"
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
#!/bin/bash
printf '%s\n' "\$*" >>"$M/calls"
case "\$1 \$*" in
  # Like docker, which refuses a field it does not know. Id is only in the plain JSON that it reads then,
  # and there a container without a health check has no Health.
  "inspect "*)
    for field in \$(grep -oE '[.][A-Z][A-Za-z.]*' <<<"\$*"); do
      case "\$field" in
        .ID | .Id | .Image | .Created | .RestartCount) ;;
        .State.Status | .State.Running | .State.ExitCode | .State.OOMKilled | .State.StartedAt | .State.Health | .State.Health.Status) ;;
        *) exit 1 ;;
      esac
    done ;;&
  "inspect "*'{{.Id}}'*.State.Health*) ! grep -q '"health":"none"' "$M/container" || exit 1 ;;&
  "inspect "*'{{.Image}} {"createdAt"'*) exec paste -d " " "$M/run" "$M/container" ;;
  "inspect "*'--format {{.I'[Dd]'}} {{.State.StartedAt}} '*) exec cat "$M/run" ;;
  # What an inspect without a choice of fields would say.
  "inspect "*) printf '[{"Image":"sha256:9999","Config":{"Env":["KEY=planted-environment"]}}]\n' ;;
  "image "*' {{json .RepoDigests}} '*) printf '["ghcr.io/example/media@sha256:1111"]\n' ;;
  "logs "*server-1) cat "$M/oldest.log" "$M/api.log" ;;
  "logs "*)
    # Like docker: with a limit it stops at the first line after it.
    all="\$*"
    case "\$all" in *--until*) until="\${all#*--until }" ;; *) until=9 ;; esac
    cat "$M/oldest.log" "$M/media.log" | awk -v until="\${until%% *}" '/^20/ && \$1 >= until { exit } 1'
    # What happens to the container right after a read of its log.
    [ ! -e "$M/after-logs" ] || . "$M/after-logs"
    exit "\$(cat "$M/logs.rc")" ;;
  "exec "*) cat >"$M/query.sql"; cat "$M/db.json" ;;
  *) exit 99 ;;
esac
EOF
  cat >"$M/fakebin/journalctl" <<EOF
#!/bin/bash
case "\$*" in
  "-u docker.service "*) cat "$M/docker.journal" ;;
  "-u achilles-staging-deploy.service --since @"*) awk -v since="\${4#@}" '\$1 >= since' "$M/deploy.journal" ;;
  *) exit 99 ;;
esac
EOF
  cat >"$M/fakebin/date" <<EOF
#!/bin/bash
case " \$* " in *" -d "*) exec "$(command -v date)" "\$@" ;; esac
exec "$(command -v date)" -d "\$(cat "$M/now")" "\$@"
EOF
  chmod +x "$M"/fakebin/*
}

# container_is <restart count> <start time> [health]
container_is() {
  printf '0123abcd %s\n' "$2" >"$M/run"
  printf 'sha256:9999 {"createdAt":"2026-12-01T00:00:00Z","restartCount":%s,"status":"running","running":true,"exitCode":0,"oomKilled":false,"startedAt":"%s","health":"%s"}\n' \
    "$1" "$2" "${3:-healthy}" >"$M/container"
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
