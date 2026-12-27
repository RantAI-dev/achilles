"""Judges every collection that has no verdict yet, offline, and then counts the clean days."""

import contextlib
import fcntl
import os
import sys
from collections import Counter
from datetime import timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from clean_day_common import STATE_WITHIN, day_names, fmt_ts, load_json, made_in_time, numbered_files, parse_ts, publish
from clean_day_count import count_days, verdict_of, whole_verdict, whole_verdicts

PANIC_EXIT_CODE = 70
CUT_OFF_EXIT_CODE = 3
FIRST_LINE_WITHIN = timedelta(minutes=5)
RECENT_JOIN_SECONDS = 86400
GOING_AWAY_REASON = "the server is going away"


def decide(name, bad, unsure, good):
    status = "not clean" if bad else "can not be told" if unsure else "clean"
    return {"name": name, "status": status, "reason": "; ".join(bad + unsure) or good}


def load_refusal_kinds():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "clean-day-patterns.tsv")
    with open(path, "r", encoding="utf-8") as fh:
        lines = [line.rstrip("\r\n").split("\t") for line in fh if not line.startswith("#")]
    return {parts[4]: parts[5] for parts in lines if len(parts) >= 8 and parts[1] == "refusal"}


def group(items):
    """Events by what is known of them: a fixed text of the server, or a hash. Count and first time."""
    counts, first = Counter(), {}
    for event in items:
        key = event.get("msg") or f"sha256:{event.get('unknownSha256', 'unknown')}"
        counts[key] += 1
        first[key] = min(first.get(key, event["ts"]), event["ts"])
    return ", ".join(f"{key} (count={n}, first={first[key]})" for key, n in sorted(counts.items()))


class Day:
    """One collection, with its times read."""

    def __init__(self, path):
        self.doc = load_json(path)
        self.date = self.doc["date"]
        self.start = parse_ts(self.doc["windowStart"])
        self.end = parse_ts(self.doc["windowEnd"])
        self.media = self.doc["mediaContainers"]
        self.present = [c for c in self.media if c.get("present")]
        self.missing = [f"container missing: {c['name']}" for c in self.media if not c.get("present")]
        self.db = self.doc["database"]
        self.deploys = [
            (parse_ts(d["from"]), parse_ts(d["to"]), d["mediaWaitTimeout"]) for d in self.doc["deploys"]
        ]

    def tells_state(self):
        return parse_ts(self.doc["collectedAt"]) - self.end <= STATE_WITHIN

    def container(self, name):
        return next((c for c in self.present if c["name"] == name), None)

    def deploy_at(self, ts):
        return next((d for d in self.deploys if ts and d[0] <= ts <= d[1]), None)

    def is_new(self, c):
        # Also one made after midnight: whatever ran on the day before it is gone.
        return parse_ts(c["createdAt"]) >= self.start


def day_before(out_dir, date):
    """The first collection of the newest earlier day that tells the state of that day. Restart counts
    and start times also cover the days between."""
    for name in reversed([n for n in day_names(out_dir) if n < date]):
        for _, path in numbered_files(os.path.join(out_dir, name), "day")[:1]:
            day = Day(path)
            if day.tells_state():
                return day
    return None


def digest_key(day):
    if day.missing or not day.tells_state():
        return ""
    return ";".join(f"{c['name']}={c['imageDigest']}" for c in sorted(day.media, key=lambda c: c["name"]))


def restart_by_deploy(day, started, cut_short):
    """What a restart that a deploy explains did to meetings, as (bad, unsure)."""
    epoch = started.timestamp()
    if cut_short or any(e <= epoch for e in day.db.get("openMeetingStartEpochs") or []):
        return "deploy restart cut a running meeting", None
    if not day.db.get("collected"):
        return None, "deploy restart, database not read"
    if any(epoch - RECENT_JOIN_SECONDS <= e <= epoch for e in day.db["sessionJoinEpochs"]):
        return None, "deploy restart, someone joined in the 24h before it"
    return None, None


