"""What the clean-day programs share: times, and the numbered files of a day."""

import json
import os
import re
from datetime import datetime, timedelta, timezone

# The timer collects 15 minutes after the end of the day. An hour leaves room for a second try by hand.
# A machine that was off at midnight starts its containers anew, and they say nothing about that day.
STATE_WITHIN = timedelta(hours=1)


def parse_ts(s):
    """Docker writes up to nine digits of a second, without the zeros at the end."""
    m = re.match(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$", s or "")
    if not m or s.startswith("0001-01-01"):
        return None
    zone = "+00:00" if m.group(3) == "Z" else m.group(3)
    return datetime.fromisoformat(f"{m.group(1)}.{(m.group(2) or '')[:6].ljust(6, '0')}{zone}")


def fmt_ts(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def load_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def numbered_files(day_dir, kind):
    """The files <kind>-<n>.json of a day as (n, path), the lowest number first."""
    found = []
    for name in os.listdir(day_dir):
        m = re.fullmatch(rf"{kind}-(\d+)\.json", name)
        if m:
            found.append((int(m.group(1)), os.path.join(day_dir, name)))
    return sorted(found)


def day_names(out_dir):
    return sorted(n for n in os.listdir(out_dir) if re.fullmatch(r"\d{4}-\d{2}-\d{2}", n))
