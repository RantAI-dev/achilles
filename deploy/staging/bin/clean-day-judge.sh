#!/usr/bin/env bash
# Judges one collected day folder against the newest earlier day folder, with no docker, database
# or network access. Shares one count function between daily judging and --count mode.
set -euo pipefail

usage() {
  printf 'achilles-staging: usage: clean-day-judge.sh --day <dir> [--prev <dir>] [--prev-verdict <file>] [--patterns <tsv>] [--expected-digests <json>] [--json-out <file>]\n' >&2
  printf '   or: clean-day-judge.sh --count <verdict.json>...\n' >&2
  exit 1
}

day_dir=""
prev_dir=""
prev_verdict_file=""
patterns_file="$(dirname "$0")/clean-day-patterns.tsv"
expected_file=""
json_out=""
mode="judge"
count_files=()

while [ $# -gt 0 ]; do
  case "$1" in
    --day) [ $# -ge 2 ] || usage; day_dir="$2"; shift 2 ;;
    --prev) [ $# -ge 2 ] || usage; prev_dir="$2"; shift 2 ;;
    --prev-verdict) [ $# -ge 2 ] || usage; prev_verdict_file="$2"; shift 2 ;;
    --patterns) [ $# -ge 2 ] || usage; patterns_file="$2"; shift 2 ;;
    --expected-digests) [ $# -ge 2 ] || usage; expected_file="$2"; shift 2 ;;
    --json-out) [ $# -ge 2 ] || usage; json_out="$2"; shift 2 ;;
    --count)
      mode="count"
      shift
      while [ $# -gt 0 ]; do count_files+=("$1"); shift; done
      ;;
    *) usage ;;
  esac
done

command -v python3 >/dev/null 2>&1 || {
  printf 'achilles-staging: python3 is required for clean-day-judge.sh\n' >&2
  exit 1
}

if [ "$mode" = "count" ]; then
  [ "${#count_files[@]}" -gt 0 ] || usage
else
  [ -n "$day_dir" ] || usage
  [ -r "$day_dir/day.json" ] || {
    printf 'achilles-staging: day file not readable: %s\n' "$day_dir/day.json" >&2
    exit 1
  }
  [ -n "$json_out" ] || json_out="$day_dir/verdict.json"
fi

python3 -I - "$mode" "$day_dir" "$prev_dir" "$prev_verdict_file" "$patterns_file" "$expected_file" "$json_out" "${count_files[@]}" <<'PY'
import json, os, re, sys
from collections import Counter
from datetime import datetime, timezone

mode, day_dir, prev_dir, prev_verdict_file, patterns_path, expected_path, json_out = sys.argv[1:8]
count_files = sys.argv[8:]

PANIC_EXIT_CODE = 70
CUT_OFF_EXIT_CODE = 3
HOLE_LIMIT_SECONDS = 300
DEPLOY_BEFORE_SEC = 60
DEPLOY_AFTER_SEC = 600
GOING_AWAY_REASON = "the server is going away"

def step_count(state, date, verdict, digest, meetings, recordings):
    """Single streak counter shared by daily judging and --count."""
    streak = int(state.get("streakDays") or 0)
    total_m = int(state.get("totalMeetings") or 0)
    total_r = int(state.get("totalRecordings") or 0)
    active = state.get("digestKey") or ""

    if active and digest and digest != active:
        streak, total_m, total_r, active = 0, 0, 0, digest

    if verdict == "NOT CLEAN":
        streak, total_m, total_r = 0, 0, 0
        if digest:
            active = digest
    elif verdict == "CLEAN":
        if not active and digest:
            active = digest
        streak += 1
        total_m += int(meetings or 0)
        total_r += int(recordings or 0)
    # CAN NOT BE TOLD neither counts nor resets (unless bytes changed above).

    return {
        "date": date,
        "verdict": verdict,
        "digestKey": active,
        "streakDays": streak,
        "totalMeetings": total_m,
        "totalRecordings": total_r,
    }

def load_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)

