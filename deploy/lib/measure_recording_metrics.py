#!/usr/bin/env python3
"""Metrics parsing and Markdown reporting for measure-recording.sh (MP4 analysis lives in measure_recording_media)."""

from __future__ import annotations

import json
import math
import os
import re
from pathlib import Path
from typing import Any

from measure_recording_media import (
    analyze_mp4_file,
    check_mp4_faststart,
    compute_audio_timestamp_gaps,
    compute_dropped_frames,
    nominal_audio_frame_s,
    parse_silencedetect,
)
from measure_recording_memory import oom_criterion, read_host_swap, swap_criterion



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
        return {"loss_pct": pct, "lost_packets": lost, "received_packets": total_pkts, "subscriber_packets": total_pkts, "has_summary": True}

    sub_matches = list(sub_re.finditer(text))
    if sub_matches:
        pcts = [float(m.group(2)) for m in sub_matches]
        lost = sum(int(m.group(1)) for m in sub_matches)
        return {"loss_pct": max(pcts), "lost_packets": lost, "received_packets": total_pkts, "subscriber_packets": total_pkts, "has_summary": True}

    return {"loss_pct": None, "lost_packets": 0, "received_packets": total_pkts, "subscriber_packets": total_pkts, "has_summary": False}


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


def summarize_samples(
    samples_path: str,
    swap_baseline: dict[str, int],
    limits_mb: dict[str, int],
    expected_duration_s: float | None = None,
    sampler_rc: int | None = None,
) -> dict[str, Any]:
    """Aggregate 5-second container & host swap samples into peak memory, CPU %, throttling, and swap delta."""
    lines = Path(samples_path).read_text(encoding="utf-8").splitlines() if samples_path and os.path.exists(samples_path) else []
    samples = [json.loads(line) for line in lines if line.strip()]
    expected = set(limits_mb.keys())
    timestamps = [float(s.get("ts", 0.0)) for s in samples]
    sample_span_s = (max(timestamps) - min(timestamps)) if len(timestamps) >= 2 else 0.0
    if not samples:
        # No samples were collected (e.g. target mode): swap was not measured, not zero.
        return {
            "peak_stack_gb": 0.0,
            "stack_swap_peak_mb": None,
            "stack_swap_by_container": {},
            "stack_swap_max_by_container": {},
            "stack_swap_max_all_zero": False,
            "stack_swap_max_mb": None,
            "stack_oom_by_container": {},
            "container_states_start": {},
            "container_states_final": {},
            "expected_containers": sorted(expected),
            "oom_kills_total": None,
            "restarts_total": None,
            "swap_used_delta_mb": None,
            "swap_pages_delta": None,
            "containers": {},
            "sample_span_s": sample_span_s,
            "present_containers": [],
            "samples_complete": False,
            "sampler_rc": sampler_rc,
        }
    peak_stack_bytes = 0
    swap_by: dict[str, int] = {}
    swap_max_by: dict[str, int] = {}
    oom_by: dict[str, int] = {}
    states_start: dict[str, Any] = {}
    states_final: dict[str, Any] = {}
    have_start = have_final = False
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
        if not have_start and isinstance(s.get("container_states"), dict):
            states_start, have_start = s["container_states"], True
        if s.get("final") is True and isinstance(s.get("container_states"), dict):
            states_final, have_final = s["container_states"], True
        stack_sum = 0
        for name, c in s.get("containers", {}).items():
            mem_b = int(c.get("mem_bytes", 0))
            stack_sum += mem_b
            swap_seen = [int(c[k]) for k in ("swap_peak_bytes", "swap_bytes") if k in c]
            if swap_seen:
                swap_by[name] = max(swap_by.get(name, 0), max(swap_seen))
            if "swap_max_bytes" in c:
                swap_max_by[name] = int(c["swap_max_bytes"])
            if "oom" in c or "oom_kill" in c:
                oom_by[name] = max(oom_by.get(name, 0), int(c.get("oom", 0)) + int(c.get("oom_kill", 0)))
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
        prev_ts = ts

    for name, rec in per_ctr.items():
        if name in first_throt and name in last_throt:
            rec["throttled_periods"] = max(0, last_throt[name][0] - first_throt[name][0])
            rec["throttled_ms"] = max(0, last_throt[name][1] - first_throt[name][1]) / 1000.0
        samples_cpu = rec.pop("cpu_samples")
        rec["avg_cpu_pct"] = (sum(samples_cpu) / len(samples_cpu)) if samples_cpu else 0.0
        rec["peak_cpu_pct"] = max(samples_cpu) if samples_cpu else 0.0

    if any(v > 0 for v in swap_by.values()):
        stack_swap_mb: float | None = sum(swap_by.values()) / (1024.0**2)
    elif expected and expected.issubset(swap_by.keys()):
        stack_swap_mb = 0.0
    else:
        stack_swap_mb = None
    finite_caps = [v for v in swap_max_by.values() if v >= 0]
    restarts = None
    if have_start and have_final:
        restarts = sum(1 for n, st in states_final.items() if n in states_start and st.get("started_at") != states_start[n].get("started_at"))
    # A sampler that missed containers, stopped early, or crashed did not measure the run.
    present = set(per_ctr.keys())
    span_ok = not (expected_duration_s is not None and expected_duration_s >= 15 and expected and sample_span_s < expected_duration_s * 0.70)
    samples_complete = expected.issubset(present) and span_ok and sampler_rc in (None, 0)
    peak_stack_gb: float | None = (peak_stack_bytes / (1024.0**3)) if samples_complete else None
    return {
        "peak_stack_gb": peak_stack_gb,
        "stack_swap_peak_mb": stack_swap_mb,
        "stack_swap_by_container": swap_by,
        "stack_swap_max_by_container": swap_max_by,
        "stack_swap_max_all_zero": bool(expected) and expected.issubset(swap_max_by.keys()) and all(swap_max_by[n] == 0 for n in expected),
        "stack_swap_max_mb": (max(finite_caps) / (1024.0**2)) if finite_caps else None,
        "stack_oom_by_container": oom_by,
        "container_states_start": states_start,
        "container_states_final": states_final,
        "expected_containers": sorted(expected),
        "oom_kills_total": sum(oom_by.values()) if oom_by else None,
        "restarts_total": restarts,
        "swap_used_delta_mb": max(0.0, (max_swap_used_kb - swap_baseline.get("swap_used_kb", 0)) / 1024.0),
        "swap_pages_delta": max(0, last_swap_pages - swap_baseline.get("swap_pages", 0)),
        "containers": per_ctr,
        "sample_span_s": sample_span_s,
        "present_containers": sorted(present),
        "samples_complete": samples_complete,
        "sampler_rc": sampler_rc,
    }


