#!/usr/bin/env python3
"""Twirp Egress control, cgroup sampling, and CLI dispatch for measure-recording.sh."""

from __future__ import annotations

import argparse
import base64
import glob
import hashlib
import hmac
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from measure_recording_memory import read_cgroup_memory, read_container_states
from measure_recording_metrics import (
    analyze_mp4_file,
    missing_criteria,
    parse_loadtest_output,
    parse_prometheus_metrics,
    percentile,
    read_host_swap,
    render_report,
    summarize_samples,
)


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_livekit_jwt(
    api_key: str,
    api_secret: str,
    video_grant: dict[str, Any],
    identity: str = "achilles-measure",
    ttl_seconds: int = 7200,
) -> str:
    """Sign a LiveKit HS256 JWT without exposing secrets on process argv."""
    now = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {
        "iss": api_key,
        "sub": identity,
        "nbf": now - 10,
        "exp": now + ttl_seconds,
        "video": video_grant,
    }
    h_b64 = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    p_b64 = _b64url(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    sig = hmac.new(api_secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{h_b64}.{p_b64}.{_b64url(sig)}"


def twirp_call(base_url: str, method: str, body: dict[str, Any], token: str, timeout: float = 20.0) -> dict[str, Any]:
    """Invoke a LiveKit Twirp JSON endpoint and return decoded response."""
    url = f"{base_url.rstrip('/')}/twirp/{method}"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Twirp {method} HTTP {exc.code}: {err_body}") from exc


def _require_env(name: str) -> str:
    val = os.environ.get(name, "")
    if not val:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return val


def cmd_jwt(args: argparse.Namespace) -> int:
    key, secret = _require_env("LIVEKIT_API_KEY"), _require_env("LIVEKIT_API_SECRET")
    grant: dict[str, Any] = {"roomAdmin": True, "roomRecord": True, "roomList": True}
    if args.room:
        grant["room"] = args.room
    print(sign_livekit_jwt(key, secret, grant, ttl_seconds=args.ttl))
    return 0


def cmd_start_egress(args: argparse.Namespace) -> int:
    key, secret = _require_env("LIVEKIT_API_KEY"), _require_env("LIVEKIT_API_SECRET")
    token = sign_livekit_jwt(key, secret, {"roomRecord": True, "roomAdmin": True, "room": args.room})
    file_output: dict[str, Any] = {"file_type": "MP4", "filepath": args.filepath, "disable_manifest": True}
    if not args.omit_s3_override:
        # Without an override, LiveKit Egress writes with its own storage.s3 from its config file.
        s3_ak, s3_sk = _require_env("S3_ACCESS_KEY_ID"), _require_env("S3_SECRET_ACCESS_KEY")
        file_output["s3"] = {
            "access_key": s3_ak,
            "secret": s3_sk,
            "region": args.s3_region,
            "endpoint": args.s3_endpoint,
            "bucket": args.s3_bucket,
            "force_path_style": True,
        }
    payload = {
        "room_name": args.room,
        "layout": "speaker",
        "audio_only": False,
        "video_only": False,
        "advanced": {
            "width": args.width,
            "height": args.height,
            "framerate": args.fps,
            "video_codec": "H264_MAIN",
            "video_bitrate": args.video_bitrate,
            "audio_codec": "AAC",
            "audio_bitrate": args.audio_bitrate,
        },
        "file_outputs": [file_output],
    }
    res = twirp_call(args.livekit_url, "livekit.Egress/StartRoomCompositeEgress", payload, token)
    egress_id = res.get("egress_id") or res.get("egressId") or ""
    if not egress_id:
        raise RuntimeError(f"StartRoomCompositeEgress returned no egress_id: {res}")
    print(egress_id)
    return 0


def cmd_stop_egress(args: argparse.Namespace) -> int:
    key, secret = _require_env("LIVEKIT_API_KEY"), _require_env("LIVEKIT_API_SECRET")
    token = sign_livekit_jwt(key, secret, {"roomRecord": True, "roomAdmin": True})
    print(json.dumps(twirp_call(args.livekit_url, "livekit.Egress/StopEgress", {"egress_id": args.egress_id}, token)))
    return 0


def _read_webhook_events(webhook_url: str | None, webhook_file: str | None) -> list[dict[str, Any]]:
    lines: list[str] = []
    if webhook_url:
        try:
            with urllib.request.urlopen(webhook_url, timeout=2.0) as resp:
                lines = resp.read().decode("utf-8", errors="replace").splitlines()
        except Exception:
            lines = []
    elif webhook_file and os.path.exists(webhook_file):
        lines = Path(webhook_file).read_text(encoding="utf-8", errors="replace").splitlines()
    events: list[dict[str, Any]] = []
    for line in lines:
        s = line.strip()
        if s:
            try:
                events.append(json.loads(s))
            except json.JSONDecodeError:
                pass
    return events


_EGRESS_STATUS_BY_CODE = {0: "EGRESS_STARTING", 1: "EGRESS_ACTIVE", 2: "EGRESS_ENDING", 3: "EGRESS_COMPLETE",
                          4: "EGRESS_FAILED", 5: "EGRESS_ABORTED", 6: "EGRESS_LIMIT_REACHED"}
_EGRESS_TERMINAL_FAILED = {"EGRESS_FAILED", "EGRESS_ABORTED", "EGRESS_LIMIT_REACHED"}


def _egress_status_name(value: Any) -> str:
    """Normalize an egress status given as a name, a proto numeric enum, or a numeric string."""
    if isinstance(value, bool):
        return str(value)
    if isinstance(value, int):
        return _EGRESS_STATUS_BY_CODE.get(value, str(value))
    if isinstance(value, float) and value.is_integer():
        return _EGRESS_STATUS_BY_CODE.get(int(value), str(value))
    text = str(value or "").strip()
    return _EGRESS_STATUS_BY_CODE.get(int(text), text) if text.isdigit() else text


def cmd_wait_egress(args: argparse.Namespace) -> int:
    key, secret = _require_env("LIVEKIT_API_KEY"), _require_env("LIVEKIT_API_SECRET")
    deadline = time.monotonic() + args.timeout
    target_states = set(args.states.split(","))
    while time.monotonic() < deadline:
        for ev in _read_webhook_events(args.webhook_url, args.webhook_file):
            ei = ev.get("egressInfo") or ev.get("egress_info") or {}
            if (ei.get("egressId") or ei.get("egress_id")) == args.egress_id and args.want_event and ev.get("event") == args.want_event:
                status = _egress_status_name(ei.get("status") if ei.get("status") is not None else ei.get("state"))
                if status in target_states:
                    print(json.dumps({"source": "webhook", "event": args.want_event, "egress": ei}))
                    return 0
                # An egress_ended (or any terminal failure) that is not a wanted state is a failure, never success.
                if ev.get("event") == "egress_ended" or status in _EGRESS_TERMINAL_FAILED:
                    raise RuntimeError(f"Egress {args.egress_id} webhook {ev.get('event')} reported {status}: {ei.get('error', '')}")
        token = sign_livekit_jwt(key, secret, {"roomRecord": True, "roomList": True, "roomAdmin": True})
        res = twirp_call(args.livekit_url, "livekit.Egress/ListEgress", {"egress_id": args.egress_id}, token)
        for item in res.get("items") or []:
            status = _egress_status_name(item.get("status"))
            if status in target_states:
                print(json.dumps({"source": "list_egress", "status": status, "egress": item}))
                return 0
            if status in _EGRESS_TERMINAL_FAILED:
                raise RuntimeError(f"Egress {args.egress_id} entered {status}: {item.get('error', '')}")
        time.sleep(0.5)
    raise RuntimeError(f"Timed out waiting for egress {args.egress_id} states={args.states}")


def _find_cgroup_dir(cid: str) -> str | None:
    for path in (f"/sys/fs/cgroup/system.slice/docker-{cid}.scope", f"/sys/fs/cgroup/docker/{cid}"):
        if os.path.isdir(path) and os.path.exists(os.path.join(path, "cpu.stat")):
            return path
    for m in glob.glob(f"/sys/fs/cgroup/**/docker-{cid}*", recursive=True):
        if os.path.isdir(m) and os.path.exists(os.path.join(m, "cpu.stat")):
            return m
    return None


def _read_kv_file(path: str) -> dict[str, int]:
    out: dict[str, int] = {}
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            parts = line.strip().split()
            if len(parts) >= 2:
                try:
                    out[parts[0]] = int(parts[1])
                except ValueError:
                    pass
    return out


def _parse_size_bytes(text: str) -> int:
    m = re.match(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([KMGT]i?B|B)?\s*$", text, re.IGNORECASE)
    if not m:
        return 0
    mult = {"b": 1, "kb": 1000, "kib": 1024, "mb": 1000**2, "mib": 1024**2, "gb": 1000**3, "gib": 1024**3, "tb": 1000**4, "tib": 1024**4}
    return int(float(m.group(1)) * mult.get((m.group(2) or "B").lower(), 1))


def _docker_stats_fallback(names: list[str]) -> dict[str, dict[str, Any]]:
    if not names:
        return {}
    proc = subprocess.run(["docker", "stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", *names], capture_output=True, text=True, check=False)
    out: dict[str, dict[str, Any]] = {}
    for line in proc.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        try:
            cpu_pct = float(parts[1].strip().rstrip("%"))
        except ValueError:
            cpu_pct = 0.0
        out[parts[0].strip()] = {"mem_bytes": _parse_size_bytes(parts[2].split("/")[0].strip()), "cpu_pct": cpu_pct}
    return out


def cmd_sample_loop(args: argparse.Namespace) -> int:
    """Sample container memory, CPU, cgroup v2 throttling, and host swap until stop file exists."""
    containers = [c for c in args.containers.split(",") if c]
    cg_dirs: dict[str, str | None] = {}
    for name in containers:
        proc = subprocess.run(["docker", "inspect", "-f", "{{.Id}}", name], capture_output=True, text=True, check=False)
        cid = proc.stdout.strip()
        if proc.returncode == 0 and cid:
            cg_dirs[name] = _find_cgroup_dir(cid)

    Path(args.swap_baseline).write_text(json.dumps(read_host_swap()), encoding="utf-8")
    first_sample = [True]

    def collect(final: bool = False) -> dict[str, Any]:
        entry: dict[str, Any] = {"ts": time.time(), "host_swap": read_host_swap(), "containers": {}}
        if first_sample[0] or final:
            entry["container_states"] = read_container_states(containers)
        if final:
            entry["final"] = True
        fb_stats = _docker_stats_fallback([n for n in containers if not cg_dirs.get(n)])
        for name in containers:
            cg = cg_dirs.get(name)
            if cg and os.path.exists(os.path.join(cg, "cpu.stat")):
                try:
                    cpu_stat = _read_kv_file(os.path.join(cg, "cpu.stat"))
                    mem_cur = int(Path(os.path.join(cg, "memory.current")).read_text(encoding="utf-8").strip())
                    mem_stat = _read_kv_file(os.path.join(cg, "memory.stat"))
                    entry["containers"][name] = {
                        "mem_bytes": max(0, mem_cur - mem_stat.get("inactive_file", 0)),
                        "mem_current_bytes": mem_cur,
                        "usage_usec": cpu_stat.get("usage_usec", 0),
                        "nr_throttled": cpu_stat.get("nr_throttled", 0),
                        "throttled_usec": cpu_stat.get("throttled_usec", 0),
                        **read_cgroup_memory(cg),
                    }
                except OSError:
                    continue
            elif name in fb_stats:
                entry["containers"][name] = fb_stats[name]
        return entry

    with open(args.output, "a", encoding="utf-8") as out_fh:
        while not os.path.exists(args.stop_file):
            entry = collect()
            first_sample[0] = False
            out_fh.write(json.dumps(entry) + "\n")
            out_fh.flush()
            for _ in range(int(args.interval * 2)):
                if os.path.exists(args.stop_file):
                    break
                time.sleep(0.5)
        # Without this final sample (sampler died mid-run) stack_oom stays INCOMPLETE.
        out_fh.write(json.dumps(collect(final=True)) + "\n")
        out_fh.flush()
    return 0


STREAM_CHUNK_BYTES = 64 * 1024


def _send_chunk(conn: socket.socket, payload: memoryview, stop_file: str) -> tuple[bool, int]:
    """Send one chunk in full. Return (completed, bytes_sent); False if the stop file appears first."""
    conn.settimeout(0.5)
    sent_total = 0
    while len(payload):
        if os.path.exists(stop_file):
            return False, sent_total
        try:
            sent = conn.send(payload)
        except socket.timeout:
            continue
        sent_total += sent
        payload = payload[sent:]
    return True, sent_total


def _stream_h264(conn: socket.socket, data: bytes, stop_file: str, on_progress: Any = None) -> int:
    """Send the Annex-B file again and again until the stop file appears or the reader disconnects.

    livekit-cli reads the socket at its own --fps pace, so send() waits for it and the stream never
    runs ahead of the reader. A reader that goes away raises BrokenPipeError or ConnectionResetError,
    both OSError subclasses; the caller then goes back to accepting connections.
    Returns the number of bytes sent on this connection.
    """
    view = memoryview(data)
    sent_total = 0
    try:
        while not os.path.exists(stop_file):
            for off in range(0, len(view), STREAM_CHUNK_BYTES):
                done, sent = _send_chunk(conn, view[off:off + STREAM_CHUNK_BYTES], stop_file)
                sent_total += sent
                if on_progress is not None:
                    on_progress(sent)
                if not done:
                    return sent_total
    except OSError:
        return sent_total
    return sent_total


def _exit_on_term(signum: int, frame: Any) -> None:
    raise SystemExit(0)


def cmd_stream_h264_loop(args: argparse.Namespace) -> int:
    """Serve a looping H.264 stream on a Unix socket for `lk room join --publish h264://<socket>`."""
    data = Path(args.file).read_bytes()
    if not data:
        raise RuntimeError(f"empty H.264 file: {args.file}")
    signal.signal(signal.SIGTERM, _exit_on_term)
    stats: dict[str, int] = {"bytes_sent": 0, "connections": 0}
    stats_file = getattr(args, "stats_file", "") or ""

    def write_stats() -> None:
        if stats_file:
            Path(stats_file).write_text(json.dumps(stats), encoding="utf-8")

    def on_progress(sent: int) -> None:
        stats["bytes_sent"] += sent
        write_stats()

    try:
        os.unlink(args.socket)
    except FileNotFoundError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        # A 0o111 umask makes bind create the socket file as 0o666, so there is no window where
        # livekit-cli (uid 65534 in its own container) sees it with the wrong mode.
        old_umask = os.umask(0o111)
        try:
            srv.bind(args.socket)
        finally:
            os.umask(old_umask)
        os.chmod(args.socket, 0o666)
        srv.listen(4)
        srv.settimeout(0.5)
        write_stats()
        while not os.path.exists(args.stop_file):
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            stats["connections"] += 1
            write_stats()
            with conn:
                _stream_h264(conn, data, args.stop_file, on_progress)
    finally:
        write_stats()
        srv.close()
        try:
            os.unlink(args.socket)
        except FileNotFoundError:
            pass
    return 0


def cmd_analyze_mp4(args: argparse.Namespace) -> int:
    print(json.dumps(analyze_mp4_file(args.mp4, args.fps)))
    return 0


def cmd_report(args: argparse.Namespace) -> int:
    meta = json.loads(Path(args.meta).read_text(encoding="utf-8"))
    mp4 = json.loads(Path(args.mp4_json).read_text(encoding="utf-8"))
    prom = parse_prometheus_metrics(Path(args.prom).read_text(encoding="utf-8", errors="replace")) if args.prom and os.path.exists(args.prom) else {"p95_jitter_ms": None, "server_loss_pct": None}

    parsed_loadtests = [
        parse_loadtest_output(Path(lf).read_text(encoding="utf-8", errors="replace"))
        for lf in args.loadtests
        if os.path.exists(lf)
    ]
    summaries = [p for p in parsed_loadtests if p.get("has_summary") and p["loss_pct"] is not None]
    sub_losses = [p["loss_pct"] for p in summaries]
    sub_loss = max(sub_losses) if sub_losses else None
    srv_loss = prom["server_loss_pct"]
    combined_loss = max([x for x in (sub_loss, srv_loss) if x is not None], default=None)
    loadtest_rcs = meta.get("loadtest_rcs")
    if not isinstance(loadtest_rcs, list):
        loadtest_rcs = [rc for rc in (meta.get("room1_load_rc"), meta.get("room2_load_rc")) if rc is not None]
    loadtest_error = any(rc != 0 for rc in loadtest_rcs)
    expected_loadtests = meta.get("expected_loadtests")
    if expected_loadtests is None:
        expected_loadtests = len(args.loadtests) if args.loadtests else 0

    latencies: list[float] = []
    if args.api_latencies and os.path.exists(args.api_latencies):
        for line in Path(args.api_latencies).read_text(encoding="utf-8").splitlines():
            if line.strip():
                try:
                    latencies.append(float(line.strip()))
                except ValueError:
                    pass

    api_errors = _count_nonempty_lines(args.api_errors) if args.api_errors and os.path.exists(args.api_errors) else 0

    swap_base = json.loads(Path(args.swap_baseline).read_text(encoding="utf-8")) if args.swap_baseline and os.path.exists(args.swap_baseline) else {"swap_pages": 0, "swap_used_kb": 0}
    sample_summary = summarize_samples(
        args.samples, swap_base, meta.get("limits_mb", {}),
        expected_duration_s=meta.get("expected_duration_s"), sampler_rc=meta.get("sampler_rc"),
    )

    report_data = {
        "mode": meta.get("mode"),
        "packet_loss_pct": combined_loss,
        "sub_loss_pct": sub_loss,
        "srv_loss_pct": srv_loss,
        "expected_loadtests": expected_loadtests,
        "parsed_loadtests": len(summaries),
        "loadtest_rcs": loadtest_rcs,
        "loadtest_error": loadtest_error,
        "sub_loss_str": f"{sub_loss:.2f}%" if sub_loss is not None else "n/a",
        "srv_loss_str": f"{srv_loss:.2f}%" if srv_loss is not None else "n/a",
        "p95_jitter_ms": prom["p95_jitter_ms"],
        "dropped_pct": mp4["dropped_pct"],
        "dropped_frames": mp4["dropped_frames"],
        "pts_dropped_frames": mp4.get("pts_dropped_frames"),
        "duplicate_frames": mp4.get("duplicate_frames"),
        "duplicate_pct": mp4.get("duplicate_pct"),
        "kept_frames": mp4.get("kept_frames"),
        "duplicate_check_error": mp4.get("duplicate_check_error"),
        "video_duration_s": mp4.get("video_duration_s"),
        "audio_duration_s": mp4.get("audio_duration_s"),
        "expected_duration_s": meta.get("expected_duration_s"),
        "actual_frames": mp4["actual_frames"],
        "audio_gap_count": mp4["audio_gap_count"],
        "audio_max_gap_ms": mp4["audio_max_gap_ms"],
        "audio_error": mp4.get("audio_error"),
        "api_p50_ms": percentile(latencies, 50.0),
        "api_p95_ms": percentile(latencies, 95.0),
        "api_p99_ms": percentile(latencies, 99.0),
        "api_errors": api_errors,
        "peak_stack_gb": sample_summary["peak_stack_gb"] if sample_summary["containers"] else None,
        "stack_mem_gb": meta.get("stack_mem_gb", 8),
        "swap_pages_delta": sample_summary["swap_pages_delta"],
        "swap_used_delta_mb": sample_summary["swap_used_delta_mb"],
        "stack_swap_peak_mb": sample_summary["stack_swap_peak_mb"],
        "stack_swap_by_container": sample_summary.get("stack_swap_by_container", {}),
        "stack_swap_max_by_container": sample_summary.get("stack_swap_max_by_container", {}),
        "stack_swap_max_all_zero": sample_summary.get("stack_swap_max_all_zero", False),
        "stack_swap_max_mb": sample_summary.get("stack_swap_max_mb"),
        "stack_oom_by_container": sample_summary.get("stack_oom_by_container", {}),
        "container_states_start": sample_summary.get("container_states_start", {}),
        "container_states_final": sample_summary.get("container_states_final", {}),
        "expected_containers": sample_summary.get("expected_containers", []),
        "oom_kills_total": sample_summary.get("oom_kills_total"),
        "restarts_total": sample_summary.get("restarts_total"),
        "sample_span_s": sample_summary.get("sample_span_s"),
        "present_containers": sample_summary.get("present_containers"),
        "samples_complete": sample_summary.get("samples_complete"),
        "sampler_rc": meta.get("sampler_rc"),
        "screen_sharer_errors": meta.get("screen_sharer_errors"),
        "screen_stream_bytes": meta.get("screen_stream_bytes"),
        "size_mb": mp4["size_mb"],
        "bitrate_kbps": mp4["bitrate_kbps"],
        "duration_s": mp4["duration_s"],
        "stop_upload_s": meta.get("stop_upload_s", 0.0),
        "hash_s": meta.get("hash_s", 0.0),
        "backup_s": meta.get("backup_s", 0.0),
        "backup_ok": meta.get("backup_ok"),
        "range_206": meta.get("range_206"),
        "faststart": mp4["faststart"],
        "containers": sample_summary["containers"],
    }
    md, verdict = render_report(report_data)
    print(md)
    print()
    if verdict == "PASS":
        if meta.get("mode") == "local":
            print("Recommendation: PASS (local limits held; the staging run decides 4 or 8 CPU)")
        else:
            print("Recommendation: PASS (stay on 4 CPU)")
    elif verdict == "FAIL":
        print("Recommendation: FAIL (thresholds exceeded; evaluate 8 CPU)")
    else:
        missing = ", ".join(missing_criteria(report_data))
        print(f"Recommendation: INCOMPLETE (missing metrics: {missing}; cannot claim PASS)")
    # Exit codes: 0 = PASS, 1 = FAIL, 2 = INCOMPLETE (the shell script propagates this).
    return {"PASS": 0, "FAIL": 1}.get(verdict, 2)


def _count_nonempty_lines(path: str) -> int:
    return sum(1 for line in Path(path).read_text(encoding="utf-8", errors="replace").splitlines() if line.strip())


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Measurement helpers for Achilles recording benchmark")
    sub = p.add_subparsers(dest="cmd", required=True)
    pj = sub.add_parser("jwt")
    pj.add_argument("--room", default=""); pj.add_argument("--ttl", type=int, default=7200)
    ps = sub.add_parser("start-egress")
    for name, kw in [("--livekit-url", {}), ("--room", {}), ("--width", {"type": int}), ("--height", {"type": int}), ("--fps", {"type": int}), ("--video-bitrate", {"type": int}), ("--audio-bitrate", {"type": int}), ("--filepath", {}), ("--s3-endpoint", {}), ("--s3-bucket", {})]:
        ps.add_argument(name, required=True, **kw)
    ps.add_argument("--s3-region", default="us-east-1")
    ps.add_argument("--omit-s3-override", action="store_true")
    pst = sub.add_parser("stop-egress")
    pst.add_argument("--livekit-url", required=True); pst.add_argument("--egress-id", required=True)
    pw = sub.add_parser("wait-egress")
    pw.add_argument("--livekit-url", required=True); pw.add_argument("--egress-id", required=True)
    pw.add_argument("--states", required=True); pw.add_argument("--want-event", default="")
    pw.add_argument("--webhook-url", default=""); pw.add_argument("--webhook-file", default="")
    pw.add_argument("--timeout", type=float, default=90.0)
    psl = sub.add_parser("sample-loop")
    psl.add_argument("--containers", required=True); psl.add_argument("--output", required=True)
    psl.add_argument("--swap-baseline", required=True); psl.add_argument("--stop-file", required=True)
    psl.add_argument("--interval", type=float, default=5.0)
    pstream = sub.add_parser("stream-h264-loop")
    pstream.add_argument("--file", required=True); pstream.add_argument("--socket", required=True)
    pstream.add_argument("--stop-file", required=True); pstream.add_argument("--stats-file", default="")
    pa = sub.add_parser("analyze-mp4")
    pa.add_argument("--mp4", required=True); pa.add_argument("--fps", type=float, required=True)
    pr = sub.add_parser("report")
    pr.add_argument("--meta", required=True); pr.add_argument("--mp4-json", required=True)
    pr.add_argument("--samples", default=""); pr.add_argument("--swap-baseline", default="")
    pr.add_argument("--prom", default=""); pr.add_argument("--api-latencies", default="")
    pr.add_argument("--api-errors", default="")
    pr.add_argument("--loadtests", nargs="*", default=[])
    return p


def main() -> int:
    args = build_parser().parse_args()
    dispatch = {
        "jwt": cmd_jwt, "start-egress": cmd_start_egress, "stop-egress": cmd_stop_egress,
        "wait-egress": cmd_wait_egress, "sample-loop": cmd_sample_loop, "stream-h264-loop": cmd_stream_h264_loop,
        "analyze-mp4": cmd_analyze_mp4, "report": cmd_report,
    }
    try:
        return dispatch[args.cmd](args)
    except Exception as exc:
        print(f"measure_recording.py error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
