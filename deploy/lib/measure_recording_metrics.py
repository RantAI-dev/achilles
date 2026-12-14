#!/usr/bin/env python3
"""Metrics parsing, MP4 analysis, and Markdown reporting for measure-recording.sh."""

from __future__ import annotations

import json
import math
import os
import re
import struct
import subprocess
from pathlib import Path
from typing import Any


def read_host_swap() -> dict[str, int]:
    """Read host swap pages (pswpin+pswpout) and swap used KiB from /proc."""
    vmstat: dict[str, int] = {}
    with open("/proc/vmstat", "r", encoding="utf-8") as fh:
        for line in fh:
            parts = line.strip().split()
            if len(parts) >= 2:
                try:
                    vmstat[parts[0]] = int(parts[1])
                except ValueError:
                    pass
    swap_total_kb = 0
    swap_free_kb = 0
    with open("/proc/meminfo", "r", encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("SwapTotal:"):
                swap_total_kb = int(line.split()[1])
            elif line.startswith("SwapFree:"):
                swap_free_kb = int(line.split()[1])
    return {
        "swap_pages": vmstat.get("pswpin", 0) + vmstat.get("pswpout", 0),
        "swap_used_kb": max(0, swap_total_kb - swap_free_kb),
    }


def parse_prometheus_metrics(text: str) -> dict[str, Any]:
    """Compute p95 jitter (ms) from livekit_jitter_us_bucket and server packet loss %."""
    jitter_buckets: dict[float, float] = {}
    jitter_inf = 0.0
    loss_total = 0.0
    pkt_total = 0.0
    has_loss_total = False
    loss_pct_sum = 0.0
    loss_pct_count = 0.0

    bucket_re = re.compile(r'^livekit_jitter_us_bucket\{[^}]*le="([^"]+)"[^}]*\}\s+([0-9eE.+\-]+)')
    metric_re = re.compile(r'^([a-zA-Z0-9_:]+)(?:\{[^}]*\})?\s+([0-9eE.+\-]+)')

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        bm = bucket_re.match(line)
        if bm:
            le_str, val = bm.group(1), float(bm.group(2))
            if le_str == "+Inf":
                jitter_inf += val
            else:
                le = float(le_str)
                jitter_buckets[le] = jitter_buckets.get(le, 0.0) + val
            continue
        mm = metric_re.match(line)
        if not mm:
            continue
        name, val = mm.group(1), float(mm.group(2))
        if name == "livekit_packet_loss_total":
            loss_total += val
            has_loss_total = True
        elif name == "livekit_packet_total":
            pkt_total += val
        elif name == "livekit_packet_loss_percent_sum":
            loss_pct_sum += val
        elif name == "livekit_packet_loss_percent_count":
            loss_pct_count += val

    p95_jitter_ms: float | None = None
    if jitter_buckets and jitter_inf > 0:
        sorted_b = sorted(jitter_buckets.items(), key=lambda x: x[0])
        rank = 0.95 * jitter_inf
        prev_le, prev_c = 0.0, 0.0
        for le, count in sorted_b:
            if count >= rank:
                val_us = le if count == prev_c else prev_le + (le - prev_le) * (rank - prev_c) / (count - prev_c)
                p95_jitter_ms = val_us / 1000.0
                break
            prev_le, prev_c = le, count
        if p95_jitter_ms is None:
            p95_jitter_ms = sorted_b[-1][0] / 1000.0

    server_loss_pct: float | None = None
    if has_loss_total and pkt_total > 0:
        server_loss_pct = (loss_total / pkt_total) * 100.0
    elif loss_pct_count > 0:
        server_loss_pct = loss_pct_sum / loss_pct_count

    return {"p95_jitter_ms": p95_jitter_ms, "server_loss_pct": server_loss_pct}


def parse_loadtest_output(text: str) -> dict[str, Any]:
    """Parse lk perf load-test stdout to extract subscriber packet loss % and counts."""
    total_re = re.compile(r"│\s*Total\s*│[^│]*│[^│]*│\s*(\d+)\s*\(([0-9]+(?:\.[0-9]+)?)%\)")
    sub_re = re.compile(r"│\s*Sub\s+\d+\s*│[^│]*│[^│]*│\s*(\d+)\s*\(([0-9]+(?:\.[0-9]+)?)%\)")
    track_re = re.compile(
        r"│\s*(?:Sub\s+\d+)?\s*│\s*TR_[^│]*│\s*(?:audio|video)\s*│\s*(\d+)\s*│[^│]*│\s*(\d+)\s*\(([0-9]+(?:\.[0-9]+)?)%\)"
    )

    total_lost = 0
    total_pkts = 0
    for tm in track_re.finditer(text):
        total_pkts += int(tm.group(1))
        total_lost += int(tm.group(2))

    m_total = total_re.search(text)
    if m_total:
        lost = int(m_total.group(1))
        pct = float(m_total.group(2))
        if total_pkts > 0 and lost > 0:
            pct = max(pct, (lost / (total_pkts + lost)) * 100.0)
        return {"loss_pct": pct, "lost_packets": lost, "received_packets": total_pkts}

    sub_matches = list(sub_re.finditer(text))
    if sub_matches:
        pcts = [float(m.group(2)) for m in sub_matches]
        lost = sum(int(m.group(1)) for m in sub_matches)
        return {"loss_pct": max(pcts), "lost_packets": lost, "received_packets": total_pkts}

    return {"loss_pct": None, "lost_packets": 0, "received_packets": total_pkts}


def check_mp4_faststart(path: str) -> dict[str, Any]:
    """Inspect top-level MP4 boxes to confirm moov appears before mdat."""
    boxes: list[str] = []
    size = os.path.getsize(path)
    with open(path, "rb") as fh:
        offset = 0
        while offset + 8 <= size:
            fh.seek(offset)
            hdr = fh.read(8)
            if len(hdr) < 8:
                break
            box_size, box_type_b = struct.unpack(">I4s", hdr)
            boxes.append(box_type_b.decode("ascii", errors="replace"))
            if box_size == 1:
                ext = fh.read(8)
                if len(ext) < 8:
                    break
                box_size = struct.unpack(">Q", ext)[0]
            elif box_size == 0:
                break
            if box_size < 8:
                break
            offset += box_size
    faststart = "moov" in boxes and "mdat" in boxes and boxes.index("moov") < boxes.index("mdat")
    return {"boxes": boxes, "faststart": faststart}


def compute_dropped_frames(pts_list: list[float], expected_fps: float) -> dict[str, Any]:
    """Compute dropped frame count and percentage from video frame PTS gaps (> 1.5 / fps).

    A recording with no video frames is 100% dropped, never 0%, so an empty MP4 cannot pass.
    """
    if not pts_list:
        return {"actual_frames": 0, "dropped_frames": 0, "dropped_pct": 100.0}
    if expected_fps <= 0:
        raise ValueError(f"expected_fps must be positive, got {expected_fps}")
    pts = sorted(pts_list)
    dt_expected = 1.0 / expected_fps
    threshold = 1.5 * dt_expected
    dropped = 0
    for i in range(1, len(pts)):
        gap = pts[i] - pts[i - 1]
        if gap > threshold:
            dropped += max(1, round(gap / dt_expected) - 1)
    total_expected = len(pts) + dropped
    pct = (dropped / total_expected) * 100.0
    return {"actual_frames": len(pts), "dropped_frames": dropped, "dropped_pct": pct}


def parse_silencedetect(output: str) -> dict[str, Any]:
    """Parse ffmpeg silencedetect output for gaps >= 100ms."""
    durs = [float(m.group(1)) for m in re.finditer(r"silence_duration:\s*([0-9]+(?:\.[0-9]+)?)", output)]
    return {"gap_count": len(durs), "max_gap_ms": max(durs) * 1000.0 if durs else 0.0}


def compute_audio_timestamp_gaps(
    audio_packets: list[tuple[float, float]],
    video_start_s: float,
    video_end_s: float,
    min_gap_s: float = 0.1,
) -> dict[str, Any]:
    """Count leading, internal, and trailing audio PTS gaps of at least min_gap_s.

    silencedetect only sees silent samples, so missing audio packets (audio that
    starts late, ends early, or has a hole) must be counted from packet timestamps.
    An empty packet list returns no gaps here; the caller reports it as an error.
    """
    if not audio_packets:
        return {"gap_count": 0, "max_gap_ms": 0.0, "gaps_s": []}
    packets = sorted((float(pts), float(dur)) for pts, dur in audio_packets)
    gaps_s: list[float] = []
    leading = packets[0][0] - video_start_s
    if leading >= min_gap_s:
        gaps_s.append(leading)
    for (prev_pts, prev_dur), (next_pts, _next_dur) in zip(packets, packets[1:]):
        gap = next_pts - (prev_pts + prev_dur)
        if gap >= min_gap_s:
            gaps_s.append(gap)
    last_pts, last_dur = packets[-1]
    trailing = video_end_s - (last_pts + last_dur)
    if trailing >= min_gap_s:
        gaps_s.append(trailing)
    return {
        "gap_count": len(gaps_s),
        "max_gap_ms": max(gaps_s) * 1000.0 if gaps_s else 0.0,
        "gaps_s": gaps_s,
    }


def analyze_mp4_file(mp4: str, fps: float) -> dict[str, Any]:
    """Run ffprobe + ffmpeg silencedetect + atom order check on a recorded MP4."""
    probe_fmt = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration,size,bit_rate", "-of", "json", mp4],
        capture_output=True, text=True, check=True,
    )
    fmt = json.loads(probe_fmt.stdout).get("format", {})
    duration_s = float(fmt.get("duration") or 0.0)
    size_bytes = int(fmt.get("size") or os.path.getsize(mp4))
    bitrate_kbps = float(fmt.get("bit_rate") or 0.0) / 1000.0

    probe_pts = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time", "-of", "csv=p=0", mp4],
        capture_output=True, text=True, check=True,
    )
    pts_list: list[float] = []
    for line in probe_pts.stdout.splitlines():
        s = line.strip().rstrip(",")
        if s and s != "N/A":
            try:
                pts_list.append(float(s))
            except ValueError:
                pass
    drop_stats = compute_dropped_frames(pts_list, fps)

    audio_probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type", "-of", "csv=p=0", mp4],
        capture_output=True, text=True, check=False,
    )
    has_audio = audio_probe.returncode == 0 and any(line.strip() for line in audio_probe.stdout.splitlines())

    audio_pkt_proc = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", mp4],
        capture_output=True, text=True, check=False,
    )
    audio_packets: list[tuple[float, float]] = []
    if audio_pkt_proc.returncode == 0:
        for line in audio_pkt_proc.stdout.splitlines():
            fields = [f.strip() for f in line.strip().split(",") if f.strip()]
            if len(fields) < 2 or fields[0] == "N/A" or fields[1] == "N/A":
                continue
            try:
                audio_packets.append((float(fields[0]), float(fields[1])))
            except ValueError:
                continue
    if pts_list:
        video_start_s = min(pts_list)
        video_end_s = max(pts_list)
    else:
        video_start_s = 0.0
        video_end_s = duration_s

    sil_proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", mp4, "-af", "silencedetect=noise=-40dB:d=0.1", "-f", "null", "-"],
        capture_output=True, text=True, check=False,
    )
    # No audio stream/packets, or a failed silencedetect, is not "0 gaps": it must fail, never pass.
    audio_error: str | None = None
    audio_gap_count: int | None = None
    audio_max_gap_ms: float | None = None
    if not has_audio:
        audio_error = "no audio stream"
    elif not audio_packets:
        audio_error = "no audio packets"
    elif sil_proc.returncode != 0:
        audio_error = "silencedetect failed"
    else:
        silence = parse_silencedetect(sil_proc.stderr + "\n" + sil_proc.stdout)
        ts_gaps = compute_audio_timestamp_gaps(audio_packets, video_start_s, video_end_s)
        audio_gap_count = silence["gap_count"] + ts_gaps["gap_count"]
        audio_max_gap_ms = max(silence["max_gap_ms"], ts_gaps["max_gap_ms"])
    atoms = check_mp4_faststart(mp4)

    return {
        "size_mb": size_bytes / (1024.0 * 1024.0),
        "duration_s": duration_s,
        "bitrate_kbps": bitrate_kbps,
        "actual_frames": drop_stats["actual_frames"],
        "dropped_frames": drop_stats["dropped_frames"],
        "dropped_pct": drop_stats["dropped_pct"],
        "audio_gap_count": audio_gap_count,
        "audio_max_gap_ms": audio_max_gap_ms,
        "audio_error": audio_error,
        "faststart": atoms["faststart"],
        "boxes": atoms["boxes"],
    }


