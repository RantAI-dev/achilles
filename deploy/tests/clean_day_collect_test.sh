#!/usr/bin/env bash
# Tests for what clean-day-collect.sh reads, for its table of patterns and for the guards of clean-day.sh.
set -uo pipefail
# shellcheck source=clean_day_test_lib.sh
. "$(cd "$(dirname "$0")" && pwd)/clean_day_test_lib.sh"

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
        pid, cat, field, kind_match, pat, ref_kind, _reason, sample = parts
        if cat == "refusal" and ref_kind not in ("expected", "fault"):
            print(f"line {lineno} ({pid}): invalid refusal kind {ref_kind!r}", file=sys.stderr)
            raise SystemExit(1)
        if cat not in ("refusal", "known_error") and ref_kind != "-":
            print(f"line {lineno} ({pid}): non-refusal kind must be '-'", file=sys.stderr)
            raise SystemExit(1)
        if cat == "known_error" and ref_kind != "-":
            print(f"line {lineno} ({pid}): known_error kind must be '-'", file=sys.stderr)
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

# collected <python assertions about d, the newest collection of 2026-12-25, and m, its media container>
collected() {
  py collected "$M/out/2026-12-25" "$1" || fail "the collection is not as expected"
}

setup "collect only reads and drops planted token, name, address and environment"
machine
cat >"$M/api.log" <<'LOG'
2026-12-25T00:11:00.000000000Z {"ts":"2026-12-25T00:11:00.000Z","level":"info","msg":"request completed","status":401,"route":"/api/v1/meetings","request_id":"req-1"}
2026-12-25T00:11:05.000000000Z {"ts":"2026-12-25T00:11:05.000Z","level":"info","msg":"request completed","status":403,"route":"/api/v1/meetings","request_id":"req-2"}
LOG
cat >"$M/media.log" <<'LOG'
2026-12-25T00:00:10.000000000Z {"ts":"2026-12-25T00:00:10.000Z","level":"info","msg":"joined","name":"Alice Example","token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.sig_secret_value","addr":"203.0.113.42","room":"room-secret-title"}
2026-12-25T00:02:00.000000000Z {"ts":"2026-12-25T00:02:00.000Z","level":"info","msg":"join refused","status":401,"reason":"invalid token: expired","name":"Alice Example","token":"tok_planted_secret_9876543210","addr":"203.0.113.42"}
2026-12-25T00:10:00.000000000Z {"ts":"2026-12-25T00:10:00.000Z","level":"info","msg":"join refused","status":400,"reason":"Weekly sync of Jordan Smith 2001:db8::7 tok_abc123"}
2026-12-25T00:10:30.000000000Z {"ts":"2026-12-25T00:10:30.000Z","level":"warn","msg":"the API server refused an event","event":"participant_left","lost":1}
2026-12-25T00:10:35.000000000Z {"ts":"2026-12-25T00:10:35.000Z","level":"warn","msg":"an event has to be sent again","room":"room-secret-title","event":"participant_left"}
2026-12-25T00:10:50.000000000Z {"ts":"2026-12-25T00:10:50.000Z","level":"error","msg":"cannot accept a signalling connection","error":"Too many open files"}
2026-12-25T00:10:55.000000000Z {"ts":"2026-12-25T00:10:55.000Z","level":"error","msg":"Private error for Jordan Smith 2001:db8::7"}
LOG
run_day 2026-12-25 || fail "clean-day.sh failed: $(cat "$T/err")"
collected '
assert (m["health"], m["running"], m["restartCount"], m["imageDigest"]) == ("healthy", True, 0, "sha256:1111"), m
assert m["logs"]["readable"] and m["logs"]["oldestTs"] == "2026-12-01T00:00:05.000Z", m["logs"]
assert len(m["logs"]["gaps"]) == 1, m["logs"]
events = m["logs"]["events"]
assert ("lost_work", "api_refused_event") in {(e["category"], e.get("patternId")) for e in events}, events
strange = [e for e in events if e["category"] == "refusal" and e.get("unknownSha256")]
assert len(strange) == 1 and "reason" not in strange[0], strange
errors = [e for e in events if e["category"] == "unknown_error"]
assert [e.get("msg") for e in errors] == ["cannot accept a signalling connection", None], errors
assert d["apiContainer"]["logs"]["httpRefusals"] == {"401": 1, "403": 1}, d["apiContainer"]
'
grep -q 'unknown refusal reason: sha256:' "$T/line" || fail "expected a hashed refusal reason in: $(cat "$T/line")"
if grep -qvE '^(inspect --format |image inspect --format |logs --timestamps |exec -i -e PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=30s -c lock_timeout=2s )' "$M/calls"; then
  fail "a docker call that does more than read, or reads without a limit: $(cat "$M/calls")"
