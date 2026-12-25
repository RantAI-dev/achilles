#!/usr/bin/env bash
# Judges one collected day folder against the day before, with no docker, database or network
# access. Also counts consecutive CLEAN days of the same build digest.
set -euo pipefail

usage() {
  printf 'achilles-staging: usage: clean-day-judge.sh --day <dir> [--prev <dir>] [--patterns <tsv>] [--expected-digests <json>] [--json-out <file>]\n' >&2
  printf '   or: clean-day-judge.sh --count <verdict.json>...\n' >&2
  exit 1
}

day_dir=""
prev_dir=""
patterns_file="$(dirname "$0")/clean-day-patterns.tsv"
expected_file=""
json_out=""
count_mode=0
count_files=()

while [ $# -gt 0 ]; do
  case "$1" in
    --day) [ $# -ge 2 ] || usage; day_dir="$2"; shift 2 ;;
    --prev) [ $# -ge 2 ] || usage; prev_dir="$2"; shift 2 ;;
    --patterns) [ $# -ge 2 ] || usage; patterns_file="$2"; shift 2 ;;
    --expected-digests) [ $# -ge 2 ] || usage; expected_file="$2"; shift 2 ;;
    --json-out) [ $# -ge 2 ] || usage; json_out="$2"; shift 2 ;;
    --count)
      count_mode=1
      shift
      while [ $# -gt 0 ]; do
        count_files+=("$1")
        shift
      done
      ;;
    *) usage ;;
  esac
done

command -v python3 >/dev/null 2>&1 || {
  printf 'achilles-staging: python3 is required for clean-day-judge.sh\n' >&2
  exit 1
}

if [ "$count_mode" -eq 1 ]; then
  [ "${#count_files[@]}" -gt 0 ] || usage
  python3 -I - "${count_files[@]}" <<'PY'
import json, sys

streak = 0
meetings = 0
recordings = 0
active_digest = None
history = []

for path in sys.argv[1:]:
    with open(path, "r", encoding="utf-8") as fh:
        v = json.load(fh)
    date = v.get("date", "unknown")
    verdict = v.get("verdict", "CAN NOT BE TOLD")
    digest = v.get("digestKey")
    day_meetings = int(v.get("meetingsHeld") or 0)
    day_recordings = int(v.get("recordingsReady") or 0)

    if active_digest is not None and digest and digest != active_digest:
        streak = 0
        meetings = 0
        recordings = 0
        active_digest = digest

    if verdict == "NOT CLEAN":
        streak = 0
        meetings = 0
        recordings = 0
        if digest:
            active_digest = digest
    elif verdict == "CLEAN":
        if active_digest is None and digest:
            active_digest = digest
        streak += 1
        meetings += day_meetings
        recordings += day_recordings
    # CAN NOT BE TOLD neither counts nor resets.

    history.append({
        "date": date,
        "verdict": verdict,
        "digestKey": active_digest or "",
        "streakDays": streak,
        "totalMeetings": meetings,
        "totalRecordings": recordings,
    })

out = {
    "streakDays": streak,
    "digestKey": active_digest or "",
    "totalMeetings": meetings,
    "totalRecordings": recordings,
    "days": history,
}
print(json.dumps(out, indent=2, sort_keys=True))
PY
  exit 0
fi

[ -n "$day_dir" ] || usage
day_json="$day_dir/day.json"
[ -r "$day_json" ] || {
  printf 'achilles-staging: day file not readable: %s\n' "$day_json" >&2
  exit 1
}

if [ -z "$json_out" ]; then
  json_out="$day_dir/verdict.json"
fi

python3 -I - "$day_json" "$prev_dir" "$patterns_file" "$expected_file" "$json_out" <<'PY'
import json, os, re, sys
from datetime import datetime, timezone

day_path, prev_dir, patterns_path, expected_path, json_out = sys.argv[1:6]
PANIC_EXIT_CODE = 70
CUT_OFF_EXIT_CODE = 3
HOLE_LIMIT_SECONDS = 300
DEPLOY_BEFORE_SEC = 60
DEPLOY_AFTER_SEC = 600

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
        frac = (m.group(2) or "")[:7]
        s = m.group(1) + frac + m.group(3)
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)

def load_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)

def load_known_refusals(path):
    known = set()
    if not path or not os.path.isfile(path):
        return known
    with open(path, "r", encoding="utf-8") as fh:
        for raw in fh:
            raw = raw.rstrip("\r\n")
            if not raw or raw.startswith("#"):
                continue
            parts = raw.split("\t")
            if len(parts) >= 6 and parts[1] == "refusal" and parts[3] == "exact":
                known.add(parts[4])
    return known

