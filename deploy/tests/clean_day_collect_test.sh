#!/usr/bin/env bash
# Tests for deploy/staging/bin/clean-day-collect.sh and clean-day-patterns.tsv.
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

setup "collect calls only read commands and drops planted token, name and address"
mkdir -p "$T/fakebin" "$T/out" "$T/state" "$T/backups"
printf '2026-12-25T03:00:00Z 0123456789abcdef0123456789abcdef01234567 ok\n' >"$T/state/last-deploy"
: >"$T/backups/pre-deploy-20261225T025900Z-0123456789abcdef0123456789abcdef01234567.dump"
: >"$T/docker.calls"

cat >"$T/fakebin/docker" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$T/docker.calls"
cmd="\${1:-}"
shift || true
case "\$cmd" in
  inspect)
    if [[ "\$*" == *"fake-api"* ]]; then
      printf '[{"Image":"sha256:aaaa","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z","Health":{"Status":"healthy"}}}]\n'
    else
      printf '[{"Image":"sha256:9999","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z","Health":{"Status":"healthy"}}}]\n'
    fi
    ;;
  image)
    [ "\${1:-}" = "inspect" ] && printf '["ghcr.io/example/media@sha256:1111111111111111111111111111111111111111111111111111111111111111"]\n' || exit 99
    ;;
  logs)
    if [[ "\$*" == *"--since"* ]]; then
      if [[ "\$*" == *"fake-api"* ]]; then
        cat <<'APILOGS'
2026-12-25T00:11:00.000000000Z {"ts":"2026-12-25T00:11:00.000Z","level":"info","msg":"request completed","status":401,"route":"/api/v1/meetings","request_id":"req-1"}
2026-12-25T00:11:05.000000000Z {"ts":"2026-12-25T00:11:05.000Z","level":"info","msg":"request completed","status":403,"route":"/api/v1/meetings","request_id":"req-2"}
APILOGS
      else
        cat <<'LOGS'