if mode == "count":
    state = {}
    history = []
    for path in count_files:
        v = load_json(path)
        state = step_count(
            state,
            v.get("date", "unknown"),
            v.get("verdict", "CAN NOT BE TOLD"),
            v.get("digestKey") or "",
            v.get("meetingsHeld") or 0,
            v.get("recordingsReady") or 0,
        )
        history.append(state)
    print(json.dumps({
        "streakDays": state.get("streakDays", 0),
        "digestKey": state.get("digestKey", ""),
        "totalMeetings": state.get("totalMeetings", 0),
        "totalRecordings": state.get("totalRecordings", 0),
        "days": history,
    }, indent=2, sort_keys=True))
    raise SystemExit(0)

def parse_ts(s):
    if not s or not isinstance(s, str):
        return None
    s = s.strip()
    if s.startswith("0001-01-01"):
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2}:\d{2})$", s)
    if m:
        s = m.group(1) + (m.group(2) or "")[:7] + m.group(3)
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)

def load_refusal_kinds(path):
    kinds = {}
    if not path or not os.path.isfile(path):
        return kinds
    with open(path, "r", encoding="utf-8") as fh:
        for raw in fh:
            raw = raw.rstrip("\r\n")
            if not raw or raw.startswith("#"):
                continue
            parts = raw.split("\t")
            if len(parts) >= 8 and parts[1] == "refusal" and parts[3] == "exact":
                kinds[parts[4]] = parts[5]
    return kinds

def row(name, status, reason):
    return {"name": name, "status": status, "reason": reason}

def digest_key_of(containers):
    # Part of the list is not another program: without all of them there is nothing to compare.
    if not all(c.get("present") for c in containers):
        return ""
    return ";".join(
        f"{c.get('name')}={c.get('imageDigest', '')}"
        for c in sorted(containers, key=lambda x: x.get("name", ""))
    )

day = load_json(os.path.join(day_dir, "day.json"))
prev = None
if prev_dir:
    p = os.path.join(prev_dir, "day.json")
    if os.path.isfile(p):
        try:
            prev = load_json(p)
        except (OSError, ValueError):
            prev = None

prev_verdict = None
pv_path = prev_verdict_file or (os.path.join(prev_dir, "verdict.json") if prev_dir else "")
if pv_path and os.path.isfile(pv_path):
    try:
        prev_verdict = load_json(pv_path)
    except (OSError, ValueError):
        prev_verdict = None

expected_digests = load_json(expected_path) if expected_path and os.path.isfile(expected_path) else None
refusal_kinds = load_refusal_kinds(patterns_path)

date_s = day.get("date", "unknown")
prev_date = prev.get("date", "unknown") if prev else ""
win_start = parse_ts(day.get("windowStart"))
win_end = parse_ts(day.get("windowEnd"))
media = day.get("mediaContainers") or []
api = day.get("apiContainer")
db = day.get("database") or {}
deploys = (day.get("deploys") or {}).get("events") or []
prev_media = {c.get("name"): c for c in (prev.get("mediaContainers") or [])} if prev else {}

cur_digest_key = digest_key_of(media)
rows = []
missing = [c.get("name", "unknown") for c in media if not c.get("present")]

def created_in_day(c):
    ct = parse_ts(c.get("createdAt"))
    return ct is not None and win_start is not None and win_end is not None and win_start <= ct < win_end

deploy_times = []
for ev in deploys:
    dt = parse_ts(ev.get("ts"))
    if dt is not None and ev.get("status") == "ok":
        deploy_times.append((dt, bool(ev.get("mediaWaitTimeout", False))))

def deploy_explains(ts):
    if ts is None:
        return None
    for dt, media_timeout in deploy_times:
        if -DEPLOY_BEFORE_SEC <= (ts - dt).total_seconds() <= DEPLOY_AFTER_SEC:
            return (dt, media_timeout)
    return None

def meeting_running_at(ts):
    if not db.get("collected"):
        return None
    epoch = ts.timestamp()
    for w in db.get("meetingWindows") or []:
        s, e = w.get("startEpoch"), w.get("endEpoch")
        if s is not None and s <= epoch and (e is None or epoch <= e):
            return True
    return False

# 1. Same program
changed_bytes, uncompared = [], []
if not media:
    rows.append(row("same program", "can not be told", "no media containers collected"))
elif missing:
    rows.append(row("same program", "can not be told", f"container missing: {', '.join(missing)}"))