REQUIRED_CRITERIA = (
    "packet_loss",
    "p95_jitter",
    "dropped_frames",
    "audio_gaps",
    "api_p99",
    "peak_stack_memory",
    "swap_delta",
    "stack_oom",
    "range_206",
    "recording_duration",
    "backup",
    "screen_share",
)


def _as_float(value: Any) -> float | None:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _samples_incomplete(data: dict[str, Any]) -> bool:
    """True when sampler evidence is present but incomplete (missing containers, short span, crashed sampler)."""
    if data.get("sampler_rc") not in (None, 0):
        return True
    if data.get("samples_complete") is False:
        return True
    expected = set(data.get("expected_containers") or [])
    present = data.get("present_containers")
    if expected and isinstance(present, (list, tuple, set)) and not expected.issubset(set(present)):
        return True
    expected_dur = _as_float(data.get("expected_duration_s"))
    span = _as_float(data.get("sample_span_s"))
    return bool(expected and expected_dur is not None and expected_dur >= 15 and span is not None and span < expected_dur * 0.70)


def _recording_duration_criterion(data: dict[str, Any]) -> bool | None:
    expected = _as_float(data.get("expected_duration_s"))
    duration_s = _as_float(data.get("duration_s"))
    if expected is None or duration_s is None:
        return None
    min_dur = max(1.0, expected * 0.85) if expected >= 30 else max(1.0, expected * 0.75)
    actual_frames = data.get("actual_frames")
    if actual_frames is not None and int(actual_frames) < 2:
        return False
    video_dur = _as_float(data.get("video_duration_s"))
    audio_dur = _as_float(data.get("audio_duration_s"))
    ok = (
        duration_s >= min_dur
        and (duration_s if video_dur is None else video_dur) >= min_dur
        and (duration_s if audio_dur is None else audio_dur) >= min_dur
    )
    return bool(ok)