def percentile(values: list[float], pct: float) -> float | None:
    """Linear-interpolated percentile over a list of floats."""
    if not values:
        return None
    s = sorted(values)
    idx = (len(s) - 1) * (pct / 100.0)
    lo, hi = math.floor(idx), math.ceil(idx)
    if lo == hi:
        return s[lo]
    return s[lo] + (s[hi] - s[lo]) * (idx - lo)


def summarize_samples(samples_path: str, swap_baseline: dict[str, int], limits_mb: dict[str, int]) -> dict[str, Any]:
    """Aggregate 5-second container & host swap samples into peak memory, CPU %, throttling, and swap delta."""
    lines = Path(samples_path).read_text(encoding="utf-8").splitlines() if samples_path and os.path.exists(samples_path) else []
    samples = [json.loads(line) for line in lines if line.strip()]
    if not samples:
        # No samples were collected (e.g. target mode): swap was not measured, not zero.
        return {
            "peak_stack_gb": 0.0,
            "stack_swap_peak_mb": None,
            "swap_used_delta_mb": None,
            "swap_pages_delta": None,
            "containers": {},
        }
    peak_stack_bytes = 0
    peak_stack_swap_bytes = 0
    has_cgroup_swap = False
    max_swap_used_kb = swap_baseline.get("swap_used_kb", 0)
    last_swap_pages = swap_baseline.get("swap_pages", 0)
    per_ctr: dict[str, dict[str, Any]] = {}

    prev_ts: float | None = None
    prev_usage: dict[str, int] = {}
    first_throt: dict[str, tuple[int, int]] = {}
    last_throt: dict[str, tuple[int, int]] = {}

    for s in samples:
        ts = float(s.get("ts", 0.0))
        hs = s.get("host_swap", {})
        max_swap_used_kb = max(max_swap_used_kb, int(hs.get("swap_used_kb", 0)))
        last_swap_pages = max(last_swap_pages, int(hs.get("swap_pages", 0)))
        stack_sum = 0
        stack_swap_sum = 0
        for name, c in s.get("containers", {}).items():
            mem_b = int(c.get("mem_bytes", 0))
            stack_sum += mem_b
            if "swap_bytes" in c:
                has_cgroup_swap = True
                stack_swap_sum += int(c.get("swap_bytes", 0))
            rec = per_ctr.setdefault(name, {
                "peak_mem_bytes": 0, "cpu_samples": [], "limit_mb": limits_mb.get(name, 0),
                "throttled_periods": 0, "throttled_ms": 0.0,
            })
            rec["peak_mem_bytes"] = max(rec["peak_mem_bytes"], mem_b)
            if "usage_usec" in c:
                u = int(c["usage_usec"])
                nr_t, t_us = int(c.get("nr_throttled", 0)), int(c.get("throttled_usec", 0))
                if name not in first_throt:
                    first_throt[name] = (nr_t, t_us)
                last_throt[name] = (nr_t, t_us)
                if prev_ts is not None and name in prev_usage and ts > prev_ts:
                    rec["cpu_samples"].append(max(0.0, ((u - prev_usage[name]) / ((ts - prev_ts) * 1_000_000.0)) * 100.0))
                prev_usage[name] = u
            elif "cpu_pct" in c:
                rec["cpu_samples"].append(float(c["cpu_pct"]))
        peak_stack_bytes = max(peak_stack_bytes, stack_sum)
        peak_stack_swap_bytes = max(peak_stack_swap_bytes, stack_swap_sum)
        prev_ts = ts

    for name, rec in per_ctr.items():
        if name in first_throt and name in last_throt:
            rec["throttled_periods"] = max(0, last_throt[name][0] - first_throt[name][0])
            rec["throttled_ms"] = max(0, last_throt[name][1] - first_throt[name][1]) / 1000.0
        samples_cpu = rec.pop("cpu_samples")
        rec["avg_cpu_pct"] = (sum(samples_cpu) / len(samples_cpu)) if samples_cpu else 0.0
        rec["peak_cpu_pct"] = max(samples_cpu) if samples_cpu else 0.0

    return {
        "peak_stack_gb": peak_stack_bytes / (1024.0**3),
        "stack_swap_peak_mb": (peak_stack_swap_bytes / (1024.0**2)) if has_cgroup_swap else None,
        "swap_used_delta_mb": max(0.0, (max_swap_used_kb - swap_baseline.get("swap_used_kb", 0)) / 1024.0),
        "swap_pages_delta": max(0, last_swap_pages - swap_baseline.get("swap_pages", 0)),
        "containers": per_ctr,
    }