def row(name, status, reason):
    return {"name": name, "status": status, "reason": reason}

def digest_key_of(containers):
    parts = []
    for c in sorted(containers, key=lambda x: x.get("name", "")):
        if c.get("present"):
            parts.append(f"{c.get('name')}={c.get('imageDigest', '')}")
    return ";".join(parts)

day = load_json(day_path)
prev = None
prev_verdict = None
if prev_dir:
    prev_path = os.path.join(prev_dir, "day.json")
    if os.path.isfile(prev_path):
        try:
            prev = load_json(prev_path)
        except (OSError, ValueError):
            prev = None
    pv_path = os.path.join(prev_dir, "verdict.json")
    if os.path.isfile(pv_path):
        try:
            prev_verdict = load_json(pv_path)
        except (OSError, ValueError):
            prev_verdict = None

expected_digests = None
if expected_path and os.path.isfile(expected_path):
    expected_digests = load_json(expected_path)

known_refusals = load_known_refusals(patterns_path)

date_s = day.get("date", "unknown")
win_start = parse_ts(day.get("windowStart"))
win_end = parse_ts(day.get("windowEnd"))
media = day.get("mediaContainers") or []
api = day.get("apiContainer")
db = day.get("database") or {}
deploys = (day.get("deploys") or {}).get("events") or []

prev_media = {}
if prev:
    for c in prev.get("mediaContainers") or []:
        prev_media[c.get("name")] = c

cur_digest_key = digest_key_of(media)
rows = []

# 1. Same program
missing = [c.get("name", "unknown") for c in media if not c.get("present")]
changed_bytes = []
if not media:
    rows.append(row("same program", "can not be told", "no media containers collected"))
elif missing:
    rows.append(row("same program", "can not be told", f"container missing: {', '.join(missing)}"))
else:
    if expected_digests is not None:
        for c in media:
            cname = c.get("name")
            want = expected_digests.get(cname)
            if want and c.get("imageDigest") != want:
                changed_bytes.append(cname)
    elif prev is not None:
        for c in media:
            cname = c.get("name")
            pc = prev_media.get(cname)
            if pc and pc.get("present") and pc.get("imageDigest") != c.get("imageDigest"):
                changed_bytes.append(cname)
    if changed_bytes:
        rows.append(row("same program", "not clean", f"other bytes ({', '.join(changed_bytes)}): count starts again"))
    else:
        rows.append(row("same program", "clean", "same image digests"))

# Parse deploy events on this day.
deploy_times = []
for ev in deploys:
    dt = parse_ts(ev.get("ts"))
    if dt is not None and ev.get("status") == "ok":
        deploy_times.append((dt, bool(ev.get("mediaWaitTimeout", False)), ev.get("source", "deploy")))

def deploy_explains(ts):
    if ts is None:
        return None
    for dt, media_timeout, src in deploy_times:
        delta = (ts - dt).total_seconds()
        if -DEPLOY_BEFORE_SEC <= delta <= DEPLOY_AFTER_SEC:
            return (dt, media_timeout, src)
    return None

def meeting_running_at(ts):
    if not db.get("collected"):
        return None
    epoch = ts.timestamp()
    for w in db.get("meetingWindows") or []:
        s = w.get("startEpoch")
        e = w.get("endEpoch")
        if s is None:
            continue
        if s <= epoch and (e is None or epoch <= e):
            return True
    return False

# 2. Restarts
if prev is None:
    rows.append(row("restarts", "can not be told", "day before was not read"))
elif missing:
    rows.append(row("restarts", "can not be told", f"container missing: {', '.join(missing)}"))