fi
! grep -qE 'PGPASSWORD|postgres://|\.Config' "$M/calls" || fail "a password or an environment was asked for: $(cat "$M/calls")"
cmp -s "$M/query.sql" "$BIN/clean-day.sql" || fail "the database was asked something else than clean-day.sql"
for secret in "Alice Example" "eyJhbGciOiJIUzI1NiJ9" "tok_planted_secret_9876543210" "Jordan Smith" "2001:db8::7" "tok_abc123" "room-secret-title" "planted-environment"; do
  ! grep -rqF -- "$secret" "$M/out" "$T/line" || fail "planted value '$secret' reached the folder or the journal"
done
teardown

setup "output inside the repository is refused"
if bash "$BIN/clean-day-collect.sh" --out "$here/.should-not-exist" --date 2026-12-25 fake-media >/dev/null 2>&1; then
  fail "collect allowed output inside the repository"
fi
[ ! -e "$here/.should-not-exist" ] || fail "created a folder inside the repository"
teardown

setup "the panic line of our toolchain is found, with and without the number of the thread"
machine
# The first three as rustc 1.97.0 wrote them, the last as older ones do.
cat >"$M/media.log" <<'LOG'
2026-12-25T09:00:00.000000000Z thread 'tokio-rt-worker' (3730909) panicked at p.rs:2:81:
2026-12-25T09:00:01.000000000Z thread '<unnamed>' (3730910) panicked at p.rs:3:35:
2026-12-25T09:00:02.000000000Z thread 'main' (3730908) panicked at p.rs:4:5:
2026-12-25T09:00:03.000000000Z thread 'main' panicked at p.rs:4:5:
LOG
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert [e["category"] for e in m["logs"]["events"]] == ["panic"] * 4, m["logs"]["events"]'
teardown

setup "only the lines of the day count, and all of them, also after a line of the next day"
machine
cat >"$M/media.log" <<'LOG'
2026-12-24T23:59:59.000000000Z thread 'main' (6) panicked at src/before.rs:4:5:
2026-12-25T09:00:00.000000000Z {"level":"info","msg":"x"}
2026-12-25T12:00:00.000000000Z {"level":"info","msg":"x"}
2026-12-25T09:01:00.000000000Z {"level":"info","msg":"out of order"}
2026-12-25T12:01:00.000000000Z {"level":"info","msg":"x"}
2026-12-26T00:00:00.000000000Z thread 'main' (7) panicked at src/after.rs:4:5:
2026-12-26T00:00:05.000000000Z {"level":"info","msg":"x"}
2026-12-25T12:02:00.000000000Z thread 'main' (8) panicked at src/main.rs:4:5:
LOG
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected '
assert [(e["category"], e["ts"]) for e in m["logs"]["events"]] == [("panic", "2026-12-25T12:02:00.000Z")], m["logs"]["events"]
assert [g["seconds"] for g in m["logs"]["gaps"]] == [10800], m["logs"]["gaps"]
'
teardown

setup "an event sent again is unanswered until the same room has one taken"
machine
line() { printf '2026-12-25T%s.000000000Z {"level":"info","msg":"%s","room":"%s"}\n' "$1" "$2" "$3" >>"$M/media.log"; }
line 09:00:00 "an event has to be sent again" one
line 09:00:01 "an event has to be sent again" two
line 09:00:02 "the API server took an event" one
line 09:00:03 "an event has to be sent again" three
line 09:00:04 "an event has to be sent again" three
line 09:00:05 "the API server took an event" three
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert [(e["category"], e["ts"][11:19]) for e in m["logs"]["events"]] == [("unanswered", "09:00:01"), ("unanswered", "09:00:03")], m["logs"]["events"]'
teardown

setup "a log that docker could not read to its end is unreadable, and what it holds still counts"
machine
{
  echo "2026-12-25T09:00:00.000000000Z thread 'main' (7) panicked at src/main.rs:4:5:"
  echo "error from daemon in stream: Error grabbing logs: unexpected EOF"
} >"$M/media.log"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert not m["logs"]["readable"] and m["logs"]["events"][0]["category"] == "panic", m["logs"]'
: >"$M/media.log"
echo 1 >"$M/logs.rc"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert not m["logs"]["readable"], m["logs"]'
echo 0 >"$M/logs.rc"
printf 'time="2026-12-26T00:15:01Z" level=warning msg="Error decoding log file" error="invalid character"\n' >"$M/docker.journal"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert not m["logs"]["readable"], m["logs"]'
rm "$M/docker.journal"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert not m["logs"]["readable"], "nobody knows whether docker read all of it"'
teardown