elif expected_digests is not None:
    for c in media:
        cname = c.get("name")
        want = expected_digests.get(cname)
        if not want:
            uncompared.append(cname)
        elif c.get("imageDigest") != want:
            changed_bytes.append(cname)
    if changed_bytes:
        rows.append(row("same program", "not clean", f"other bytes ({', '.join(changed_bytes)}): count starts again"))
    elif uncompared:
        rows.append(row("same program", "can not be told", f"no expected digest to compare: {', '.join(uncompared)}"))
    else:
        rows.append(row("same program", "clean", "same image digests (expected)"))
elif prev is None:
    rows.append(row("same program", "can not be told", "no day before or expected digests to compare"))
else:
    for c in media:
        cname = c.get("name")
        pc = prev_media.get(cname)
        if not pc or not pc.get("present"):
            uncompared.append(cname)
        elif pc.get("imageDigest") != c.get("imageDigest"):
            changed_bytes.append(cname)
    if changed_bytes:
        rows.append(row("same program", "not clean", f"other bytes ({', '.join(changed_bytes)}): count starts again"))
    elif uncompared:
        rows.append(row("same program", "can not be told", f"no earlier digest to compare ({prev_date}): {', '.join(uncompared)}"))
    else:
        rows.append(row("same program", "clean", f"same image digests (compared with {prev_date})"))

# 2. Restarts (not running is always not clean; RestartCount rise is always a crash, never deploy-explained).
r_status, r_reasons = "clean", []
stopped = [c for c in media if c.get("present") and not c.get("running", False)]
for c in stopped:
    r_status = "not clean"
    r_reasons.append(f"{c.get('name')}: container not running (status={c.get('status', 'unknown')})")

if prev is None:
    if r_status == "clean":
        r_status = "can not be told"
    r_reasons.append("day before was not read")
elif missing:
    if r_status == "clean":
        r_status = "can not be told"
    r_reasons.append(f"container missing: {', '.join(missing)}")
else:
    for c in media:
        if not c.get("present") or not c.get("running", False):
            continue
        cname = c.get("name")
        pc = prev_media.get(cname)
        cur_rc = int(c.get("restartCount") or 0)
        cur_start = parse_ts(c.get("startedAt"))
        cur_created = parse_ts(c.get("createdAt"))
        recreated = created_in_day(c)

        if c.get("oomKilled"):
            r_status = "not clean"
            r_reasons.append(f"{cname}: OOM killed")
            continue
        if not pc or not pc.get("present"):
            if recreated and cur_rc > 0:
                r_status = "not clean"
                r_reasons.append(f"{cname}: container restarted after crash (count {cur_rc})")
            elif r_status == "clean":
                r_status = "can not be told"
                r_reasons.append(f"{cname}: not present on {prev_date}")
            continue

        prev_rc = int(pc.get("restartCount") or 0)
        prev_start = parse_ts(pc.get("startedAt"))
        crashed = (cur_rc > prev_rc) or (recreated and cur_rc > 0)
        if crashed:
            r_status = "not clean"
            r_reasons.append(f"{cname}: crash restart (count {prev_rc}->{cur_rc}, compared with {prev_date})")
            continue

        start_changed = cur_start is not None and prev_start is not None and cur_start != prev_start
        if not start_changed and not recreated:
            continue
        if cname in changed_bytes:
            r_status = "not clean"
            r_reasons.append(f"{cname}: deploy changed bytes, count starts again")
            continue
        expl = deploy_explains(cur_start) or (deploy_explains(cur_created) if recreated else None)
        if expl is None:
            r_status = "not clean"
            r_reasons.append(f"{cname}: unexplained restart (compared with {prev_date})")
            continue
        _, media_timeout = expl
        running = meeting_running_at(cur_start or cur_created)
        if media_timeout or running is True:
            r_status = "not clean"
            r_reasons.append(f"{cname}: deploy restart cut a running meeting")
        elif running is None:
            if r_status == "clean":
                r_status = "can not be told"
            r_reasons.append(f"{cname}: deploy restart, database not read")
        else:
            r_reasons.append(f"{cname}: deploy restart with same bytes and no meeting running (compared with {prev_date})")

if not r_reasons:
    r_reasons.append(f"no restarts (compared with {prev_date})" if prev_date else "no restarts")
