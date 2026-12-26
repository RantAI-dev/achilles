"""Counts the clean days. Each run starts from nothing and reads the verdicts of all days in the order
of their dates, so a fault that is found late counts on its own day. The result is never read back."""

import os
from datetime import date as Date, datetime, timedelta

from clean_day_common import STATE_WITHIN, day_names, load_json, numbered_files, parse_ts

WORST_FIRST = ("NOT CLEAN", "CAN NOT BE TOLD", "CLEAN")
MISSED_WITHIN_DAYS = 7


def verdict_of(day_dir):
    """The worst verdict of a day, or None when nobody collected it. A collection that could not be judged
    counts as one that can not be told, and the time of its file says when it was made."""
    judged = dict(numbered_files(day_dir, "verdict"))
    verdicts = [load_json(path) for path in judged.values()]
    collections = numbered_files(day_dir, "day")
    unjudged = [os.path.basename(path) for number, path in collections if number not in judged]
    if unjudged:
        end = parse_ts(f"{os.path.basename(day_dir)}T00:00:00Z") + timedelta(days=1)
        made = datetime.fromtimestamp(os.path.getmtime(collections[0][1]), end.tzinfo)
        known = verdicts[0] if verdicts else {
            "seenInTime": made - end <= STATE_WITHIN, "digestKey": "", "meetingsHeld": 0, "recordingsReady": 0,
        }
        reason = f"{', '.join(unjudged)} can not be judged"
        rows = [{"name": "judge", "status": "can not be told", "reason": reason}]
        verdicts.append(known | {"verdict": "CAN NOT BE TOLD", "rows": rows})
    return min(verdicts, key=lambda v: WORST_FIRST.index(v["verdict"]), default=None)


def count_days(out_dir):
    """The days since the last thing that starts the count again: a day that is not clean, other bytes, or
    a second missed day inside seven days. A day is missed when nobody collected it in time. Collecting it
    later can not mend that, it can only show that the day was not clean."""
    verdicts = {Date.fromisoformat(name): verdict_of(os.path.join(out_dir, name)) for name in day_names(out_dir)}
    verdicts = {day: verdict for day, verdict in verdicts.items() if verdict}
    clean, not_told, missed, digest = [], [], [], ""
    day = min(verdicts)
    while day <= max(verdicts):
        verdict = verdicts.get(day)
        if verdict is None or not (verdict["seenInTime"] or verdict["verdict"] == "NOT CLEAN"):
            if missed and (day - missed[-1]).days < MISSED_WITHIN_DAYS:
                clean, not_told, missed = [], [], []
            missed.append(day)
        else:
            other_bytes = digest and verdict["digestKey"] and verdict["digestKey"] != digest
            if verdict["verdict"] == "NOT CLEAN" or other_bytes:
                clean, not_told, missed = [], [], []
            digest = verdict["digestKey"] or digest
            if verdict["verdict"] == "CLEAN":
                clean.append(day)
            elif verdict["verdict"] == "CAN NOT BE TOLD":
                not_told.append(day)
        day += timedelta(days=1)

    return {
        "cleanDays": [day.isoformat() for day in clean],
        "daysFromFirstToLast": (clean[-1] - clean[0]).days + 1 if clean else 0,
        "canNotBeTold": [day.isoformat() for day in not_told],
        "missed": [day.isoformat() for day in missed],
        "meetings": sum(verdicts[day]["meetingsHeld"] for day in clean),
        "recordings": sum(verdicts[day]["recordingsReady"] for day in clean),
    }