# journal <time> <process> <text>, deployed <time on 2026-12-25> <commit>: lines of the journal of deploy.sh
journal() { printf '%s.250000 vm deploy.sh[%s]: achilles-staging: %s\n' "$(date -u -d "$1" +%s)" "$2" "$3" >>"$M/deploy.journal"; }
deployed() { journal "2026-12-25T$1Z" 7 "deployed $2"; }

setup "old lines that docker drops during the collection hide no event"
machine
echo "2026-12-25T00:10:00.000000000Z thread 'main' (7) panicked at src/main.rs:4:5:" >"$M/media.log"
echo ": >'$M/oldest.log'; echo '2026-12-25T11:00:00.000000000Z {}' >'$M/media.log'" >"$M/after-logs"
run_day 2026-12-25 || fail "$(cat "$T/err")"
assert_row "panics" "not clean" "rust thread panic" "$M/out/2026-12-25"
[ "$(grep -c "^logs .*$MEDIA" "$M/calls")" = 1 ] || fail "the log was not read once: $(cat "$M/calls")"
# From the next read on, the oldest line is from the day.
run_day 2026-12-25 || fail "$(cat "$T/err")"
assert_row "panics" "can not be told" "the oldest line is from 2026-12-25T11:00:00.000Z" "$M/out/2026-12-25"
teardown

setup "a container that is replaced or starts again during the collection leaves the log open"
machine
for run in '4567cdef 2026-12-01T00:00:00Z' '0123abcd 2026-12-26T00:15:01Z'; do
  container_is 0 2026-12-01T00:00:00Z
  echo "echo '$run' >'$M/run'" >"$M/after-logs"
  run_day 2026-12-25 || fail "$(cat "$T/err")"
  assert_row "panics" "can not be told" "$MEDIA: logs unreadable" "$M/out/2026-12-25"
done
teardown

setup "a container without a health check is read like any other"
machine
container_is 0 2026-12-01T00:00:00Z none
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert m["present"] and m["health"] == "none" and m["logs"]["readable"], m'
teardown

setup "a line that was cut leaves the log open"
machine
echo '2026-12-25T09:00:00.000000000Z {"level":"error","msg":"the shutdown was cut off"' >"$M/media.log"
run_day 2026-12-25 || fail "$(cat "$T/err")"
for row in "panics" "lost work" "unknown errors"; do
  assert_row "$row" "can not be told" "$MEDIA: logs unreadable" "$M/out/2026-12-25"
done
teardown

setup "a folder that can not be closed to others stops the collection"
machine
printf '#!/bin/sh\necho "chmod: not permitted" >&2; exit 1\n' >"$M/fakebin/chmod"
chmod +x "$M/fakebin/chmod"
if run_day 2026-12-25; then fail "the collection went on"; fi
grep -qF "not permitted" "$T/err" || fail "nothing says why: $(cat "$T/err")"
teardown

# Each of the two waits, just before its file gets a name, until the other one is there as well.
setup "two collections that publish at the same moment both keep their file"
machine
mkdir "$M/met"
cat >"$M/meet.py" <<'PY'
import os, runpy, sys, time
met, _, program = sys.argv[1:4]
sys.argv, link = sys.argv[3:], os.link
def link_together(*names):
    os.link = link
    open(os.path.join(met, str(os.getpid())), "w").close()
    until = time.monotonic() + 20
    while len(os.listdir(met)) < 2 and time.monotonic() < until:
        time.sleep(0.01)
    link(*names)
os.link = link_together
runpy.run_path(program, run_name="__main__")
PY
cat >"$M/fakebin/python3" <<EOF
#!/bin/bash
case " \$* " in *" assemble "*) exec "$(command -v python3)" -ISB -c "\$(cat "$M/meet.py")" "$M/met" "\$@" ;; esac
exec "$(command -v python3)" "\$@"
EOF
chmod +x "$M/fakebin/python3"
echo 2026-12-26T00:15:00Z >"$M/now"
runs=()
for server in achilles livekit; do
  PATH="$M/fakebin:$PATH" ACHILLES_STAGING_ETC="$M/etc" ACHILLES_STAGING_HOME="$M" bash "$BIN/clean-day-collect.sh" \
    --out "$M/out" --date 2026-12-25 --media-server "$server" --pg-container db --deploy-state-dir "$M/state" --backups-dir "$M/backups" "$MEDIA" >"$T/$server" 2>&1 &
  runs+=("$!")