rows.append(row("restarts", r_status, "; ".join(r_reasons)))

# Log wholeness check for panics and lost work: compare only the oldest line Docker still keeps.
# Gaps between lines are kept in day.json for inspection and are not judged.
replaced_logs, log_holes = [], []
for c in media:
    if not c.get("present"):
        continue
    cname = c.get("name")
    logs = c.get("logs") or {}
    recreated = created_in_day(c)
    created_ts = parse_ts(c.get("createdAt"))
    pc = prev_media.get(cname)
    if recreated and pc and pc.get("present"):
        replaced_logs.append(f"the log before {c.get('createdAt')} went with the old container ({cname})")
    if not logs.get("readable", False):
        log_holes.append(f"{cname}: logs unreadable")
        continue
    oldest_ts = parse_ts(logs.get("oldestTs"))
    if oldest_ts is None:
        log_holes.append(f"{cname}: no log line kept by docker")
    elif recreated and created_ts is not None:
        lead = int((oldest_ts - created_ts).total_seconds())
        if lead > HOLE_LIMIT_SECONDS:
            log_holes.append(f"{cname}: oldest log line {lead}s after container creation")
    elif win_start is not None and oldest_ts > win_start:
        log_holes.append(f"{cname}: oldest log line is after day start ({logs.get('oldestTs')})")

# 3. Panics & 4. Lost work.
# State.ExitCode is 0 again once the container runs; it is seen only while stopped (logs and RestartCount carry the rest).
panic_hits, lost_hits = [], []
for c in media:
    if not c.get("present"):
        continue
    cname = c.get("name")
    exit_code = int(c.get("exitCode") or 0)
    if exit_code == PANIC_EXIT_CODE:
        panic_hits.append(f"{cname}: panic exit code {PANIC_EXIT_CODE}")
    if exit_code == CUT_OFF_EXIT_CODE:
        lost_hits.append(f"{cname}: shutdown cut-off exit code {CUT_OFF_EXIT_CODE}")
    for ev in (c.get("logs") or {}).get("events") or []:
        if ev.get("category") == "panic":
            panic_hits.append(f"{cname}: {ev.get('reason', 'panic')}")
        elif ev.get("category") == "lost_work":
            lost_hits.append(f"{cname}: {ev.get('reason', 'lost work')}")

for rname, hits, clean_msg in (("panics", panic_hits, "no panics"), ("lost work", lost_hits, "no lost work")):
    if hits:
        rows.append(row(rname, "not clean", "; ".join(hits)))
    elif replaced_logs:
        rows.append(row(rname, "can not be told", "; ".join(replaced_logs)))
    elif log_holes:
        rows.append(row(rname, "can not be told", f"incomplete log: {'; '.join(log_holes)}"))
    elif missing:
        rows.append(row(rname, "can not be told", f"container missing: {', '.join(missing)}"))
    else:
        rows.append(row(rname, "clean", clean_msg))

# 5. Refused access: judge alone classifies expected, fault (including going away outside deploy), or unknown.
expected_count = 0
fault_counts = Counter()
unknown_reasons = []
for c in media:
    if not c.get("present"):
        continue
    for ev in (c.get("logs") or {}).get("events") or []:
        if ev.get("category") != "refusal":
            continue
        reason = ev.get("reason") or "empty"
        kind = refusal_kinds.get(reason)
        if kind is None:
            if reason not in unknown_reasons:
                unknown_reasons.append(reason)
        elif reason == GOING_AWAY_REASON:
            if deploy_explains(parse_ts(ev.get("ts"))) is not None:
                expected_count += 1
            else:
                fault_counts[reason] += 1
        elif kind == "fault":
            fault_counts[reason] += 1
        else:
            expected_count += 1

http_401 = http_403 = 0
if isinstance(api, dict) and api.get("present"):
    hr = ((api.get("logs") or {}).get("httpRefusals")) or {}
    http_401, http_403 = int(hr.get("401") or 0), int(hr.get("403") or 0)

if fault_counts:
    detail = ", ".join(f"{r} ({n})" for r, n in sorted(fault_counts.items()))
    rows.append(row("refused access", "not clean", f"fault refusal(s): {detail}"))
