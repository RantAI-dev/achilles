"""Helper functions for clean-day-collect.sh (log reduction, container JSON, day assembly)."""

import hashlib
import io
import itertools
import json
import os
import re
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from clean_day_common import fmt_ts, load_json, parse_ts, publish

PREFIX_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) (.*)$")
# The two lines of deploy.sh that count: it goes ahead although the wait for the meetings ran out, and it is done.
DEPLOY_RE = re.compile(
    r"^(\d+)\.\d+ \S+ (\S+) achilles-staging: (deployed|warning: deploying) ([0-9a-fA-F]{7,64})(?:$| over )"
)
DUMP_RE = re.compile(r"^pre-deploy-(\d{8}T\d{6}Z)-([0-9a-fA-F]{7,64})\.dump$")


def log_lines():
    """The lines of `docker logs --timestamps` as (time, text). A line without Docker's time is not from the
    log, it is Docker saying that it can not go on: (None, text)."""
    for line in io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8", errors="replace", newline="\n"):
        m = PREFIX_RE.match(line.rstrip("\n"))
        yield (parse_ts(m.group(1)), m.group(2)) if m else (None, line)


def short_hash(text):
    return hashlib.sha256(text.encode("utf-8", errors="replace")).hexdigest()[:12]


def load_patterns(path):
    patterns = []
    with open(path, "r", encoding="utf-8") as fh:
        for raw in fh:
            raw = raw.rstrip("\r\n")
            if not raw or raw.startswith("#"):
                continue
            parts = raw.split("\t")
            if len(parts) < 8:
                continue
            pid, cat, field, match_kind, pat, _kind, reason = parts[:7]
            compiled = re.compile(pat) if match_kind == "regex" else None
            patterns.append((pid, cat, field, match_kind, pat, reason, compiled))
    return patterns


def cmd_compared_start(out_dir, day):
    """The start of the earlier day that the containers of this day are compared with."""
    from clean_day_judge import day_before

    before = day_before(out_dir, day)
    print(before.doc["windowStart"] if before else f"{day}T00:00:00Z")


def cmd_reduce(patterns_path, is_api_s, day_start, day_end):
    start, end = parse_ts(day_start), parse_ts(day_end)
    is_api = is_api_s == "1"
    patterns = load_patterns(patterns_path)
    table_refusals = {
        pat
        for (_, cat, field, match_kind, pat, _, _) in patterns
        if cat == "refusal" and field in ("reason", "error") and match_kind == "exact"
    }
    fixed_error_msgs = {
        pat
        for (_, cat, field, match_kind, pat, _, _) in patterns
        if cat == "known_error" and field == "msg" and match_kind == "exact"
    }

    events, gaps, readable, oldest = [], [], True, None
    prev_ts = None
    sent_again = {}
    http_refusals = {"401": 0, "403": 0}

    for ts, body in log_lines():
        if ts is None:
            readable = False
            continue
        oldest = oldest or fmt_ts(ts)
        if not start <= ts < end:
            continue
        obj = None
        stripped = body.strip()
        if stripped.startswith("{"):
            try:
                obj = json.loads(stripped)
            except ValueError:
                # A line that was cut: nobody knows what it said.
                readable = False

        if prev_ts is not None and (ts - prev_ts).total_seconds() > 300:
            gaps.append({"fromTs": fmt_ts(prev_ts), "toTs": fmt_ts(ts), "seconds": int((ts - prev_ts).total_seconds())})
        prev_ts = max(prev_ts or ts, ts)

        msg = str(obj.get("msg", "")) if obj else ""
        reason_val = obj.get("reason") if obj else None
        error_val = obj.get("error") if obj else None

        if is_api and obj and msg == "request completed":
            st = obj.get("status")
            if st in (401, 403, "401", "403"):
                http_refusals[str(st)] += 1
            continue

        ts_out = fmt_ts(ts)
        # A room has one event under way at a time, so its next "took" is about the last one sent again.
        # Of an event that is given up the server logs only every 1st, 2nd, 4th, 8th.
        if msg == "an event has to be sent again":
            sent_again.setdefault(obj.get("room"), []).append(ts_out)
        elif msg == "the API server took an event" and sent_again.get(obj.get("room")):
            sent_again[obj.get("room")].pop()
        if obj and msg in ("join refused", "API call refused"):
            raw_reason = reason_val if isinstance(reason_val, str) else ""
            if raw_reason in table_refusals:
                events.append({"ts": ts_out, "category": "refusal", "reason": raw_reason})
            else:
                events.append({"ts": ts_out, "category": "refusal", "unknownSha256": short_hash(raw_reason)})
            continue
        if obj and msg == "join refused by the engine":
            raw_err = error_val if isinstance(error_val, str) else ""
            if raw_err in table_refusals:
                events.append({"ts": ts_out, "category": "refusal", "reason": raw_err})
            else:
                events.append({"ts": ts_out, "category": "refusal", "unknownSha256": short_hash(raw_err)})
            continue

        matched = False
        for pid, cat, field, match_kind, pat, reason, compiled in patterns:
            if cat in ("refusal", "known_error"):
                continue
            hay = (
                msg
                if field == "msg"
                else (str(reason_val or "") if field == "reason" else (str(error_val or "") if field == "error" else body))
            )
            if (hay == pat) if match_kind == "exact" else bool(compiled.search(hay)):
                events.append({"ts": ts_out, "category": cat, "patternId": pid, "reason": reason})
                matched = True
                break

        if not matched and obj and str(obj.get("level", "")).lower() == "error":
            # Only copy fixed server error msgs listed in the table; hash anything else.
            if msg in fixed_error_msgs:
                events.append({"ts": ts_out, "category": "unknown_error", "msg": msg})
            else:
                events.append({"ts": ts_out, "category": "unknown_error", "unknownSha256": short_hash(msg)})

    events += [{"ts": ts, "category": "unanswered"} for times in sent_again.values() for ts in times]
    logs = {"readable": readable, "oldestTs": oldest, "gaps": gaps, "events": events, "httpRefusals": http_refusals}
    print(json.dumps(logs, sort_keys=True))