def restarts(day, before, compared):
    bad, unsure, good = [], list(day.missing), "no restarts"
    for c in day.present:
        name, started = c["name"], parse_ts(c["startedAt"])
        if not c["running"]:
            bad.append(f"{name}: container not running (status={c['status']})")
            continue
        if c["health"] == "unhealthy":
            bad.append(f"{name}: container unhealthy at collection time")
        if c["oomKilled"]:
            bad.append(f"{name}: OOM killed")
        earlier = before.container(name) if before else None
        count, count_before = c["restartCount"], earlier["restartCount"] if earlier else 0
        # Docker counts only what its own restart policy starts again, so a crash and never a deploy.
        if (earlier or day.is_new(c)) and (count > count_before or (day.is_new(c) and count > 0)):
            bad.append(f"{name}: crash restart (count {count_before}->{count})")
        elif not earlier:
            unsure.append(f"{name}: no earlier state to compare")
        elif started < day.start and started == parse_ts(earlier["startedAt"]):
            continue
        elif c["imageDigest"] != earlier["imageDigest"]:
            bad.append(f"{name}: deploy changed bytes, count starts again")
        elif not (deploy := day.deploy_at(started)):
            bad.append(f"{name}: unexplained restart")
        else:
            cut, open_question = restart_by_deploy(day, started, deploy[2])
            bad += [f"{name}: {cut}"] if cut else []
            unsure += [f"{name}: {open_question}"] if open_question else []
            good = "deploy restart with same bytes, nobody joined in the 24h before it"
    return decide("restarts", bad, unsure, f"{good} {compared}")


def state_unknown(why):
    return [decide(name, [], [why], "") for name in ("media server", "same program", "restarts")]


def state_rows(day, before):
    if not day.tells_state():
        return state_unknown(f"first collected at {day.doc['collectedAt']}, which does not tell the state on that day")

    unsure = []
    if day.doc["mediaServer"] != "achilles":
        unsure.append(f"media server is {day.doc['mediaServer'] or 'unknown'}, not achilles")
    if before and before.doc["mediaServer"] != "achilles":
        unsure.append(f"media server changed from {before.doc['mediaServer'] or 'unknown'}")
    for c in day.present:
        if day.is_new(c) and not day.deploy_at(parse_ts(c["startedAt"])):
            unsure.append(f"new media container without a deploy ({c['name']})")
    rows = [decide("media server", [], unsure, "achilles media server")]

    compared = f"(compared with {before.date})" if before else ""
    bad, unsure = [], list(day.missing)
    for c in day.present:
        earlier = before.container(c["name"]) if before else None
        if not earlier:
            unsure.append(f"no earlier digest to compare: {c['name']}")
        elif earlier["imageDigest"] != c["imageDigest"]:
            bad.append(f"other bytes ({c['name']}): count starts again")
    rows.append(decide("same program", bad, unsure, f"same image digests {compared}"))
    return rows + [restarts(day, before, compared)]


def log_holes(day, before, containers):
    """Why the log of these containers does not cover the whole day. Holes between two lines are for people
    to look at: a server writes nothing while nobody meets."""
    holes = []
    for c in containers:
        name, created, oldest = c["name"], parse_ts(c["createdAt"]), parse_ts(c["logs"]["oldestTs"])
        replaced = day.is_new(c) and (created >= day.end or (before and before.container(name)))
        if replaced:
            holes.append(f"the log before {c['createdAt']} went with the old container ({name})")
        if not c["logs"]["readable"]:
            holes.append(f"{name}: logs unreadable")
        elif oldest is None:
            holes.append(f"{name}: no log line kept by docker")
        # A line from the first moment of the day does not show that none before it is lost.
        elif oldest >= (created + FIRST_LINE_WITHIN if day.is_new(c) else day.start):
            holes.append(f"{name}: incomplete log, the oldest line is from {c['logs']['oldestTs']}")
    return holes