else:
    r_status = "clean"
    r_reasons = []
    for c in media:
        cname = c.get("name")
        pc = prev_media.get(cname)
        if not pc or not pc.get("present"):
            if r_status == "clean":
                r_status = "can not be told"
            r_reasons.append(f"{cname}: day before was not read")
            continue
        cur_rc = int(c.get("restartCount") or 0)
        prev_rc = int(pc.get("restartCount") or 0)
        cur_start = parse_ts(c.get("startedAt"))
        prev_start = parse_ts(pc.get("startedAt"))
        restarted = (cur_rc > prev_rc) or (cur_start is not None and prev_start is not None and cur_start != prev_start)
        if c.get("oomKilled"):
            r_status = "not clean"
            r_reasons.append(f"{cname}: OOM killed")
            continue
        if not restarted:
            continue
        if cname in changed_bytes:
            expl = deploy_explains(cur_start)
            if expl is not None:
                r_status = "not clean"
                r_reasons.append(f"{cname}: deploy changed bytes, count starts again")
            else:
                r_status = "not clean"
                r_reasons.append(f"{cname}: restarted with other bytes, count starts again")
            continue
        expl = deploy_explains(cur_start)
        if expl is None:
            r_status = "not clean"
            r_reasons.append(f"{cname}: unexplained restart (count {prev_rc}->{cur_rc})")
            continue
        _, media_timeout, _ = expl
        running = meeting_running_at(cur_start)
        if media_timeout or running is True:
            r_status = "not clean"
            r_reasons.append(f"{cname}: deploy restart cut a running meeting")
        elif running is None:
            if r_status == "clean":
                r_status = "can not be told"
            r_reasons.append(f"{cname}: deploy restart, database not read")
        else:
            r_reasons.append(f"{cname}: deploy restart with same bytes and no meeting running")
    reason_text = "; ".join(r_reasons) if r_reasons else "no restarts"
    rows.append(row("restarts", r_status, reason_text))

# Shared log hole inspection for panics and lost work.
log_holes = []
for c in media:
    if not c.get("present"):
        continue
    cname = c.get("name")
    logs = c.get("logs") or {}
    if not logs.get("readable", False):
        log_holes.append(f"{cname}: logs unreadable")
        continue
    first_ts = parse_ts(logs.get("firstTs"))
    created_ts = parse_ts(c.get("createdAt"))
    started_ts = parse_ts(c.get("startedAt"))
    older_than_day = (
        win_start is not None
        and ((created_ts is not None and created_ts < win_start) or (started_ts is not None and started_ts < win_start))
    )
    if older_than_day:
        if first_ts is None:
            log_holes.append(f"{cname}: no log lines for the day")
        else:
            lead_sec = int((first_ts - win_start).total_seconds())
            if lead_sec > HOLE_LIMIT_SECONDS:
                log_holes.append(f"{cname}: first line {lead_sec}s after day start (rotated)")
    for g in logs.get("gaps") or []:
        sec = int(g.get("seconds") or 0)
        if sec > HOLE_LIMIT_SECONDS:
            log_holes.append(f"{cname}: {sec}s gap ({g.get('fromTs')} to {g.get('toTs')})")

# 3. Panics
panic_hits = []
for c in media:
    if not c.get("present"):
        continue
    cname = c.get("name")
    exit_code = int(c.get("exitCode") or 0)
    last_exit = int(c.get("lastExitCode") or 0)
    if exit_code == PANIC_EXIT_CODE or last_exit == PANIC_EXIT_CODE:
        panic_hits.append(f"{cname}: panic exit code {PANIC_EXIT_CODE}")
    for ev in (c.get("logs") or {}).get("events") or []:
        if ev.get("category") == "panic":
            panic_hits.append(f"{cname}: {ev.get('reason', 'panic')}")
if panic_hits:
    rows.append(row("panics", "not clean", "; ".join(panic_hits)))
elif log_holes:
    rows.append(row("panics", "can not be told", f"log hole over 5 minutes: {'; '.join(log_holes)}"))
elif missing:
    rows.append(row("panics", "can not be told", f"container missing: {', '.join(missing)}"))
else:
    rows.append(row("panics", "clean", "no panics"))

# 4. Lost work
lost_hits = []
for c in media:
    if not c.get("present"):
        continue
    cname = c.get("name")
    exit_code = int(c.get("exitCode") or 0)
    last_exit = int(c.get("lastExitCode") or 0)
    if exit_code == CUT_OFF_EXIT_CODE or last_exit == CUT_OFF_EXIT_CODE:
        lost_hits.append(f"{cname}: shutdown cut-off exit code {CUT_OFF_EXIT_CODE}")
    for ev in (c.get("logs") or {}).get("events") or []:
        if ev.get("category") == "lost_work":
            lost_hits.append(f"{cname}: {ev.get('reason', 'lost work')}")
if lost_hits:
    rows.append(row("lost work", "not clean", "; ".join(lost_hits)))
elif log_holes:
    rows.append(row("lost work", "can not be told", f"log hole over 5 minutes: {'; '.join(log_holes)}"))
elif missing:
    rows.append(row("lost work", "can not be told", f"container missing: {', '.join(missing)}"))
else:
    rows.append(row("lost work", "clean", "no lost work"))

