"""Counts the clean days. Each run starts from nothing and reads the verdicts of all days in the order
of their dates, so a fault that is found late counts on its own day. The result is never read back."""

import os
from datetime import date as Date, timedelta

from clean_day_common import day_names, load_json, numbered_files

WORST_FIRST = ("NOT CLEAN", "CAN NOT BE TOLD", "CLEAN")
MISSED_WITHIN_DAYS = 7


def verdict_of(day_dir):
    """The worst verdict of a day, or None when nobody judged it."""
    verdicts = [load_json(path) for _, path in numbered_files(day_dir, "verdict")]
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