def _packet_loss_criterion(data: dict[str, Any], pkt_loss: float | None) -> bool | None:
    if data.get("loadtest_error"):
        return False
    expected_lt = data.get("expected_loadtests")
    if expected_lt is not None:
        # Server loss alone never passes: every expected subscriber summary must be parsed.
        if data.get("parsed_loadtests") != int(expected_lt) or data.get("sub_loss_pct") is None or pkt_loss is None:
            return None
    return None if pkt_loss is None else pkt_loss <= 1.0


def _screen_share_criterion(data: dict[str, Any]) -> bool | None:
    errors = data.get("screen_sharer_errors")
    stream_bytes = data.get("screen_stream_bytes")
    if errors is None or stream_bytes is None:
        return None
    return bool(int(errors) == 0 and int(stream_bytes) > 0) if int(errors) == 0 else False


def evaluate_criteria(data: dict[str, Any]) -> dict[str, bool | None]:
    """Return True (pass), False (fail) or None (not measured) for each required criterion."""
    pkt_loss = _as_float(data.get("packet_loss_pct"))
    jitter_ms = data.get("p95_jitter_ms")
    drop_pct = data.get("dropped_pct")
    audio_gaps = data.get("audio_gap_count")
    audio_error = data.get("audio_error")
    api_p99 = data.get("api_p99_ms")
    api_errors = int(data.get("api_errors") or 0)
    peak_mem_gb = data.get("peak_stack_gb")
    range_206 = data.get("range_206")

    if api_errors > 0:
        api_pass: bool | None = False
    elif api_p99 is None:
        api_pass = None
    else:
        api_pass = api_p99 <= 250.0

    # An audio error (no stream / silencedetect failed) fails; None without an error is unmeasured.
    audio_pass: bool | None = False if audio_error else (None if audio_gaps is None else audio_gaps == 0)

    samples_incomplete = _samples_incomplete(data)
    peak_pass: bool | None = None if peak_mem_gb is None or samples_incomplete else peak_mem_gb < 6.5
    oom_pass = oom_criterion(data)
    if samples_incomplete and oom_pass is True:
        oom_pass = None
    backup_ok = data.get("backup_ok")
    backup_pass: bool | None = True if backup_ok is True else (False if backup_ok is False else None)

    return {
        "packet_loss": _packet_loss_criterion(data, pkt_loss),
        "p95_jitter": None if jitter_ms is None else jitter_ms <= 30.0,
        "dropped_frames": None if drop_pct is None else drop_pct <= 2.0,
        "audio_gaps": audio_pass,
        "api_p99": api_pass,
        "peak_stack_memory": peak_pass,
        "swap_delta": swap_criterion(data),
        "stack_oom": oom_pass,
        "range_206": None if range_206 is None else bool(range_206),
        "recording_duration": _recording_duration_criterion(data),
        "backup": backup_pass,
        "screen_share": _screen_share_criterion(data),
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
    mode = data.get("mode")
    if mode == "local":
        if stack_swap_mb is None:
            swp_label = "N/A"
        elif data.get("stack_swap_max_all_zero"):
            swp_label = f"stack {stack_swap_mb:.1f} MiB (container swap off)"
        else:
            caps = data.get("stack_swap_max_by_container") or {}
            if caps and any(v == -1 for v in caps.values()):
                cap_txt = " (swap cap unlimited)"
            elif caps:
                cap_txt = f" (swap cap {max(caps.values()) / (1024.0**2):.1f} MiB)"
            elif data.get("stack_swap_max_mb") is not None:
                cap_txt = f" (swap cap {float(data['stack_swap_max_mb']):.1f} MiB)"
            else:
                cap_txt = ""
            swp_label = f"stack {stack_swap_mb:.1f} MiB{cap_txt}"
    elif swap_mb is None and stack_swap_mb is None:
        swp_label = "N/A"
    elif stack_swap_mb is not None and swap_mb is not None:
        swp_label = f"stack {stack_swap_mb:.1f} MiB (host +{swap_mb:.1f} MiB, {pages_txt} pages)"
    elif stack_swap_mb is not None:
        swp_label = f"stack {stack_swap_mb:.1f} MiB (host N/A)"
    else:
        swp_label = f"{swap_mb:.1f} MiB ({pages_txt} pages)"
    oom_by = data.get("stack_oom_by_container") or {}
    kills = sum(oom_by.values()) if oom_by else data.get("oom_kills_total")
    restarts = data.get("restarts_total")
    starts, finals = data.get("container_states_start") or {}, data.get("container_states_final") or {}
    if restarts is None and starts and finals:
        restarts = sum(1 for n, st in finals.items() if n in starts and st.get("started_at") != starts[n].get("started_at"))
    oom_label = "N/A" if kills is None and restarts is None else f"{'N/A' if kills is None else kills} kills / {'N/A' if restarts is None else restarts} restarts"
    host_label = "N/A" if swap_mb is None or swap_pages is None else f"+{swap_mb:.1f} MiB, {swap_pages} pages (shared machine, other work included)"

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

    if drop_pct is None:
        dropped_txt = "N/A"
    elif data.get("pts_dropped_frames") is not None or data.get("duplicate_frames") is not None:
        dup_err = data.get("duplicate_check_error")
        dup_txt = "dup check error" if dup_err else f"dup {data.get('duplicate_frames', 0)}"
        pts_shown = data.get("pts_dropped_frames") if data.get("pts_dropped_frames") is not None else data.get("dropped_frames", 0)
        dropped_txt = f"{drop_pct:.2f}% (pts {pts_shown}, {dup_txt} / {data.get('actual_frames', 0)})"
    else:
        dropped_txt = f"{drop_pct:.2f}% ({data.get('dropped_frames', 0)}/{data.get('actual_frames', 0)})"

    expected_dur = _as_float(data.get("expected_duration_s"))
    duration_s = _as_float(data.get("duration_s"))
    if expected_dur is None or duration_s is None:
        rec_dur_txt, rec_dur_lim = "N/A", ">= 85% of target"
    else:
        min_dur = max(1.0, expected_dur * 0.85) if expected_dur >= 30 else max(1.0, expected_dur * 0.75)
        rec_dur_txt, rec_dur_lim = f"{duration_s:.1f}s / target {expected_dur:.1f}s", f">= {min_dur:.1f}s"

    scr_errs, scr_bytes = data.get("screen_sharer_errors"), data.get("screen_stream_bytes")
    scr_txt = "N/A" if scr_errs is None or scr_bytes is None else f"errors {scr_errs}, stream {scr_bytes} bytes"

    rows = [
        ("Packet loss", f"{pkt_loss:.2f}% (sub: {data.get('sub_loss_str', 'n/a')}, srv: {data.get('srv_loss_str', 'n/a')})" if pkt_loss is not None else "N/A", "<= 1.0%", pf(crit["packet_loss"])),
        ("p95 jitter", f"{jitter_ms:.2f} ms" if jitter_ms is not None else "N/A", "<= 30 ms", pf(crit["p95_jitter"])),
        ("Dropped frames", dropped_txt, "<= 2.0%", pf(crit["dropped_frames"])),
        ("Recording duration", rec_dur_txt, rec_dur_lim, pf(crit["recording_duration"])),
        ("Audio gaps (>=100ms)", audio_txt, "0", pf(crit["audio_gaps"])),
        ("Screen share", scr_txt, "0 errors, bytes > 0", pf(crit["screen_share"])),
        ("API p99", api_txt, "<= 250 ms, 0 errors", pf(crit["api_p99"])),
        ("Peak stack memory", f"{peak_mem_gb:.2f} GB (cap {data.get('stack_mem_gb', 8)} GB)" if peak_mem_gb is not None else "N/A", "< 6.5 GB", pf(crit["peak_stack_memory"])),
        ("Swap delta", swp_label, "0", pf(crit["swap_delta"])),
        ("OOM kills / restarts", oom_label, "0", pf(crit["stack_oom"])),
        ("MP4 size & bitrate", f"{data.get('size_mb', 0.0):.2f} MB / {data.get('bitrate_kbps', 0.0):.0f} kbps ({data.get('duration_s', 0.0):.1f}s)", "info", "INFO"),
        ("Stop+upload / hash+backup time", f"stop+upload {data.get('stop_upload_s', 0.0):.1f}s / hash {data.get('hash_s', 0.0):.1f}s / backup {data.get('backup_s', 0.0):.1f}s ({'ok' if backup_ok is True else 'skipped' if backup_ok is None else 'FAIL'})", "backup ok", pf(crit["backup"])),
        ("Range 206 / faststart", f"HTTP 206={r206_txt} / moov-first={'yes' if faststart else 'no'}", "206=yes (faststart info)", pf(crit["range_206"])),
    ]
    if mode == "local":
        swap_idx = next(i for i, row in enumerate(rows) if row[0] == "Swap delta")
        rows.insert(swap_idx, ("Host swap", host_label, "info", "INFO"))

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
