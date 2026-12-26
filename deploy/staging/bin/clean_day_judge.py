"""Offline judge and single streak counter for staging clean-day reports."""

import json
import os
import re
import sys
from collections import Counter
from datetime import datetime, timezone

PANIC_EXIT_CODE = 70
CUT_OFF_EXIT_CODE = 3
HOLE_LIMIT_SECONDS = 300
DEPLOY_BEFORE_SEC = 60
DEPLOY_AFTER_SEC = 600
RECENT_JOIN_SECONDS = 86400
GOING_AWAY_REASON = "the server is going away"
WORST_RANK = {"CLEAN": 0, "CAN NOT BE TOLD": 1, "NOT CLEAN": 2}
DAY_FILE_RE = re.compile(r"^day-(\d+)\.json$")
VERDICT_FILE_RE = re.compile(r"^verdict-(\d+)\.json$")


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


def write_atomic(path, data):
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    tmp = os.path.join(directory, f".{os.path.basename(path)}.{os.getpid()}.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(data, indent=2, sort_keys=True) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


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
    if not all(c.get("present") for c in containers):
        return ""
    return ";".join(
        f"{c.get('name')}={c.get('imageDigest', '')}"
        for c in sorted(containers, key=lambda x: x.get("name", ""))
    )


def latest_numbered_file(directory, pattern):
    best_n, best_path = -1, ""
    if not directory or not os.path.isdir(directory):
        return best_n, best_path
    for fn in os.listdir(directory):
        m = pattern.match(fn)
        if m:
            n = int(m.group(1))
            if n > best_n:
                best_n, best_path = n, os.path.join(directory, fn)
    return best_n, best_path


def run_count(count_files):
    state = {}
    history = []
    for path in count_files:
        v = load_json(path)
        state = step_count(
            state,
            v.get("date", "unknown"),
            v.get("verdict", "CAN NOT BE TOLD"),
            v.get("streakDigestKey") or v.get("digestKey") or "",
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


def worst_verdict_of(day_dir):
    found = []
    for fn in os.listdir(day_dir):
        m = VERDICT_FILE_RE.match(fn)
        if m:
            found.append((int(m.group(1)), os.path.join(day_dir, fn)))
    found.sort()
    worst = None
    for _, path in found:
        data = load_json(path)
        if worst is None or WORST_RANK.get(data.get("verdict"), 1) > WORST_RANK.get(worst.get("verdict"), 1):
            worst = data
    return worst


def run_judge(day_dir, prev_dir, prev_verdict_file, patterns_path):
    run_n, day_path = latest_numbered_file(day_dir, DAY_FILE_RE)
    if run_n < 0:
        raise SystemExit(f"achilles-staging: no day-<n>.json in {day_dir}")
    verdict_n_path = os.path.join(day_dir, f"verdict-{run_n}.json")
    if os.path.exists(verdict_n_path):
        raise SystemExit(f"achilles-staging: refusing to overwrite existing {verdict_n_path}")

    day = load_json(day_path)
    prev = None
    if prev_dir:
        _, prev_path = latest_numbered_file(prev_dir, DAY_FILE_RE)
        if prev_path:
            try:
                prev = load_json(prev_path)
            except (OSError, ValueError):
                prev = None

    prev_verdict = None
    pv_path = prev_verdict_file or (os.path.join(prev_dir, "verdict.json") if prev_dir else "")
    if pv_path and os.path.isfile(pv_path):
        try:
            prev_verdict = load_json(pv_path)
        except (OSError, ValueError):
            prev_verdict = None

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

    deploy_times = [
        (parse_ts(ev.get("ts")), bool(ev.get("mediaWaitTimeout", False)))
        for ev in deploys
        if parse_ts(ev.get("ts")) is not None and ev.get("status") == "ok"
    ]

    def deploy_explains(ts):
        if ts is None:
            return None
        for dt, media_timeout in deploy_times:
            if -DEPLOY_BEFORE_SEC <= (ts - dt).total_seconds() <= DEPLOY_AFTER_SEC:
                return (dt, media_timeout)
        return None

    def deploy_meeting_state(ts):
        if not db.get("collected"):
            return "unknown_db"
        epoch = ts.timestamp()
        for start in db.get("openMeetingStartEpochs") or []:
            if start is not None and start <= epoch:
                return "open"
        for joined in db.get("sessionJoinEpochs") or []:
            if joined is not None and (epoch - RECENT_JOIN_SECONDS) <= joined <= epoch:
                return "recent_join"
        return "none"

    # Row: media server (B2).
    cur_server = day.get("mediaServer") or ""
    prev_server = (prev.get("mediaServer") or "") if prev else ""
    unexplained_new = [
        c.get("name", "unknown")
        for c in media
        if c.get("present")
        and created_in_day(c)
        and deploy_explains(parse_ts(c.get("createdAt"))) is None
        and deploy_explains(parse_ts(c.get("startedAt"))) is None
    ]
    if cur_server != "achilles":
        rows.append(row("media server", "can not be told", f"media server is {cur_server or 'unknown'}, not achilles"))
    elif prev is not None and prev_server and prev_server != "achilles":
        rows.append(row("media server", "can not be told", f"media server changed from {prev_server} to achilles"))
    elif unexplained_new:
        rows.append(row("media server", "can not be told", f"new media container without a deploy ({', '.join(unexplained_new)})"))
    else:
        rows.append(row("media server", "clean", "achilles media server"))

    # Row: same program.
    changed_bytes, uncompared = [], []
    if not media:
        rows.append(row("same program", "can not be told", "no media containers collected"))
    elif missing:
        rows.append(row("same program", "can not be told", f"container missing: {', '.join(missing)}"))
    elif prev is None:
        rows.append(row("same program", "can not be told", "no day before to compare"))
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

    # Row: restarts.
    r_status, r_reasons = "clean", []
    for c in media:
        if c.get("present") and not c.get("running", False):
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
            if (cur_rc > prev_rc) or (recreated and cur_rc > 0):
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
            mstate = deploy_meeting_state(cur_start or cur_created)
            if media_timeout or mstate == "open":
                r_status = "not clean"
                r_reasons.append(f"{cname}: deploy restart cut a running meeting")
            elif mstate == "unknown_db":
                if r_status == "clean":
                    r_status = "can not be told"
                r_reasons.append(f"{cname}: deploy restart, database not read")
            elif mstate == "recent_join":
                if r_status == "clean":
                    r_status = "can not be told"
                r_reasons.append(f"{cname}: deploy restart, someone joined in the 24h before it")
            else:
                r_reasons.append(f"{cname}: deploy restart with same bytes, nobody joined in 24h before (compared with {prev_date})")

    if not r_reasons:
        r_reasons.append(f"no restarts (compared with {prev_date})" if prev_date else "no restarts")
    rows.append(row("restarts", r_status, "; ".join(r_reasons)))

    # Log wholeness (oldest line Docker keeps; gaps between lines are informational only).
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

    for rname, hits, clean_msg in (
        ("panics", panic_hits, "no panics"),
        ("lost work", lost_hits, "no lost work (the server logs the 1st, 2nd, 4th, 8th loss only)"),
    ):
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

    # Row: refused access.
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

    # Row: meetings and recordings.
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
        rows.append(row("meetings and recordings", "clean", f"{meetings_held} meeting(s), {rec_ready} recording(s) ready, longest {longest_sec}s"))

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
        "schemaVersion": 2,
        "date": date_s,
        "runNumber": run_n,
        "dayFile": os.path.basename(day_path),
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
    write_atomic(verdict_n_path, out)

    worst = worst_verdict_of(day_dir)
    write_atomic(os.path.join(day_dir, "verdict.json"), worst)

    bad = [f"{r['name']}: {r['reason']}" for r in worst["rows"] if r["status"] != "clean"]
    summary_tail = "; ".join(bad) if bad else "all rows clean"
    print(f"{worst['date']} {worst['verdict']} streak={worst['streakDays']} meetings={worst['totalMeetings']} recordings={worst['totalRecordings']} ({summary_tail})")


def main():
    mode = sys.argv[1]
    if mode == "count":
        run_count(sys.argv[2:])
    elif mode == "judge":
        run_judge(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    else:
        raise SystemExit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()