REQUIRED_CRITERIA = (
    "packet_loss",
    "p95_jitter",
    "dropped_frames",
    "audio_gaps",
    "api_p99",
    "peak_stack_memory",
    "swap_delta",
    "range_206",
)


def evaluate_criteria(data: dict[str, Any]) -> dict[str, bool | None]:
    """Return True (pass), False (fail) or None (not measured) for each required criterion."""
    pkt_loss = data.get("packet_loss_pct")
    jitter_ms = data.get("p95_jitter_ms")
    drop_pct = data.get("dropped_pct")
    audio_gaps = data.get("audio_gap_count")
    audio_error = data.get("audio_error")
    api_p99 = data.get("api_p99_ms")
    api_errors = int(data.get("api_errors") or 0)
    peak_mem_gb = data.get("peak_stack_gb")
    swap_pages = data.get("swap_pages_delta")
    swap_mb = data.get("swap_used_delta_mb")
    stack_swap_mb = data.get("stack_swap_peak_mb")
    range_206 = data.get("range_206")

    if api_errors > 0:
        api_pass: bool | None = False
    elif api_p99 is None:
        api_pass = None
    else:
        api_pass = api_p99 <= 250.0

    # An audio error (no stream / silencedetect failed) fails; None without an error is unmeasured.
    audio_pass: bool | None = False if audio_error else (None if audio_gaps is None else audio_gaps == 0)

    # With cgroup swap data the stack's own swap decides; host-wide page counters alone do not.
    swap_pass: bool | None
    if stack_swap_mb is None and (swap_mb is None or swap_pages is None):
        swap_pass = None
    elif swap_mb is None:
        swap_pass = None
    elif stack_swap_mb is not None:
        swap_pass = stack_swap_mb == 0.0 and swap_mb <= 0.0
    else:
        swap_pass = swap_pages == 0 and swap_mb <= 0.0

    return {
        "packet_loss": None if pkt_loss is None else pkt_loss <= 1.0,
        "p95_jitter": None if jitter_ms is None else jitter_ms <= 30.0,
        "dropped_frames": None if drop_pct is None else drop_pct <= 2.0,
        "audio_gaps": audio_pass,
        "api_p99": api_pass,
        "peak_stack_memory": None if peak_mem_gb is None else peak_mem_gb < 6.5,
        "swap_delta": swap_pass,
        "range_206": None if range_206 is None else bool(range_206),
    }