def log_rows(day, first, before):
    holes = day.missing + log_holes(day, before, day.present)
    panics, lost, unanswered, unknown = [], [], [], []
    # State.ExitCode is 0 again once the container runs; it is seen only while stopped.
    for c in first.present if first and first.tells_state() else []:
        if c["exitCode"] == PANIC_EXIT_CODE:
            panics.append(f"{c['name']}: panic exit code {PANIC_EXIT_CODE}")
        if c["exitCode"] == CUT_OFF_EXIT_CODE:
            lost.append(f"{c['name']}: shutdown cut-off exit code {CUT_OFF_EXIT_CODE}")

    kinds = load_refusal_kinds()
    expected, faults, strange = 0, Counter(), []
    for c in day.present:
        name, errors = c["name"], []
        for event in c["logs"]["events"]:
            category, reason, at = event["category"], event.get("reason"), parse_ts(event["ts"])
            if category == "panic":
                panics.append(f"{name}: {reason}")
            elif category == "lost_work":
                lost.append(f"{name}: {reason}")
            elif category == "unanswered":
                unanswered.append(f"{name}: an event was sent again at {event['ts']} and never seen taken")
            elif category == "unknown_error":
                errors.append(event)
            elif reason not in kinds:
                strange.append(event)
            elif kinds[reason] == "fault" and not (reason == GOING_AWAY_REASON and (first or day).deploy_at(at)):
                faults[reason] += 1
            else:
                expected += 1
        if errors:
            times = sorted(event["ts"] for event in errors)
            until = fmt_ts(parse_ts(times[-1]) + timedelta(seconds=1))
            unknown.append(
                f"{len(errors)} error line(s) nobody has named, first at {times[0]}: {group(errors)}, "
                f"see them with: docker logs --since {times[0]} --until {until} {name}"
            )

    api = day.doc["apiContainer"] or {}
    api_logs = api.get("logs") or {}
    refused = [f"unknown refusal reason: {group(strange)}"] if strange else []
    refused += holes + (log_holes(day, before, [api]) if api.get("present") else ["API container missing"])
    fault_list = ", ".join(f"{reason} ({n})" for reason, n in sorted(faults.items()))
    http, since = api_logs.get("httpRefusals") or {}, ""
    # Every deploy replaces this container, and these numbers are shown, not judged: the row only says from
    # when they are.
    if before and (before.doc["apiContainer"] or {}).get("present") and api.get("present") and day.is_new(api):
        since = f" since {api['createdAt']}, the log before went with the old container"
    return [
        decide("panics", panics, holes, "no panics"),
        decide("lost work", lost, unanswered + holes,
               "no lost work (the server logs the 1st, 2nd, 4th, 8th loss only)"),
        decide("unknown errors", [], unknown + holes, "no unknown errors"),
        decide("refused access", [f"fault refusal(s): {fault_list}"] if faults else [], refused,
               f"{expected} expected refusal(s), API 401={http.get('401')} 403={http.get('403')}{since}"),
    ]


def meetings_row(db):
    name = "meetings and recordings"
    if not db.get("collected"):
        return decide(name, [], [db.get("reason") or "database not read"], "")
    bad, unsure = [], []
    if db["recordingsFailed"]:
        bad.append(f"{db['recordingsFailed']} recording(s) failed")
    if db["recordingsWithoutFile"]:
        bad.append(f"{db['recordingsWithoutFile']} ready recording(s) have no file")
    if db["recordingsOpenStale"]:
        bad.append(f"{db['recordingsOpenStale']} recording(s) still open over 6 hours")
    if db["recordingsOpen"] > db["recordingsOpenStale"]:
        unsure.append(f"{db['recordingsOpen'] - db['recordingsOpenStale']} recording(s) still open")
    if db["recordingsDeleted"]:
        unsure.append(f"{db['recordingsDeleted']} recording(s) deleted since the day began, one may have failed")
    if not db["meetingsHeld"]:
        unsure.append("no meeting on that day")
    return decide(name, bad, unsure, f"{db['meetingsHeld']} meeting(s), {db['recordingsReady']} recording(s) "
                  f"ready, longest {db['longestDurationSeconds']}s")