done
for run in "${runs[@]}"; do wait "$run" || fail "a collection failed: $(cat "$T/achilles" "$T/livekit")"; done
[ "$(find "$M/met" -type f | wc -l)" = 2 ] || fail "the two did not meet"
[ "$(ls -A "$M/out/2026-12-25")" = $'day-1.json\nday-2.json' ] || fail "not two files: $(ls -A "$M/out/2026-12-25")"
[ "$(python3 -I -c 'import json, sys; print(*sorted(json.load(open(p))["mediaServer"] for p in sys.argv[1:]))' "$M"/out/2026-12-25/day-*.json)" = "achilles livekit" ] \
  || fail "a collection is lost"
teardown

setup "every deploy of the day that is known to have worked counts, and no other"
machine
for dump in 030000Z-aaaaaaa 033000Z-aaaaaaa 040000Z-bbbbbbb 050000Z-ccccccc 053000Z-ccccccc 060000Z-ddddddd 060200Z-bbbbbbb; do
  : >"$M/backups/pre-deploy-20261225T$dump.dump"
done
# The first try of aaaaaaa failed, bbbbbbb and the second try of ccccccc have no known end, and eeeeeee
# left no dump that says when it began.
deployed 03:35:00 aaaaaaa
deployed 05:05:00 ccccccc
deployed 07:05:00 eeeeeee
printf '2026-12-25T06:05:00Z ddddddd ok media-wait-timeout\n' >"$M/state/last-deploy"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected '
got = [(e["sha"], e["from"][11:19], e["to"][11:19], e["mediaWaitTimeout"]) for e in d["deploys"]]
assert got == [("aaaaaaa", "03:30:00", "03:35:00", False), ("ccccccc", "05:00:00", "05:05:00", False), ("ddddddd", "06:00:00", "06:05:00", True)], got
'
printf '2026-12-25T06:05:00Z ddddddd fail-probe\n' >"$M/state/last-deploy"
: >"$M/deploy.journal"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected 'assert d["deploys"] == [], d["deploys"]'
teardown

setup "a deploy that did not wait for the meetings to end is known from the journal"
machine
for text in "stg_log \"warning: deploying \$target_sha over " "stg_log \"deployed \$target_sha\""; do
  grep -qF "$text" "$BIN/deploy.sh" || fail "deploy.sh no longer writes: $text"
done
for dump in 030000Z-aaaaaaa 040000Z-aaaaaaa 050000Z-bbbbbbb; do : >"$M/backups/pre-deploy-20261225T$dump.dump"; done
# The first try of aaaaaaa failed. The second one began when no meeting was running.
journal 2026-12-25T02:59:58Z 11 "warning: deploying aaaaaaa over 2 live media sessions after 30 min"
journal 2026-12-25T04:05:00Z 12 "deployed aaaaaaa"
journal 2026-12-25T04:59:58Z 13 "warning: deploying bbbbbbb over unknown live media sessions after 30 min"
journal 2026-12-25T05:05:00Z 13 "deployed bbbbbbb"
printf '2026-12-25T09:00:00Z ccccccc deferred-media\n' >"$M/state/last-deploy"
run_day 2026-12-25 || fail "$(cat "$T/err")"
collected '
got = [(e["sha"], e["from"][11:19], e["mediaWaitTimeout"]) for e in d["deploys"]]
assert got == [("aaaaaaa", "04:00:00", False), ("bbbbbbb", "05:00:00", True)], got
'
teardown

setup "a deploy on a missed day explains the restart that the next day sees"
machine
run_day 2026-12-23 || fail "$(cat "$T/err")"
: >"$M/backups/pre-deploy-20261224T050000Z-aaaaaaa.dump"
journal 2026-12-24T05:05:00Z 7 "deployed aaaaaaa"
printf '2026-12-25T09:00:00Z bbbbbbb deferred-media\n' >"$M/state/last-deploy"
container_is 0 2026-12-24T05:03:00Z
run_day 2026-12-25 || fail "$(cat "$T/err")"
assert_row "restarts" "clean" "deploy restart with same bytes, nobody joined in the 24h before it (compared with 2026-12-23)" "$M/out/2026-12-25"
[[ "$(grep -F compared_start "$M/calls" | tail -n 1)" == *"-v compared_start=2026-12-23T00:00:00Z "* ]] || fail "the joins before that deploy were not asked for"
teardown

