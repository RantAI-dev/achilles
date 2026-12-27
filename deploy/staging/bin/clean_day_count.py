"""Counts the clean days. Each run starts from nothing and reads the verdicts of all days in the order
of their dates, so a fault that is found late counts on its own day. The result is never read back."""

import os
from datetime import date as Date, timedelta

from clean_day_common import day_names, load_json, made_in_time, numbered_files, parse_ts

WORST_FIRST = ("NOT CLEAN", "CAN NOT BE TOLD", "CLEAN")
MISSED_WITHIN_DAYS = 7


def whole_verdict(path):
    """What a verdict file says, or None when it is damaged: cut, empty, or JSON that is no verdict."""
    try:
        found = load_json(path)
        whole = (
            found["verdict"] in WORST_FIRST
            and isinstance(found["seenInTime"], bool)
            and isinstance(found["digestKey"], str)
            and all(isinstance(found[key], int) for key in ("meetingsHeld", "recordingsReady"))
            and all(isinstance(row[key], str) for row in found["rows"] for key in ("name", "status", "reason"))
        )
    except (ValueError, KeyError, TypeError):
        return None
    return found if whole else None


def whole_verdicts(day_dir):
    """The verdicts of a day by number. A collection whose verdict is damaged counts as not judged."""
    found = {number: whole_verdict(path) for number, path in numbered_files(day_dir, "verdict")}
    return {number: verdict for number, verdict in found.items() if verdict}


def verdict_of(day_dir):
    """The worst verdict of a day, or None when nobody collected it. A collection that could not be judged
    counts as one that can not be told."""
    judged = whole_verdicts(day_dir)
    verdicts = list(judged.values())
    # A damaged verdict whose collection is gone still says that there was one.
    files = dict(numbered_files(day_dir, "verdict")) | dict(numbered_files(day_dir, "day"))
    unjudged = [os.path.basename(files[number]) for number in sorted(files) if number not in judged]
    if unjudged:
        end = parse_ts(f"{os.path.basename(day_dir)}T00:00:00Z") + timedelta(days=1)
        reason = f"{', '.join(unjudged)} can not be judged"
        rows = [{"name": "judge", "status": "can not be told", "reason": reason}]
        verdicts.append({"verdict": "CAN NOT BE TOLD", "rows": rows, "digestKey": "", "meetingsHeld": 0, "recordingsReady": 0,
                         "seenInTime": made_in_time(files[min(files)], end)})
    if not verdicts:
        return None
    # The first one knows best what only the first collection tells: that can be damaged by now.
    first = {key: verdicts[0][key] for key in ("seenInTime", "digestKey")}
    return min(verdicts, key=lambda v: WORST_FIRST.index(v["verdict"])) | first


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