def cmd_container(name, image, state_path, digest_path, logs_path, log_rc):
    state = load_json(state_path)
    digests = [d.split("@", 1)[1] for d in load_json(digest_path) or [] if "@sha256:" in d]
    try:
        logs = load_json(logs_path)
    except ValueError:
        logs = {"readable": False, "oldestTs": None, "gaps": [], "events": []}
    logs["readable"] = logs["readable"] and log_rc == "0"
    found = {"name": name, "present": True, "imageDigest": digests[0] if digests else image, "logs": logs}
    print(json.dumps(found | state, sort_keys=True))


def read_deploys(state_dir, backups_dir, journal):
    """Every deploy that is known to have worked, from its dump to its end. One without a known end, such as
    one that failed, is left out, so it explains no restart."""
    ends, waited_in_vain = [], set()
    for line in journal:
        m = DEPLOY_RE.match(line.rstrip("\n"))
        if m:
            at, process, what, sha = m.groups()
            if what == "deployed":
                ends.append((datetime.fromtimestamp(int(at), timezone.utc), sha, process in waited_in_vain))
            else:
                waited_in_vain.add(process)
    # A deploy by hand is not in the journal.
    parts = []
    if os.path.isfile(os.path.join(state_dir, "last-deploy")):
        with open(os.path.join(state_dir, "last-deploy"), "r", encoding="utf-8") as fh:
            parts = fh.readline().split()
    if len(parts) >= 3 and parts[2] == "ok":
        ends.append((parse_ts(parts[0]), parts[1], "media-wait-timeout" in parts))

    dumps = []
    for name in os.listdir(backups_dir) if os.path.isdir(backups_dir) else []:
        m = DUMP_RE.match(name)
        if m:
            at = datetime.strptime(m.group(1), "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
            dumps.append((at, m.group(2)))

    by_start = {}
    for end, sha, waited_too_long in ends:
        start = max((at for at, dumped in dumps if dumped == sha and at <= end), default=None)
        if start:
            by_start[start] = {
                "from": fmt_ts(start), "to": fmt_ts(end), "sha": sha, "mediaWaitTimeout": waited_too_long,
            }
    return [by_start[start] for start in sorted(by_start)]


def cmd_assemble(day, day_start, day_end, collected_at, media_server, logs_whole, day_dir, tmp, state_dir, backups_dir):
    media_dir = os.path.join(tmp, "media")
    media = [load_json(os.path.join(media_dir, name)) for name in sorted(os.listdir(media_dir))]
    api = load_json(os.path.join(tmp, "api.json"))
    for container in [*media, api or {}]:
        if logs_whole != "1" and "logs" in container:
            container["logs"]["readable"] = False

    collection = {
        "schemaVersion": 2,
        "date": day,
        "collectedAt": collected_at,
        "windowStart": day_start,
        "windowEnd": day_end,
        "mediaServer": media_server,
        "mediaContainers": media,
        "apiContainer": api,
        "database": load_json(os.path.join(tmp, "db.json")),
        "deploys": read_deploys(state_dir, backups_dir, sys.stdin),
    }
    # Another run may take the same number at the same time: then this one takes the next.
    print("clean-day-collect: wrote", publish(collection, "day", itertools.count(1), day_dir, tmp))


def main():
    cmd = sys.argv[1]
    if cmd == "reduce":
        cmd_reduce(*sys.argv[2:6])
    elif cmd == "compared-start":
        cmd_compared_start(*sys.argv[2:4])
    elif cmd == "container":
        cmd_container(*sys.argv[2:8])
    elif cmd == "assemble":
        cmd_assemble(*sys.argv[2:12])
    else:
        raise SystemExit(f"unknown subcommand: {cmd}")


if __name__ == "__main__":
    main()