2026-12-25T00:00:10.000000000Z {"ts":"2026-12-25T00:00:10.000Z","level":"info","msg":"joined","name":"Alice Example","token":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhIn0.sig_secret_value","addr":"203.0.113.42","room":"room-secret-title"}
2026-12-25T00:02:00.000000000Z {"ts":"2026-12-25T00:02:00.000Z","level":"info","msg":"join refused","status":401,"reason":"invalid token: expired","name":"Alice Example","token":"tok_planted_secret_9876543210","addr":"203.0.113.42"}
2026-12-25T00:10:00.000000000Z {"ts":"2026-12-25T00:10:00.000Z","level":"info","msg":"join refused","status":400,"reason":"Weekly sync of Jordan Smith 2001:db8::7 tok_abc123"}
2026-12-25T00:10:30.000000000Z {"ts":"2026-12-25T00:10:30.000Z","level":"warn","msg":"the API server refused an event","event":"participant_left","lost":1}
2026-12-25T00:10:40.000000000Z thread 'tokio-runtime-worker' panicked at src/foo.rs:12:5: boom
2026-12-25T00:10:50.000000000Z {"ts":"2026-12-25T00:10:50.000Z","level":"error","msg":"cannot accept a signalling connection","error":"Too many open files"}
2026-12-25T00:10:55.000000000Z {"ts":"2026-12-25T00:10:55.000Z","level":"error","msg":"Private error for Jordan Smith 2001:db8::7"}
LOGS
      fi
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
  --media-server achilles \
  --api-container fake-api \
  --pg-container fake-pg \
  --deploy-state-dir "$T/state" \
  --backups-dir "$T/backups" \
  fake-media >"$T/out.log" 2>"$T/err.log" || fail "collect failed: $(cat "$T/err.log")"

day_json="$T/out/2026-12-25/day-1.json"
[ -f "$day_json" ] || fail "missing $day_json"
python3 -I - "$day_json" <<'PY' || fail "collected day.json shape mismatch"
import json, sys
d = json.load(open(sys.argv[1]))
mc = d["mediaContainers"][0]
assert mc["health"] == "healthy", mc
assert mc["logs"]["oldestTs"] == "2026-12-20T00:00:05.000Z", mc["logs"]
assert len(mc["logs"]["gaps"]) == 1, mc["logs"]
for ev in mc["logs"]["events"]:
    assert "known" not in ev, f"known must only be computed in judge: {ev}"
cats = {(ev["category"], ev.get("patternId")) for ev in mc["logs"]["events"]}
assert ("panic", "rust_thread_panic") in cats, cats
assert ("lost_work", "api_refused_event") in cats, cats
unk_ref = [ev for ev in mc["logs"]["events"] if ev["category"] == "refusal" and ev.get("unknownSha256")]
assert len(unk_ref) == 1 and "reason" not in unk_ref[0], unk_ref
unk_err = [ev for ev in mc["logs"]["events"] if ev["category"] == "unknown_error"]
assert any(ev.get("msg") == "cannot accept a signalling connection" for ev in unk_err), unk_err
assert any(ev.get("unknownSha256") and "msg" not in ev for ev in unk_err), unk_err
assert d["apiContainer"]["logs"]["httpRefusals"] == {"401": 1, "403": 1}, d["apiContainer"]
PY

if grep -qvE '^(inspect |image inspect |logs --timestamps |exec -i -e PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=30s -c lock_timeout=2s )' "$T/docker.calls"; then
  fail "non-read-only or missing-timeout docker call found: $(cat "$T/docker.calls")"
fi
if grep -qE 'PGPASSWORD|postgres://' "$T/docker.calls"; then
  fail "password or DSN passed to docker: $(cat "$T/docker.calls")"
fi
for secret in "Alice Example" "eyJhbGciOiJIUzI1NiJ9" "tok_planted_secret_9876543210" "Jordan Smith" "2001:db8::7" "tok_abc123" "room-secret-title"; do
  if grep -rqF -- "$secret" "$T/out"; then
    fail "planted value '$secret' leaked into $T/out"
  fi
done

if PATH="$T/fakebin:$PATH" bash "$COLLECT" --out "$here/.should-not-exist" --date 2026-12-25 fake-media >/dev/null 2>&1; then
  fail "collect allowed output inside the repository"
fi
[ ! -e "$here/.should-not-exist" ] || { rm -rf "$here/.should-not-exist"; fail "created dir inside repo"; }

bash "$JUDGE" --day "$T/out/2026-12-25" --patterns "$PATTERNS" >"$T/jline" 2>"$T/jerr" || fail "judge failed on collected folder: $(cat "$T/jerr")"
grep -q 'unknown refusal reason: sha256:' "$T/jline" || fail "expected hashed unknown refusal reason in: $(cat "$T/jline")"
teardown

setup "failed deploy skips its pre-deploy dump and timeout propagates when ok"
mkdir -p "$T/fakebin" "$T/out" "$T/state" "$T/backups"
printf '2026-12-25T03:05:00Z aaaaaaa fail-probe\n' >"$T/state/last-deploy"
: >"$T/backups/pre-deploy-20261225T030000Z-aaaaaaa.dump"
: >"$T/backups/pre-deploy-20261225T040000Z-bbbbbbb.dump"
cat >"$T/fakebin/docker" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  inspect) printf '[{"Image":"sha256:9999","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z"}}]\n' ;;
  image) printf '["ghcr.io/example/media@sha256:1111"]\n' ;;
  logs) exit 1 ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$T/fakebin/docker"
PATH="$T/fakebin:$PATH" bash "$COLLECT" --out "$T/out" --date 2026-12-25 --media-server achilles --deploy-state-dir "$T/state" --backups-dir "$T/backups" fake-media >/dev/null 2>&1 || fail "collect failed"
python3 -I - "$T/out/2026-12-25/day-1.json" <<'PY' || fail "dump filter or unreadable log mismatch"
import json, sys
d = json.load(open(sys.argv[1]))
assert d["mediaContainers"][0]["logs"]["readable"] is False, d["mediaContainers"][0]
shas = [(e["source"], e["sha"], e["status"]) for e in d["deploys"]["events"]]
assert ("pre-deploy-dump", "aaaaaaa", "ok") not in shas, shas
assert ("pre-deploy-dump", "bbbbbbb", "ok") in shas, shas
PY
teardown

