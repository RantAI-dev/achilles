#!/usr/bin/env python3
"""Host/container swap, cgroup OOM counters, and swap/OOM pass rules."""

from __future__ import annotations

import json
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
