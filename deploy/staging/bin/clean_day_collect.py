"""Helper functions for clean-day-collect.sh (log reduction, container JSON, day assembly)."""

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone

PREFIX_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$"
)
SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")
DUMP_RE = re.compile(r"^pre-deploy-(\d{8}T\d{6}Z)-([0-9a-fA-F]{7,64})\.dump$")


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


def fmt_ts(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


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


def cmd_first_ts():
    first = None
    for raw in sys.stdin:
        line = raw.rstrip("\r\n")
        if not line:
            continue
        pm = PREFIX_RE.match(line)
        first = parse_ts(pm.group(1)) if pm else None
        if first is None:
            stripped = line.lstrip()
            if stripped.startswith("{") and stripped.endswith("}"):
                try:
                    first = parse_ts(json.loads(stripped).get("ts"))
                except ValueError:
                    first = None
        break
    print(fmt_ts(first) if first else "")


def cmd_reduce(patterns_path, is_api_s):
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

    events, gaps = [], []
    prev_ts = None
    http_refusals = {"401": 0, "403": 0}

    for raw in sys.stdin:
        line = raw.rstrip("\r\n")
        if not line:
            continue
        docker_ts, body = None, line
        pm = PREFIX_RE.match(line)
        if pm:
            docker_ts, body = parse_ts(pm.group(1)), pm.group(2)

        obj = None
        stripped = body.lstrip()
        if stripped.startswith("{") and stripped.endswith("}"):
            try:
                parsed = json.loads(stripped)
                obj = parsed if isinstance(parsed, dict) else None
            except ValueError:
                obj = None

        ts = (parse_ts(obj.get("ts")) if obj else None) or docker_ts
        if ts is not None:
            if prev_ts is not None:
                gap_sec = int((ts - prev_ts).total_seconds())
                if gap_sec > 300:
                    gaps.append({"fromTs": fmt_ts(prev_ts), "toTs": fmt_ts(ts), "seconds": gap_sec})
            if prev_ts is None or ts > prev_ts:
                prev_ts = ts

        msg = str(obj.get("msg", "")) if obj else ""
        reason_val = obj.get("reason") if obj else None
        error_val = obj.get("error") if obj else None

        if is_api and obj and msg == "request completed":
            st = obj.get("status")
            if st in (401, 403, "401", "403"):
                http_refusals[str(st)] += 1
            continue

        ts_out = fmt_ts(ts) if ts is not None else None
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

    print(json.dumps({"readable": True, "gaps": gaps, "events": events, "httpRefusals": http_refusals}, sort_keys=True))


def cmd_container(name, insp_path, digest_path, logs_path, log_rc, oldest_ts):
    data = json.load(open(insp_path, "r", encoding="utf-8"))
    item = data[0] if isinstance(data, list) and data else data
    state = item.get("State") or {}
    health = ((state.get("Health") or {}).get("Status")) or "none"

    try:
        repo_digests = json.load(open(digest_path, "r", encoding="utf-8"))
        if not isinstance(repo_digests, list):
            repo_digests = []
    except Exception:
        repo_digests = []

    digest = ""
    for d in repo_digests:
        if isinstance(d, str) and "@sha256:" in d:
            digest = d.split("@", 1)[1]
            break
    if not digest:
        digest = item.get("Image") or ""

    if log_rc == "0":
        logs = json.load(open(logs_path, "r", encoding="utf-8"))
        logs["oldestTs"] = oldest_ts or None
    else:
        logs = {"readable": False, "oldestTs": None, "gaps": [], "events": [], "httpRefusals": {"401": 0, "403": 0}}

    print(json.dumps({
        "name": name,
        "present": True,
        "imageDigest": digest,
        "status": state.get("Status") or "unknown",
        "health": health,
        "running": bool(state.get("Running", False)),
        "restartCount": int(item.get("RestartCount") or 0),
        "exitCode": int(state.get("ExitCode") or 0),
        "oomKilled": bool(state.get("OOMKilled", False)),
        "createdAt": item.get("Created") or "",
        "startedAt": state.get("StartedAt") or "",
        "logs": logs,
    }, sort_keys=True))


def read_line(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.readline().strip()
    except OSError:
        return ""


def cmd_assemble(day, day_start, day_end, collected_at, media_server, media_dir, api_path, db_path, state_dir, backups_dir):
    media = [
        json.load(open(os.path.join(media_dir, fn), "r", encoding="utf-8"))
        for fn in sorted(os.listdir(media_dir))
        if fn.endswith(".json")
    ]
    api_obj = json.load(open(api_path, "r", encoding="utf-8"))
    db_obj = json.load(open(db_path, "r", encoding="utf-8"))

    events = []
    last_deploy_by_sha = {}
    last_deploy_raw = read_line(os.path.join(state_dir, "last-deploy"))
    if last_deploy_raw:
        parts = last_deploy_raw.split()
        if len(parts) >= 3 and SHA_RE.match(parts[1]) and parts[0].startswith(day):
            sha, status = parts[1], parts[2]
            timeout = len(parts) >= 4 and parts[3] == "media-wait-timeout"
            last_deploy_by_sha[sha] = (status, timeout)
            events.append({
                "source": "last-deploy",
                "ts": parts[0],
                "sha": sha,
                "status": status,
                "mediaWaitTimeout": timeout,
            })

    if os.path.isdir(backups_dir):
        for fn in sorted(os.listdir(backups_dir)):
            m = DUMP_RE.match(fn)
            if not m:
                continue
            try:
                dt = datetime.strptime(m.group(1), "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
            except ValueError:
                continue
            ts_s = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
            sha = m.group(2)
            if not ts_s.startswith(day):
                continue
            # Do not treat a pre-deploy dump as a successful deploy when last-deploy failed for that sha.
            if sha in last_deploy_by_sha:
                ld_status, ld_timeout = last_deploy_by_sha[sha]
                if ld_status != "ok":
                    continue
                events.append({"source": "pre-deploy-dump", "ts": ts_s, "sha": sha, "status": "ok", "mediaWaitTimeout": ld_timeout})
            else:
                events.append({"source": "pre-deploy-dump", "ts": ts_s, "sha": sha, "status": "ok", "mediaWaitTimeout": False})

    print(json.dumps({
        "schemaVersion": 2,
        "date": day,
        "collectedAt": collected_at,
        "windowStart": day_start,
        "windowEnd": day_end,
        "mediaServer": media_server,
        "mediaContainers": media,
        "apiContainer": api_obj,
        "database": db_obj,
        "deploys": {"events": events},
    }, indent=2, sort_keys=True))


def main():
    cmd = sys.argv[1]
    if cmd == "first-ts":
        cmd_first_ts()
    elif cmd == "reduce":
        cmd_reduce(sys.argv[2], sys.argv[3])
    elif cmd == "container":
        cmd_container(*sys.argv[2:8])
    elif cmd == "assemble":
        cmd_assemble(*sys.argv[2:12])
    else:
        raise SystemExit(f"unknown subcommand: {cmd}")


if __name__ == "__main__":
    main()
