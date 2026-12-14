#!/usr/bin/env python3
"""Host/container swap, cgroup OOM counters, sample aggregation, and swap/OOM pass rules."""

from __future__ import annotations

import json
import os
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


def read_cgroup_memory(cg: str) -> dict[str, int]:
    """Read cgroup v2 swap and OOM counters under ``cg``.

    A missing or unreadable file omits its key instead of defaulting to 0, so
    unmeasured swap or OOM data can never pass as zero. Only ``oom`` and
    ``oom_kill`` are read from ``memory.events``; ``max`` also rises on normal
    file page cache pressure and would false-fail healthy runs.
    """
    out: dict[str, int] = {}
    base = Path(cg)
    for fname, key in (("memory.swap.peak", "swap_peak_bytes"), ("memory.swap.current", "swap_bytes")):
        try:
            out[key] = int((base / fname).read_text(encoding="utf-8").strip())
        except (OSError, ValueError):
            pass
    try:
        raw = (base / "memory.swap.max").read_text(encoding="utf-8").strip()
        out["swap_max_bytes"] = -1 if raw == "max" else int(raw)
    except (OSError, ValueError):
        pass
    try:
        for line in (base / "memory.events").read_text(encoding="utf-8").splitlines():
            parts = line.strip().split()
            if len(parts) >= 2 and parts[0] in ("oom", "oom_kill"):
                try:
                    out[parts[0]] = int(parts[1])
                except ValueError:
                    pass
    except OSError:
        pass
    return out


def read_container_states(names: list[str]) -> dict[str, dict[str, Any]]:
    """Return running/OOMKilled/StartedAt per container; omit inspect failures."""
    out: dict[str, dict[str, Any]] = {}
    for name in names or []:
        proc = subprocess.run(["docker", "inspect", name], capture_output=True, text=True, check=False)
        if proc.returncode != 0:
            continue
        try:
            data = json.loads(proc.stdout)
            state = data[0].get("State") or {}
        except (ValueError, IndexError, AttributeError, TypeError):
            continue
        out[name] = {
            "running": bool(state.get("Running")),
            "oom_killed": bool(state.get("OOMKilled")),
            "started_at": str(state.get("StartedAt") or ""),
        }
    return out


def stack_swap_pass(swap: dict[str, int], expected: set[str]) -> bool | None:
    """True/False/None for per-container peak swap; observed swap fails first."""
    if any(v > 0 for v in swap.values()):
        return False
    if not expected or expected - swap.keys():
        return None
    return True


def stack_oom_pass(
    oom: dict[str, int],
    first: dict[str, Any],
    final: dict[str, Any],
    expected: set[str],
) -> bool | None:
    """True/False/None for OOM counters plus restart evidence (started_at)."""
    if any(v > 0 for v in oom.values()):
        return False
    for name, state in final.items():
        if not state.get("running") or state.get("oom_killed"):
            return False
        if name in first and state.get("started_at") != first[name].get("started_at"):
            return False
    if any(state.get("oom_killed") for state in first.values()):
        return False
    if not expected or expected - oom.keys() or expected - first.keys() or expected - final.keys():
        return None
    return True


def swap_criterion(data: dict[str, Any]) -> bool | None:
    """Judge ``swap_delta``: container swap locally; container plus host on target."""
    swap_mb = data.get("swap_used_delta_mb")
    swap_pages = data.get("swap_pages_delta")
    stack_mb = data.get("stack_swap_peak_mb")
    swap_by = data.get("stack_swap_by_container")
    expected = set(data.get("expected_containers") or [])
    has_by = isinstance(swap_by, dict) and "expected_containers" in data
    if data.get("mode") == "local":
        if has_by:
            return stack_swap_pass(swap_by, expected)
        return None if stack_mb is None else stack_mb <= 0
    # Strict default (target or unset): observed swap anywhere fails, even if
    # the other side was not measured; pass needs both sides measured at zero.
    if has_by:
        stack_ok = stack_swap_pass(swap_by, expected)
    elif stack_mb is None:
        stack_ok = None
    else:
        stack_ok = stack_mb <= 0
    host_positive = (swap_mb is not None and swap_mb > 0) or (swap_pages is not None and swap_pages > 0)
    if host_positive:
        host_ok: bool | None = False
    elif swap_mb is None or swap_pages is None:
        host_ok = None
    else:
        host_ok = True
    if stack_ok is False or host_ok is False:
        return False
    return True if stack_ok is True and host_ok is True else None


def oom_criterion(data: dict[str, Any]) -> bool | None:
    """Judge ``stack_oom``; missing per-container OOM data is None, never True."""
    if isinstance(data.get("stack_oom_by_container"), dict) or "container_states_start" in data or "container_states_final" in data:
        return stack_oom_pass(
            data.get("stack_oom_by_container") or {},
            data.get("container_states_start") or {},
            data.get("container_states_final") or {},
            set(data.get("expected_containers") or []),
        )
    pre = data.get("stack_oom")
    return pre if isinstance(pre, bool) or pre is None else None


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