def judge(out_dir, date, number):
    """Writes the verdict of one collection."""
    day_dir = os.path.join(out_dir, date)
    collections = numbered_files(day_dir, "day")
    day = Day(dict(collections)[number])
    try:
        before = day_before(out_dir, date)
    except Exception:
        # Not an older day instead: the collector has read the deploys and joins of this day only.
        before = None
    # The state of a container is that of the first collection: a later one shows what happened since. So
    # nothing stands in for a damaged first one, and a later one is judged by its log and database alone.
    first_path = collections[0][1]
    try:
        first = Day(first_path)
        states, digest, in_time = state_rows(first, before), digest_key(first), first.tells_state()
    except Exception as e:
        name = os.path.basename(first_path)
        why = f"{name} can not be read ({type(e).__name__}), and only the first collection tells the state"
        first, states, digest, in_time = None, state_unknown(why), "", made_in_time(first_path, day.end)
    rows = states + log_rows(day, first, before) + [meetings_row(day.db)]
    rows += [decide(name, [], ["not read yet"], "") for name in ("consent", "made meeting")]
    statuses = {r["status"] for r in rows}
    verdict = {
        "date": date,
        "verdict": next((s.upper() for s in ("not clean", "can not be told") if s in statuses), "CLEAN"),
        "seenInTime": in_time,
        "digestKey": digest,
        "meetingsHeld": day.db.get("meetingsHeld", 0),
        "recordingsReady": day.db.get("recordingsReady", 0),
        "rows": rows,
    }
    there = dict(numbered_files(day_dir, "verdict")).get(number)
    if there and not whole_verdict(there):
        os.remove(there)
    publish(verdict, "verdict", [number], day_dir, day_dir)


@contextlib.contextmanager
def one_judge_at_a_time(out_dir):
    """Between the look at a damaged verdict and its removal nobody else may put a whole one there."""
    fd = os.open(out_dir, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def judge_all(out_dir):
    """Also a collection of an earlier run that was stopped before its verdict, or whose verdict is damaged:
    only it may show a fault."""
    for date in day_names(out_dir):
        day_dir = os.path.join(out_dir, date)
        judged = whole_verdicts(day_dir)
        for number, path in numbered_files(day_dir, "day"):
            if number not in judged:
                try:
                    judge(out_dir, date, number)
                except Exception as e:
                    print(f"achilles-staging: {path} can not be judged: {type(e).__name__}", file=sys.stderr)


def main():
    out_dir, date = sys.argv[1:]
    with one_judge_at_a_time(out_dir):
        judge_all(out_dir)
    day_dir = os.path.join(out_dir, date)
    worst, count = verdict_of(day_dir) if os.path.isdir(day_dir) else None, count_days(out_dir)
    if not worst:
        raise SystemExit(f"achilles-staging: no day-<n>.json in {day_dir}")
    open_rows = [f"{r['name']}: {r['reason']}" for r in worst["rows"] if r["status"] != "clean"]
    print(f"{date} {worst['verdict']} ({'; '.join(open_rows) or 'all rows clean'})")
    print(
        f"count: {len(count['cleanDays'])} clean day(s) [{', '.join(count['cleanDays'])}], "
        f"{count['daysFromFirstToLast']} day(s) from the first to the last, "
        f"{len(count['canNotBeTold'])} can not be told [{', '.join(count['canNotBeTold'])}], "
        f"{len(count['missed'])} not collected in time [{', '.join(count['missed'])}], "
        f"{count['meetings']} meeting(s), {count['recordings']} recording(s)"
    )


if __name__ == "__main__":
    main()