elif unknown_reasons:
    rows.append(row("refused access", "can not be told", f"unknown refusal reason: {', '.join(unknown_reasons)}"))
else:
    rows.append(row("refused access", "clean", f"{expected_count} expected refusal(s), API 401={http_401} 403={http_403}"))

# 6. Meetings and recordings
meetings_held = int(db.get("meetingsHeld") or 0)
rec_started = int(db.get("recordingsStarted") or 0)
rec_ready = int(db.get("recordingsReady") or 0)
rec_failed = int(db.get("recordingsFailed") or 0)
rec_open = int(db.get("recordingsOpen") or 0)
rec_open_stale = int(db.get("recordingsOpenStale") or 0)
rec_no_file = int(db.get("recordingsWithoutFile") or 0)
longest_sec = int(db.get("longestDurationSeconds") or 0)

if not db.get("collected"):
    rows.append(row("meetings and recordings", "can not be told", db.get("reason") or "database not read"))
elif rec_failed > 0:
    rows.append(row("meetings and recordings", "not clean", f"{rec_failed} recording(s) failed"))
elif rec_no_file > 0:
    rows.append(row("meetings and recordings", "not clean", f"{rec_no_file} ready recording(s) have no file"))
elif rec_open_stale > 0:
    rows.append(row("meetings and recordings", "not clean", f"{rec_open_stale} recording(s) still open over 6 hours"))
elif rec_open > 0:
    rows.append(row("meetings and recordings", "can not be told", f"{rec_open} recording(s) still open"))
elif meetings_held == 0:
    rows.append(row("meetings and recordings", "can not be told", "no meeting on that day"))
else:
    rows.append(row("meetings and recordings", "clean", f"{meetings_held} meeting(s), {rec_ready}/{rec_started} recording(s) ready, longest {longest_sec}s"))

# 7-8. Not read yet in part 1.
rows.append(row("consent", "can not be told", "not read yet"))
rows.append(row("made meeting", "can not be told", "not read yet"))

statuses = [r["status"] for r in rows]
verdict = "NOT CLEAN" if "not clean" in statuses else ("CAN NOT BE TOLD" if "can not be told" in statuses else "CLEAN")

base_state = {
    "streakDays": (prev_verdict or {}).get("streakDays") or 0,
    "digestKey": (prev_verdict or {}).get("streakDigestKey") or (prev_verdict or {}).get("digestKey") or "",
    "totalMeetings": (prev_verdict or {}).get("totalMeetings") or 0,
    "totalRecordings": (prev_verdict or {}).get("totalRecordings") or 0,
}
counted = step_count(base_state, date_s, verdict, cur_digest_key, meetings_held, rec_ready)

out = {
    "schemaVersion": 1,
    "date": date_s,
    "comparedWithDate": prev_date,
    "countFromDate": (prev_verdict or {}).get("date") or "",
    "verdict": verdict,
    "digestKey": cur_digest_key,
    "streakDigestKey": counted["digestKey"],
    "streakDays": counted["streakDays"],
    "meetingsHeld": meetings_held,
    "recordingsStarted": rec_started,
    "recordingsReady": rec_ready,
    "recordingsFailed": rec_failed,
    "recordingsOpen": rec_open,
    "recordingsOpenStale": rec_open_stale,
    "recordingsWithoutFile": rec_no_file,
    "longestDurationSeconds": longest_sec,
    "totalMeetings": counted["totalMeetings"],
    "totalRecordings": counted["totalRecordings"],
    "rows": rows,
}

out_dir = os.path.dirname(os.path.abspath(json_out))
os.makedirs(out_dir, exist_ok=True)
tmp_out = json_out + ".tmp"
with open(tmp_out, "w", encoding="utf-8") as fh:
    fh.write(json.dumps(out, indent=2, sort_keys=True) + "\n")
os.chmod(tmp_out, 0o600)
os.replace(tmp_out, json_out)

bad = [f"{r['name']}: {r['reason']}" for r in rows if r["status"] != "clean"]
summary_tail = "; ".join(bad) if bad else "all rows clean"
print(f"{date_s} {verdict} streak={counted['streakDays']} meetings={counted['totalMeetings']} recordings={counted['totalRecordings']} ({summary_tail})")
PY
