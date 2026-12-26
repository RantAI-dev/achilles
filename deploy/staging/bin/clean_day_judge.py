"""Offline judge for staging clean-day reports."""

import os
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from clean_day_count import (  # noqa: E402
    DAY_FILE_RE,
    digest_key_of,
    group_unknown,
    latest_numbered_file,
    load_json,
    load_refusal_kinds,
    parse_ts,
    row,
    run_count,
    run_missed,
    step_count,
    worst_verdict_of,
    write_atomic,
)

PANIC_EXIT_CODE = 70
CUT_OFF_EXIT_CODE = 3
HOLE_LIMIT_SECONDS = 300
DEPLOY_BEFORE_SEC = 60
DEPLOY_AFTER_SEC = 600
RECENT_JOIN_SECONDS = 86400
GOING_AWAY_REASON = "the server is going away"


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

    # Row: same program (M7: check present containers even when another container is missing).
    changed_bytes, uncompared = [], []
    if prev is not None:
        for c in media:
            if not c.get("present"):
                continue
            cname = c.get("name")
            pc = prev_media.get(cname)
            if not pc or not pc.get("present"):
                uncompared.append(cname)
            elif pc.get("imageDigest") != c.get("imageDigest"):
                changed_bytes.append(cname)

    if changed_bytes:
        rows.append(row("same program", "not clean", f"other bytes ({', '.join(changed_bytes)}): count starts again"))
    elif not media:
        rows.append(row("same program", "can not be told", "no media containers collected"))
    elif missing:
        rows.append(row("same program", "can not be told", f"container missing: {', '.join(missing)}"))
    elif prev is None:
        rows.append(row("same program", "can not be told", "no day before to compare"))
    elif uncompared:
        rows.append(row("same program", "can not be told", f"no earlier digest to compare ({prev_date}): {', '.join(uncompared)}"))
    else:
        rows.append(row("same program", "clean", f"same image digests (compared with {prev_date})"))

    # Row: restarts (M2 health, M7 always inspect present containers even when another is missing).
    r_status, r_reasons = "clean", []
    for c in media:
        if not c.get("present"):
            continue
        cname = c.get("name")
        if not c.get("running", False):
            r_status = "not clean"
            r_reasons.append(f"{cname}: container not running (status={c.get('status', 'unknown')})")
        elif c.get("health") == "unhealthy":
            r_status = "not clean"
            r_reasons.append(f"{cname}: container unhealthy at collection time")

    if prev is None:
        if r_status == "clean":
            r_status = "can not be told"
        r_reasons.append("day before was not read")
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
        if missing:
            if r_status == "clean":
                r_status = "can not be told"
            r_reasons.append(f"container missing: {', '.join(missing)}")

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

    # State.ExitCode is 0 again once the container runs; it is seen only while stopped.
    panic_hits, lost_hits, unknown_errors = [], [], []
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
            cat = ev.get("category")
            if cat == "panic":
                panic_hits.append(f"{cname}: {ev.get('reason', 'panic')}")
            elif cat == "lost_work":
                lost_hits.append(f"{cname}: {ev.get('reason', 'lost work')}")
            elif cat == "unknown_error":
                key = ev.get("msg") or f"sha256:{ev.get('unknownSha256', 'unknown')}"
                unknown_errors.append((key, ev.get("ts")))

    if panic_hits:
        rows.append(row("panics", "not clean", "; ".join(panic_hits)))
    elif replaced_logs:
        rows.append(row("panics", "can not be told", "; ".join(replaced_logs)))
    elif log_holes:
        rows.append(row("panics", "can not be told", f"incomplete log: {'; '.join(log_holes)}"))
    elif missing:
        rows.append(row("panics", "can not be told", f"container missing: {', '.join(missing)}"))
    else:
        rows.append(row("panics", "clean", "no panics"))

    if lost_hits:
        rows.append(row("lost work", "not clean", "; ".join(lost_hits)))
    elif unknown_errors:
        rows.append(row("lost work", "can not be told", f"unknown error line(s): {group_unknown(unknown_errors)}"))
    elif replaced_logs:
        rows.append(row("lost work", "can not be told", "; ".join(replaced_logs)))
    elif log_holes:
        rows.append(row("lost work", "can not be told", f"incomplete log: {'; '.join(log_holes)}"))
    elif missing:
        rows.append(row("lost work", "can not be told", f"container missing: {', '.join(missing)}"))
    else:
        rows.append(row("lost work", "clean", "no lost work (the server logs the 1st, 2nd, 4th, 8th loss only)"))

    # Row: refused access (M4: can not be told when logs unreadable/incomplete/missing; Decision 8: hash unknown).
    expected_count = 0
    fault_counts = Counter()
    unknown_refusals = []
    for c in media:
        if not c.get("present"):
            continue
        for ev in (c.get("logs") or {}).get("events") or []:
            if ev.get("category") != "refusal":
                continue
            if ev.get("unknownSha256"):
                unknown_refusals.append((f"sha256:{ev['unknownSha256']}", ev.get("ts")))
                continue
            reason = ev.get("reason") or "empty"
            kind = refusal_kinds.get(reason)
            if kind is None:
                unknown_refusals.append(("sha256:unknown", ev.get("ts")))
            elif reason == GOING_AWAY_REASON:
                if deploy_explains(parse_ts(ev.get("ts"))) is not None:
                    expected_count += 1
                else:
                    fault_counts[reason] += 1
            elif kind == "fault":
                fault_counts[reason] += 1
            else:
                expected_count += 1

    api_unreadable = (
        not isinstance(api, dict)
        or not api.get("present")
        or not (api.get("logs") or {}).get("readable", False)
    )
    http_401 = http_403 = 0
    if not api_unreadable:
        hr = ((api.get("logs") or {}).get("httpRefusals")) or {}
        http_401, http_403 = int(hr.get("401") or 0), int(hr.get("403") or 0)

    if fault_counts:
        detail = ", ".join(f"{r} ({n})" for r, n in sorted(fault_counts.items()))
        rows.append(row("refused access", "not clean", f"fault refusal(s): {detail}"))
    elif unknown_refusals:
        rows.append(row("refused access", "can not be told", f"unknown refusal reason: {group_unknown(unknown_refusals)}"))
    elif replaced_logs:
        rows.append(row("refused access", "can not be told", "; ".join(replaced_logs)))
    elif log_holes:
        rows.append(row("refused access", "can not be told", f"incomplete log: {'; '.join(log_holes)}"))
    elif missing:
        rows.append(row("refused access", "can not be told", f"container missing: {', '.join(missing)}"))
    elif api_unreadable:
        rows.append(row("refused access", "can not be told", "API container logs unreadable"))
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
        "missedDates": (prev_verdict or {}).get("missedDates") or [],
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
        "missedDates": counted["missedDates"],
        "missedDaysInCount": counted["missedDaysInCount"],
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
    print(
        f"{worst['date']} {worst['verdict']} streak={worst['streakDays']} "
        f"missed={worst.get('missedDaysInCount', 0)} "
        f"meetings={worst['totalMeetings']} recordings={worst['totalRecordings']} ({summary_tail})"
    )


def main():
    mode = sys.argv[1]
    if mode == "count":
        run_count(sys.argv[2:])
    elif mode == "missed":
        run_missed(sys.argv[2], sys.argv[3], sys.argv[4])
    elif mode == "judge":
        run_judge(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    else:
        raise SystemExit(f"unknown mode: {mode}")


if __name__ == "__main__":
    main()