# 5. Refused access
known_count = 0
unknown_reasons = []
unexpected_refusals = []
for c in media:
    if not c.get("present"):
        continue
    for ev in (c.get("logs") or {}).get("events") or []:
        if ev.get("category") != "refusal":
            continue
        reason = ev.get("reason") or "empty"
        is_known = bool(ev.get("known", False)) or (reason in known_refusals)
        if ev.get("unexpected"):
            unexpected_refusals.append(reason)
        elif is_known:
            known_count += 1
        else:
            if reason not in unknown_reasons:
                unknown_reasons.append(reason)

http_401 = 0
http_403 = 0
if isinstance(api, dict) and api.get("present"):
    hr = ((api.get("logs") or {}).get("httpRefusals")) or {}
    http_401 = int(hr.get("401") or 0)
    http_403 = int(hr.get("403") or 0)

if unexpected_refusals:
    rows.append(row("refused access", "not clean", f"unexpected refusal: {', '.join(unexpected_refusals)}"))
elif unknown_reasons:
    rows.append(row("refused access", "can not be told", f"unknown refusal reason: {', '.join(unknown_reasons)}"))
else:
    rows.append(row("refused access", "clean", f"{known_count} known refusal(s), API 401={http_401} 403={http_403}"))

# 6. Meetings and recordings
meetings_held = int(db.get("meetingsHeld") or 0)
rec_started = int(db.get("recordingsStarted") or 0)
rec_ready = int(db.get("recordingsReady") or 0)
rec_failed = int(db.get("recordingsFailed") or 0)
rec_no_file = int(db.get("recordingsWithoutFile") or 0)
longest_sec = int(db.get("longestDurationSeconds") or 0)

if not db.get("collected"):
    rows.append(row("meetings and recordings", "can not be told", db.get("reason") or "database not read"))
elif rec_failed > 0:
    rows.append(row("meetings and recordings", "not clean", f"{rec_failed} recording(s) failed"))
elif rec_no_file > 0:
    rows.append(row("meetings and recordings", "not clean", f"{rec_no_file} ready recording(s) have no file"))
elif meetings_held == 0:
    rows.append(row("meetings and recordings", "can not be told", "no meeting on that day"))
else:
    rows.append(row(
        "meetings and recordings",
        "clean",
        f"{meetings_held} meeting(s), {rec_ready}/{rec_started} recording(s) ready, longest {longest_sec}s",
    ))

# 7-8. Not implemented in part 1.
rows.append(row("consent", "can not be told", "not read yet"))
rows.append(row("made meeting", "can not be told", "not read yet"))

statuses = [r["status"] for r in rows]
if "not clean" in statuses:
    verdict = "NOT CLEAN"
elif "can not be told" in statuses:
    verdict = "CAN NOT BE TOLD"
else:
    verdict = "CLEAN"

# Update running count from previous verdict if available.
prev_streak = int((prev_verdict or {}).get("streakDays") or 0)
prev_meetings = int((prev_verdict or {}).get("totalMeetings") or 0)
prev_recordings = int((prev_verdict or {}).get("totalRecordings") or 0)
prev_digest = (prev_verdict or {}).get("digestKey") or ""

if prev_digest and cur_digest_key and prev_digest != cur_digest_key:
    prev_streak = 0
    prev_meetings = 0
    prev_recordings = 0

if verdict == "NOT CLEAN":
    streak_days = 0
    total_meetings = 0
    total_recordings = 0
    streak_digest = cur_digest_key
elif verdict == "CLEAN":
    streak_days = prev_streak + 1
    total_meetings = prev_meetings + meetings_held
    total_recordings = prev_recordings + rec_ready
    streak_digest = cur_digest_key or prev_digest
else:
    streak_days = prev_streak
    total_meetings = prev_meetings
    total_recordings = prev_recordings
    streak_digest = prev_digest or cur_digest_key

out = {
    "schemaVersion": 1,
    "date": date_s,
    "verdict": verdict,
    "digestKey": cur_digest_key,
    "streakDigestKey": streak_digest,
    "streakDays": streak_days,
    "meetingsHeld": meetings_held,
    "recordingsStarted": rec_started,
    "recordingsReady": rec_ready,
    "recordingsFailed": rec_failed,
    "recordingsWithoutFile": rec_no_file,
    "longestDurationSeconds": longest_sec,
    "totalMeetings": total_meetings,
    "totalRecordings": total_recordings,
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
print(f"{date_s} {verdict} streak={streak_days} meetings={total_meetings} recordings={total_recordings} ({summary_tail})")
PY
