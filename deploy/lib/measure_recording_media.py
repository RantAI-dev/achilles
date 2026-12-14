#!/usr/bin/env python3
"""MP4 media analysis for measure-recording.sh: PTS drops, duplicate frames, audio gaps, faststart."""

from __future__ import annotations

import json
import os
import re
import struct
import subprocess
from typing import Any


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


def nominal_audio_frame_s(codec_name: str | None, sample_rate: Any) -> float:
    """Nominal duration of one audio frame for codec/sample rate (AAC 1024 samples, Opus 60 ms)."""
    codec = (codec_name or "").strip().lower()
    if codec == "aac":
        try:
            rate = float(sample_rate)
        except (TypeError, ValueError):
            rate = 0.0
        return 1024.0 / rate if rate > 0 else 1024.0 / 48000.0
    if codec == "opus":
        return 0.060
    return 0.050


def _probe_audio_codec(mp4: str) -> tuple[str, str]:
    """Return (codec_name, sample_rate) for the first audio stream, empty strings when unknown."""
    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,sample_rate", "-of", "csv=p=0", mp4],
        capture_output=True, text=True, check=False,
    )
    if proc.returncode != 0:
        return "", ""
    for line in proc.stdout.splitlines():
        fields = [f.strip() for f in line.split(",")]
        fields = [f for f in fields if f and f != "N/A"]
        if fields:
            return fields[0], (fields[1] if len(fields) > 1 else "")
    return "", ""


def compute_audio_timestamp_gaps(
    audio_packets: list[tuple[float, float]],
    video_start_s: float,
    video_end_s: float,
    min_gap_s: float = 0.1,
    max_packet_dur_s: float | None = None,
) -> dict[str, Any]:
    """Count leading, internal, and trailing audio PTS gaps of at least min_gap_s.

    silencedetect only sees silent samples, so missing audio packets (audio that
    starts late, ends early, or has a hole) must be counted from packet timestamps.
    An empty packet list returns no gaps here; the caller reports it as an error.
    When max_packet_dur_s is given, each packet duration is capped at that nominal
    frame length: mp4mux hides a mid-stream hole by stretching the previous
    packet duration, which the cap exposes as a gap.
    """
    if not audio_packets:
        return {"gap_count": 0, "max_gap_ms": 0.0, "gaps_s": []}
    packets = sorted((float(pts), float(dur)) for pts, dur in audio_packets)

    def eff_dur(dur: float) -> float:
        return min(dur, max_packet_dur_s) if max_packet_dur_s is not None else dur

    gaps_s: list[float] = []
    leading = packets[0][0] - video_start_s
    if leading >= min_gap_s:
        gaps_s.append(leading)
    for (prev_pts, prev_dur), (next_pts, _next_dur) in zip(packets, packets[1:]):
        gap = next_pts - (prev_pts + eff_dur(prev_dur))
        if gap >= min_gap_s:
            gaps_s.append(gap)
    last_pts, last_dur = packets[-1]
    trailing = video_end_s - (last_pts + eff_dur(last_dur))
    if trailing >= min_gap_s:
        gaps_s.append(trailing)
    return {
        "gap_count": len(gaps_s),
        "max_gap_ms": max(gaps_s) * 1000.0 if gaps_s else 0.0,
        "gaps_s": gaps_s,
    }


def _count_duplicate_frames(mp4: str, actual_frames: int) -> dict[str, Any]:
    """Count visually duplicated frames with mpdecimate (Egress videorate duplicates keep PTS uniform)."""
    if actual_frames <= 0:
        return {"kept_frames": 0, "duplicate_frames": 0, "duplicate_pct": 100.0, "duplicate_check_error": None}
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", mp4,
         "-vf", "mpdecimate=hi=64*12:lo=64*5:frac=0.33", "-fps_mode", "vfr",
         "-progress", "pipe:1", "-f", "null", "-"],
        capture_output=True, text=True, check=False,
    )
    kept: int | None = None
    for match in re.finditer(r"^frame=(\d+)\s*$", proc.stdout, re.MULTILINE):
        kept = int(match.group(1))
    if proc.returncode != 0 or kept is None:
        # Fail closed: an unmeasurable duplicate check must never read as 0% dropped.
        return {
            "kept_frames": kept,
            "duplicate_frames": actual_frames,
            "duplicate_pct": 100.0,
            "duplicate_check_error": "mpdecimate failed" if proc.returncode != 0 else "mpdecimate produced no frame count",
        }
    duplicate_frames = max(0, actual_frames - kept)
    return {
        "kept_frames": kept,
        "duplicate_frames": duplicate_frames,
        "duplicate_pct": (duplicate_frames / actual_frames) * 100.0,
        "duplicate_check_error": None,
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
    video_duration_s = (max(pts_list) - min(pts_list)) if len(pts_list) >= 2 else 0.0

    codec_name, sample_rate = _probe_audio_codec(mp4)
    nominal_frame_s = nominal_audio_frame_s(codec_name, sample_rate)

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
    if audio_packets:
        sorted_pkts = sorted(audio_packets)
        audio_duration_s = (sorted_pkts[-1][0] + min(sorted_pkts[-1][1], nominal_frame_s)) - sorted_pkts[0][0]
    else:
        audio_duration_s = 0.0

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
        ts_gaps = compute_audio_timestamp_gaps(audio_packets, video_start_s, video_end_s, max_packet_dur_s=nominal_frame_s)
        audio_gap_count = silence["gap_count"] + ts_gaps["gap_count"]
        audio_max_gap_ms = max(silence["max_gap_ms"], ts_gaps["max_gap_ms"])
    atoms = check_mp4_faststart(mp4)

    dup = _count_duplicate_frames(mp4, drop_stats["actual_frames"])
    dropped_frames = max(drop_stats["dropped_frames"], dup["duplicate_frames"])
    dropped_pct = max(drop_stats["dropped_pct"], dup["duplicate_pct"])
    if dup["duplicate_check_error"] is not None:
        dropped_pct = 100.0

    return {
        "size_mb": size_bytes / (1024.0 * 1024.0),
        "duration_s": duration_s,
        "bitrate_kbps": bitrate_kbps,
        "actual_frames": drop_stats["actual_frames"],
        "dropped_frames": dropped_frames,
        "dropped_pct": dropped_pct,
        "pts_dropped_frames": drop_stats["dropped_frames"],
        "pts_dropped_pct": drop_stats["dropped_pct"],
        "duplicate_frames": dup["duplicate_frames"],
        "duplicate_pct": dup["duplicate_pct"],
        "kept_frames": dup["kept_frames"],
        "duplicate_check_error": dup["duplicate_check_error"],
        "video_duration_s": video_duration_s,
        "audio_duration_s": audio_duration_s,
        "audio_gap_count": audio_gap_count,
        "audio_max_gap_ms": audio_max_gap_ms,
        "audio_error": audio_error,
        "faststart": atoms["faststart"],
        "boxes": atoms["boxes"],
    }