setup "the query asks for the joins and the calls since the day that is compared with"
python3 -I - "$BIN/clean-day.sql" <<'PY' || fail "a restart since that day is judged without the people who were there"
import re, sys
query = " ".join(re.sub(r"--.*", "", open(sys.argv[1]).read()).split())
joins = query[query.index("'sessionJoinEpochs'"):query.index("'recordingsDeleted'")]
since = ">= (:'compared_start'::timestamptz - interval '24 hours')"
assert f"FROM meeting_participant_sessions WHERE joined_at {since}" in joins, "the joins of meetings"
assert f"FROM meetings WHERE kind = 'call' AND started_at {since}" in joins, "the starts of calls"
PY
teardown

setup "the times the query gives keep the fraction of a second"
python3 -I - "$BIN/clean-day.sql" <<'PY' || fail "a time is rounded"
import re, sys
query = " ".join(re.sub(r"--.*", "", open(sys.argv[1]).read()).split())
for time in (
    "json_agg(EXTRACT(EPOCH FROM started_at) ORDER BY started_at)",
    "SELECT EXTRACT(EPOCH FROM joined_at) AS e FROM meeting_participant_sessions",
    "UNION SELECT EXTRACT(EPOCH FROM started_at) FROM meetings",
):
    assert time in query, time
PY
teardown

# The query compares with fixed words. If the product renames one, the query finds nothing, and a count
# of 0 reads like a day without a fault. Then change clean-day.sql as well.
setup "the words the query asks for are those the product writes"
python3 -I - "$BIN/clean-day.sql" "$here/../../crates/achilles-meetings/src" <<'PY' || fail "a word of the query is not written any more"
import pathlib, re, sys
query = pathlib.Path(sys.argv[1]).read_text()
sources = [re.sub(r"[\s\\]+", " ", p.read_text()) for p in sorted(pathlib.Path(sys.argv[2]).rglob("*.rs"))]
for word, written in {
    "meeting.recording_deleted": r'AuditEvent \{[^}]*? action: "WORD"',
    "failed": r"UPDATE meeting_recordings SET status = 'WORD'",
    "ready": r"UPDATE meeting_recordings SET status = 'WORD'",
    "live": r"UPDATE meetings SET status = 'WORD'",
    "call": r"INSERT INTO meetings \([^)]*\bkind, [^)]*\) VALUES \([^)]*'WORD'",
}.items():
    pattern = written.replace("WORD", re.escape(word))
    assert f"'{word}'" in query, f"the query does not ask for {word}"
    assert any(re.search(pattern, text) for text in sources), f"nothing writes {word}"
PY
teardown

setup "installed layout from install.sh loop runs clean-day.sh"
machine
# Extract install.sh's own bin copy loop (never a second list) and run it into $T/inst/bin.
mkdir -p "$T/inst/bin"
loop_code="$(awk '/^for script in "\$SRC_DIR"\/bin\/\*\.sh; do/{flag=1} /^# 7\. Install systemd units/{flag=0} flag' "$BIN/install.sh")"
[ -n "$loop_code" ] || fail "could not extract install.sh copy loop"
run_action() { shift; local args=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done; "${args[@]}"; }
SRC_DIR="$here/../staging" STG_HOME="$T/inst" eval "$loop_code"
CLEAN_DAY="$T/inst/bin/clean-day.sh" run_day 2026-12-25 || fail "installed clean-day.sh failed: $(cat "$T/err")"
[ -f "$M/out/2026-12-25/day-1.json" ] && [ -f "$M/out/2026-12-25/verdict-1.json" ] \
  || fail "installed run did not write numbered day/verdict files"
teardown

setup "refuses today or future date in collect and wrapper"
machine
for day in 2026-12-26 2026-12-27; do
  if run_day "$day" 2026-12-26T00:15:00Z; then fail "wrapper accepted $day"; fi
  if PATH="$M/fakebin:$PATH" bash "$BIN/clean-day-collect.sh" --out "$M/out" --date "$day" fake-media >/dev/null 2>&1; then
    fail "collect accepted $day"
  fi
done
teardown

setup "wrapper refuses concurrent run while lock is held"
machine
exec 8>"$M/out/.clean-day.lock"
flock -n 8 || fail "could not lock test file"
if run_day 2026-12-25; then fail "wrapper ran while lock was held"; fi
grep -q 'already holding' "$T/err" || fail "expected lock message, got: $(cat "$T/err")"
exec 8>&-
teardown

finish_suite "clean_day_collect_test"