def missing_criteria(data: dict[str, Any]) -> list[str]:
    """Names of the required criteria whose metric was not measured."""
    return [name for name, value in evaluate_criteria(data).items() if value is None]


def verdict_for(criteria: dict[str, bool | None], backup_ok: bool | None) -> str:
    """PASS only when every required criterion is measured and True; a failed backup is FAIL."""
    if backup_ok is False or any(value is False for value in criteria.values()):
        return "FAIL"
    if any(value is None for value in criteria.values()):
        return "INCOMPLETE"
    return "PASS"


def render_report(data: dict[str, Any]) -> tuple[str, str]:
    """Render the Markdown summary and container tables. Returns (markdown, verdict)."""
    crit = evaluate_criteria(data)
    backup_ok = data.get("backup_ok")
    pkt_loss = data.get("packet_loss_pct")
    jitter_ms = data.get("p95_jitter_ms")
    drop_pct = data.get("dropped_pct")
    audio_gaps = data.get("audio_gap_count")
    audio_error = data.get("audio_error")
    api_p99 = data.get("api_p99_ms")
    api_errors = int(data.get("api_errors") or 0)
    peak_mem_gb = data.get("peak_stack_gb")
    swap_pages = data.get("swap_pages_delta")
    swap_mb = data.get("swap_used_delta_mb")
    stack_swap_mb = data.get("stack_swap_peak_mb")
    range_206 = data.get("range_206")
    faststart = bool(data.get("faststart", False))

    def pf(cond: bool | None) -> str:
        return "N/A" if cond is None else ("PASS" if cond else "FAIL")

    pages_txt = "n/a" if swap_pages is None else str(swap_pages)
    if swap_mb is None or (stack_swap_mb is None and swap_pages is None):
        swp_label = "N/A"
    elif stack_swap_mb is not None:
        swp_label = f"stack {stack_swap_mb:.1f} MiB (host +{swap_mb:.1f} MiB, {pages_txt} pages)"
    else:
        swp_label = f"{swap_mb:.1f} MiB ({pages_txt} pages)"

    if audio_error:
        audio_txt = f"error: {audio_error}"
    elif audio_gaps is not None:
        audio_txt = f"{audio_gaps} (max {(data.get('audio_max_gap_ms') or 0.0):.0f} ms)"
    else:
        audio_txt = "N/A"

    api_txt = (
        f"{api_p99:.1f} ms (p50 {data.get('api_p50_ms', 0.0):.1f} / p95 {data.get('api_p95_ms', 0.0):.1f})"
        if api_p99 is not None else "N/A"
    )
    if api_errors > 0:
        api_txt += f" (errors: {api_errors})"
    r206_txt = "N/A" if range_206 is None else ("yes" if range_206 else "no")

    rows = [
        ("Packet loss", f"{pkt_loss:.2f}% (sub: {data.get('sub_loss_str', 'n/a')}, srv: {data.get('srv_loss_str', 'n/a')})" if pkt_loss is not None else "N/A", "<= 1.0%", pf(crit["packet_loss"])),
        ("p95 jitter", f"{jitter_ms:.2f} ms" if jitter_ms is not None else "N/A", "<= 30 ms", pf(crit["p95_jitter"])),
        ("Dropped frames", f"{drop_pct:.2f}% ({data.get('dropped_frames', 0)}/{data.get('actual_frames', 0)})" if drop_pct is not None else "N/A", "<= 2.0%", pf(crit["dropped_frames"])),
        ("Audio gaps (>=100ms)", audio_txt, "0", pf(crit["audio_gaps"])),
        ("API p99", api_txt, "<= 250 ms, 0 errors", pf(crit["api_p99"])),
        ("Peak stack memory", f"{peak_mem_gb:.2f} GB (cap {data.get('stack_mem_gb', 8)} GB)" if peak_mem_gb is not None else "N/A", "< 6.5 GB", pf(crit["peak_stack_memory"])),
        ("Swap delta", swp_label, "0", pf(crit["swap_delta"])),
        ("MP4 size & bitrate", f"{data.get('size_mb', 0.0):.2f} MB / {data.get('bitrate_kbps', 0.0):.0f} kbps ({data.get('duration_s', 0.0):.1f}s)", "info", "INFO"),
        ("Stop+upload / hash+backup time", f"stop+upload {data.get('stop_upload_s', 0.0):.1f}s / hash {data.get('hash_s', 0.0):.1f}s / backup {data.get('backup_s', 0.0):.1f}s ({'ok' if backup_ok else 'skipped' if backup_ok is None else 'FAIL'})", "info", "INFO" if backup_ok in (True, None) else "FAIL"),
        ("Range 206 / faststart", f"HTTP 206={r206_txt} / moov-first={'yes' if faststart else 'no'}", "206=yes (faststart info)", pf(crit["range_206"])),
    ]

    lines = ["| Metric | Measured | Limit | Status |", "|---|---|---|---|"]
    for m, val, lim, st in rows:
        lines.append(f"| {m} | {val} | {lim} | {st} |")

    ctrs = data.get("containers") or {}
    if ctrs:
        lines.extend(["", "| Container | Peak Mem (MiB) | Limit (MiB) | Avg CPU % | Peak CPU % | Throttled Periods | Throttled Time (ms) |", "|---|---|---|---|---|---|---|"])
        tot_mem = tot_avg = tot_peak = tot_tms = 0.0
        tot_lim = tot_tp = 0
        for name in sorted(ctrs):
            c = ctrs[name]
            pm, lm = c.get("peak_mem_bytes", 0) / (1024.0 * 1024.0), c.get("limit_mb", 0)
            ac, pc = c.get("avg_cpu_pct", 0.0), c.get("peak_cpu_pct", 0.0)
            tp, tms = c.get("throttled_periods", 0), c.get("throttled_ms", 0.0)
            tot_mem += pm; tot_lim += lm; tot_avg += ac; tot_peak += pc; tot_tp += tp; tot_tms += tms
            lines.append(f"| {name} | {pm:.1f} | {lm} | {ac:.1f}% | {pc:.1f}% | {tp} | {tms:.1f} |")
        lines.append(f"| **TOTAL** | **{tot_mem:.1f}** | **{tot_lim}** | **{tot_avg:.1f}%** | **{tot_peak:.1f}%** | **{tot_tp}** | **{tot_tms:.1f}** |")

    return "\n".join(lines), verdict_for(crit, backup_ok)