setup "installed layout from install.sh loop runs clean-day.sh"
mkdir -p "$T/inst/bin" "$T/out" "$T/etc" "$T/state" "$T/backups" "$T/fakebin"
printf 'ACHILLES_MEDIA_SERVER=achilles\n' >"$T/etc/staging.env"
cat >"$T/fakebin/docker" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  inspect) printf '[{"Image":"sha256:9999","Created":"2026-12-20T00:00:00Z","RestartCount":0,"State":{"Status":"running","Running":true,"ExitCode":0,"OOMKilled":false,"StartedAt":"2026-12-20T00:00:00Z"}}]\n' ;;
  image) printf '["ghcr.io/example/media@sha256:1111"]\n' ;;
  logs) printf '2026-12-20T00:00:05.000000000Z {"ts":"2026-12-20T00:00:05.000Z","level":"info","msg":"up"}\n' ;;
  exec) printf '{"collected":true,"meetingsHeld":1,"openMeetingStartEpochs":[],"sessionJoinEpochs":[],"recordingsStarted":1,"recordingsReady":1,"recordingsFailed":0,"recordingsOpen":0,"recordingsOpenStale":0,"recordingsWithoutFile":0,"longestDurationSeconds":60,"byBackend":[]}\n' ;;
  *) exit 99 ;;
esac
EOF
chmod +x "$T/fakebin/docker"
# Extract install.sh's own bin copy loop (never a second list) and run it into $T/inst/bin.
loop_code="$(awk '/^for script in "\$SRC_DIR"\/bin\/\*\.sh; do/{flag=1} /^# 7\. Install systemd units/{flag=0} flag' "$BIN/install.sh")"
[ -n "$loop_code" ] || fail "could not extract install.sh copy loop"
run_action() { shift; local args=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done; "${args[@]}"; }
SRC_DIR="$here/../staging" STG_HOME="$T/inst" eval "$loop_code"
[ -f "$T/inst/bin/clean-day-patterns.tsv" ] || fail "patterns tsv was not installed by install.sh loop"
[ -f "$T/inst/bin/clean_day_collect.py" ] || fail "collector py was not installed by install.sh loop"
[ -f "$T/inst/bin/clean_day_judge.py" ] || fail "judge py was not installed by install.sh loop"
PATH="$T/fakebin:$PATH" \
  ACHILLES_CLEAN_DAY_DIR="$T/out" \
  ACHILLES_STAGING_ETC="$T/etc" \
  ACHILLES_STAGING_HOME="$T/inst" \
  ACHILLES_STAGING_BACKUPS="$T/backups" \
  bash "$T/inst/bin/clean-day.sh" 2026-12-25 >"$T/iline" 2>"$T/ierr" || fail "installed clean-day.sh failed: $(cat "$T/ierr")"
[ -f "$T/out/2026-12-25/day-1.json" ] && [ -f "$T/out/2026-12-25/verdict-1.json" ] && [ -f "$T/out/2026-12-25/verdict.json" ] \
  || fail "installed run did not write numbered day/verdict files"
teardown

setup "refuses today or future date in collect and wrapper"
today="$(date -u +%Y-%m-%d)"
tomorrow="$(date -u -d tomorrow +%Y-%m-%d)"
mkdir -p "$T/out" "$T/etc" "$T/fakebin"
printf 'ACHILLES_MEDIA_SERVER=achilles\n' >"$T/etc/staging.env"
if bash "$COLLECT" --out "$T/out" --date "$today" fake-media >/dev/null 2>&1; then
  fail "collect accepted today ($today)"
fi
if bash "$COLLECT" --out "$T/out" --date "$tomorrow" fake-media >/dev/null 2>&1; then
  fail "collect accepted tomorrow ($tomorrow)"
fi
if ACHILLES_CLEAN_DAY_DIR="$T/out" ACHILLES_STAGING_ETC="$T/etc" bash "$WRAPPER" "$today" >/dev/null 2>&1; then
  fail "wrapper accepted today ($today)"
fi
if ACHILLES_CLEAN_DAY_DIR="$T/out" ACHILLES_STAGING_ETC="$T/etc" bash "$WRAPPER" "$tomorrow" >/dev/null 2>&1; then
  fail "wrapper accepted tomorrow ($tomorrow)"
fi
teardown

setup "wrapper refuses concurrent run while lock is held"
mkdir -p "$T/out" "$T/etc"
printf 'ACHILLES_MEDIA_SERVER=achilles\n' >"$T/etc/staging.env"
exec 8>"$T/out/.clean-day.lock"
flock -n 8 || fail "could not lock test file"
if ACHILLES_CLEAN_DAY_DIR="$T/out" ACHILLES_STAGING_ETC="$T/etc" bash "$WRAPPER" 2026-12-25 >"$T/lkout" 2>"$T/lkerr"; then
  fail "wrapper ran while lock was held"
fi
grep -q 'already holding' "$T/lkerr" || fail "expected lock message, got: $(cat "$T/lkerr")"
exec 8>&-
teardown

finish_suite "clean_day_collect_test"
