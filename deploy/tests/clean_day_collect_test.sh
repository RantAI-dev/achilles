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
  python3 -I - "$M/out/2026-12-25" "$1" <<'PY' || fail "the collection is not as expected"
import glob, json, sys
d = json.load(open(sorted(glob.glob(sys.argv[1] + "/day-*.json"))[-1]))
m = d["mediaContainers"][0]
exec(sys.argv[2])
PY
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

setup "every deploy of the day that is known to have worked counts, and no other"
machine
deployed() { printf '%s.250000 vm deploy.sh[7]: achilles-staging: deployed %s\n' "$(date -u -d "2026-12-25T$1Z" +%s)" "$2" >>"$M/deploy.journal"; }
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
