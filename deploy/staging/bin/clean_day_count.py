"""Streak counter, atomic JSON I/O, and missed-day helpers for clean_day_judge.py."""

import json
import os
import re
from datetime import date as Date, datetime, timezone

WORST_RANK = {"CLEAN": 0, "CAN NOT BE TOLD": 1, "NOT CLEAN": 2}
DAY_FILE_RE = re.compile(r"^day-(\d+)\.json$")
VERDICT_FILE_RE = re.compile(r"^verdict-(\d+)\.json$")


def _parse_iso_date(s):
    try:
        return Date.fromisoformat(s)
    except (TypeError, ValueError):
        return None


def step_count(state, date, verdict, digest, meetings, recordings, missed=False):
    """Single streak counter shared by daily judging, --count, and missed-day handling."""
    streak = int(state.get("streakDays") or 0)
    total_m = int(state.get("totalMeetings") or 0)
    total_r = int(state.get("totalRecordings") or 0)
    active = state.get("digestKey") or ""
    missed_dates = list(state.get("missedDates") or [])

    if active and digest and digest != active:
        streak, total_m, total_r, active, missed_dates = 0, 0, 0, digest, []

    if verdict == "NOT CLEAN":
        streak, total_m, total_r, missed_dates = 0, 0, 0, []
        if digest:
            active = digest
    elif verdict == "CLEAN":
        if not active and digest:
            active = digest
        streak += 1
        total_m += int(meetings or 0)
        total_r += int(recordings or 0)
    elif missed:
        cur_d = _parse_iso_date(date)
        too_many_in_7 = cur_d is not None and any(
            (pd := _parse_iso_date(prev_s)) is not None and 0 <= (cur_d - pd).days < 7
            for prev_s in missed_dates
        )
        if too_many_in_7:
            streak, total_m, total_r, missed_dates = 0, 0, 0, [date]
        else:
            missed_dates.append(date)

    return {
        "date": date,
        "verdict": verdict,
        "digestKey": active,
        "streakDays": streak,
        "totalMeetings": total_m,
        "totalRecordings": total_r,
        "missedDates": missed_dates,
        "missedDaysInCount": len(missed_dates),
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


def group_unknown(items):
    """Formats grouped unknown events by key (sha256:xxxx or fixed msg), count, and firstTs."""
    grouped = {}
    for key, ts in items:
        entry = grouped.get(key)
        if entry is None:
            grouped[key] = [1, ts or "unknown"]
        else:
            entry[0] += 1
            if ts and (entry[1] == "unknown" or ts < entry[1]):
                entry[1] = ts
    return ", ".join(f"{k} (count={c}, first={t})" for k, (c, t) in sorted(grouped.items()))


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
            missed=bool(v.get("missedDay", False)),
        )
        history.append(state)
    print(json.dumps({
        "streakDays": state.get("streakDays", 0),
        "digestKey": state.get("digestKey", ""),
        "totalMeetings": state.get("totalMeetings", 0),
        "totalRecordings": state.get("totalRecordings", 0),
        "missedDaysInCount": state.get("missedDaysInCount", 0),
        "missedDates": state.get("missedDates", []),
        "days": history,
    }, indent=2, sort_keys=True))


def run_missed(day_dir, date_s, prev_verdict_file):
    verdict_1 = os.path.join(day_dir, "verdict-1.json")
    if os.path.exists(verdict_1):
        return
    prev_verdict = None
    if prev_verdict_file and os.path.isfile(prev_verdict_file):
        try:
            prev_verdict = load_json(prev_verdict_file)
        except (OSError, ValueError):
            prev_verdict = None
    base_state = {
        "streakDays": (prev_verdict or {}).get("streakDays") or 0,
        "digestKey": (prev_verdict or {}).get("streakDigestKey") or (prev_verdict or {}).get("digestKey") or "",
        "totalMeetings": (prev_verdict or {}).get("totalMeetings") or 0,
        "totalRecordings": (prev_verdict or {}).get("totalRecordings") or 0,
        "missedDates": (prev_verdict or {}).get("missedDates") or [],
    }
    counted = step_count(base_state, date_s, "CAN NOT BE TOLD", "", 0, 0, missed=True)
    out = {
        "schemaVersion": 2,
        "date": date_s,
        "runNumber": 1,
        "missedDay": True,
        "countFromDate": (prev_verdict or {}).get("date") or "",
        "verdict": "CAN NOT BE TOLD",
        "digestKey": "",
        "streakDigestKey": counted["digestKey"],
        "streakDays": counted["streakDays"],
        "totalMeetings": counted["totalMeetings"],
        "totalRecordings": counted["totalRecordings"],
        "missedDates": counted["missedDates"],
        "missedDaysInCount": counted["missedDaysInCount"],
        "rows": [row("collection", "can not be told", "no collection on that day")],
    }
    write_atomic(verdict_1, out)
    write_atomic(os.path.join(day_dir, "verdict.json"), out)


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
