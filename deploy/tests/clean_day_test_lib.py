"""One process that makes, judges and checks days for clean_day_test_lib.sh, because starting Python for
each of them took most of the time of the tests. Reads calls from stdin, each as the number of its
arguments and the arguments, all ended by NUL, and answers each with a line: 0 when it went well."""

import contextlib
import fcntl
import glob
import json
import os
import shutil
import sys
import traceback
from datetime import date, timedelta
from unittest import mock

sys.path.insert(0, sys.argv[1])
import clean_day_judge
from clean_day_count import count_days

# The disk takes most of the time, and the tests only look at when this is called.
os.fsync = lambda fd: None


def merged(base, change):
    both = {**base, **change}
    return {k: merged(base[k], v) if isinstance(v, dict) and isinstance(base.get(k), dict) else v for k, v in both.items()}


def write_day(path, day, container, changes):
    """The collection of a day on which nothing is wrong, with these changes."""
    changes = json.loads(changes)
    after = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
    base = {
        "name": "achilles-staging-media-1", "present": True, "imageDigest": "sha256:1111", "status": "running",
        "health": "healthy", "running": True, "restartCount": 0, "exitCode": 0, "oomKilled": False,
        "createdAt": "2026-12-20T00:00:00Z", "startedAt": "2026-12-20T00:00:00Z",
        "logs": {"readable": True, "oldestTs": "2026-12-20T00:00:05.000Z", "gaps": [], "events": [], "httpRefusals": {}},
    }
    changes["mediaContainers"] = [merged(base, c) for c in changes.get("mediaContainers", [json.loads(container)])]
    doc = {
        "date": day, "collectedAt": f"{after}T00:15:00Z", "windowStart": f"{day}T00:00:00Z", "windowEnd": f"{after}T00:00:00Z",
        "mediaServer": "achilles", "mediaContainers": [], "deploys": [],
        "apiContainer": merged(base, {"name": "achilles-staging-server-1", "logs": {"httpRefusals": {"401": 2, "403": 1}}}),
        "database": {
            "collected": True, "meetingsHeld": 4, "openMeetingStartEpochs": [], "sessionJoinEpochs": [],
            "recordingsStarted": 3, "recordingsReady": 3, "recordingsFailed": 0, "recordingsOpen": 0,
            "recordingsOpenStale": 0, "recordingsWithoutFile": 0, "recordingsDeleted": 0, "longestDurationSeconds": 1800,
        },
    }
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(merged(doc, changes), fh, indent=2)


def judge(out_dir, day, line, err):
    """What `clean_day_judge.py <out_dir> <day>` does, with its output in two files."""
    with open(line, "w") as out, open(err, "w") as errors, contextlib.redirect_stdout(out), contextlib.redirect_stderr(errors):
        with mock.patch.object(sys, "argv", ["clean_day_judge.py", out_dir, day]):
            try:
                clean_day_judge.main()
            except BaseException:
                traceback.print_exc()
                raise


def judge_cut(out_dir, step):
    """A run that is stopped at this step: os.link gives the verdict its name, os.remove takes the other one away."""
    with mock.patch(step, side_effect=KeyboardInterrupt):
        try:
            clean_day_judge.judge_all(out_dir)
        except KeyboardInterrupt:
            return
    raise AssertionError("the run was not stopped")


def judge_publishing(out_dir, day, line, err, other):
    """A run that looks at how each verdict gets its name: all of it is on the disk by then, and no other judge
    can run. With <other>, another program has put a copy of that file there just before."""
    link, fsync, on_disk, wrong = os.link, os.fsync, [], []

    def fsync_seen(fd):
        fsync(fd)
        on_disk.append(os.fstat(fd).st_size)

    def link_seen(source, name):
        if on_disk[-1:] != [os.stat(source).st_size]:
            wrong.append(f"{name} was not on the disk")
        fd = os.open(out_dir, os.O_RDONLY)
        with contextlib.suppress(BlockingIOError):
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            wrong.append(f"another judge could run beside {name}")
        os.close(fd)
        if other:
            shutil.copy(other, name)
        link(source, name)

    with mock.patch("os.link", link_seen), mock.patch("os.fsync", fsync_seen):
        judge(out_dir, day, line, err)
    assert not wrong, wrong


def newest(day_dir, kind):
    path = max(glob.glob(os.path.join(day_dir, f"{kind}-*.json")), key=lambda p: int(p.rsplit("-", 1)[1][:-5]))
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def row(day_dir, name, status, part):
    found = next(r for r in newest(day_dir, "verdict")["rows"] if r["name"] == name)
    assert found["status"] == status and part in found["reason"], f"got {found}"


def collected(day_dir, assertions):
    d = newest(day_dir, "day")
    exec(assertions, {"d": d, "m": d["mediaContainers"][0]})


def counts(out_dir, days, *wanted):
    got = []
    for line in days.splitlines():
        day, verdict, digest, meetings, recordings = line.split()
        os.makedirs(os.path.join(out_dir, day))
        with open(os.path.join(out_dir, day, "verdict-1.json"), "w") as fh:
            json.dump({"verdict": verdict.replace("_", " "), "seenInTime": True, "digestKey": digest.strip("-"),
                       "meetingsHeld": int(meetings), "recordingsReady": int(recordings), "rows": []}, fh)
        c = count_days(out_dir)
        lengths = [len(c[key]) for key in ("cleanDays", "canNotBeTold", "missed")]
        got.append("/".join(str(n) for n in (*lengths, c["meetings"], c["recordings"])))
    assert got == list(wanted), f"\ngot    {got}\nwanted {list(wanted)}"


def argument():
    read = b""
    while not read.endswith(b"\0"):
        byte = sys.stdin.buffer.read(1)
        if not byte:
            raise SystemExit
        read += byte
    return read[:-1].decode()


CALLS = {f.__name__: f for f in (write_day, judge, judge_cut, judge_publishing, row, collected, counts)}
while True:
    name, *args = [argument() for _ in range(int(argument()))]
    result = 0
    try:
        CALLS[name](*args)
    except BaseException as e:
        result = 1
        if name != "judge":
            print(f"{type(e).__name__}: {e}", file=sys.stderr)
    print(result, flush=True)
