#!/usr/bin/env bash
# Offline unit & CLI tests for deploy/measure-recording.sh and deploy/lib/measure_recording*.py.
# Needs no Docker daemon; runs automatically under `scripts/check.sh --part deploy`.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$here/../../.." && pwd)"
SCRIPT="$REPO_ROOT/deploy/measure-recording.sh"
LIB_DIR="$REPO_ROOT/deploy/lib"

failures=0
passed=0
case_name=""

fail() { echo "FAIL [$case_name] $*"; failures=$((failures + 1)); case_ok=0; }
assert_eq() { [ "$1" = "$2" ] || fail "expected '$2', got '$1' (${3:-})"; }
assert_contains() { grep -Fq -- "$2" <<<"$1" || fail "expected output to contain '$2'"; }

TMPDIR_TEST="$(mktemp -d)"
FAKE_BIN="$TMPDIR_TEST/fakebin"
mkdir -p "$FAKE_BIN"
cat >"$FAKE_BIN/docker" <<'FAKEDOCKER'
#!/usr/bin/env bash
echo "docker should not be invoked during --help or --dry-run" >&2
exit 99
FAKEDOCKER
chmod +x "$FAKE_BIN/docker"
trap 'rm -rf "$TMPDIR_TEST"' EXIT

run_case() {
  case_name="$1"; case_ok=1
  shift
  "$@"
  [ "$case_ok" -eq 1 ] && passed=$((passed + 1))
}

case_help() {
  local out rc=0
  out="$(PATH="$FAKE_BIN:$PATH" bash "$SCRIPT" --help 2>&1)" || rc=$?
  assert_eq "$rc" "0" "--help exit code"
  assert_contains "$out" "Usage: deploy/measure-recording.sh"
  assert_contains "$out" "--egress-cpus"
  assert_contains "$out" "Recording framerate (default: 20)"
  assert_contains "$out" "Recording video bitrate in kbps (default: 1200)"
  assert_contains "$out" "Egress container CPU limit (default: 2.5)"
  assert_contains "$out" "--dry-run"
}

case_dry_run_local() {
  local out rc=0
  out="$(PATH="$FAKE_BIN:$PATH" bash "$SCRIPT" --dry-run --duration 15m 2>&1)" || rc=$?
  assert_eq "$rc" "0" "--dry-run exit code"
  assert_contains "$out" "Mode:              local"
  assert_contains "$out" "Duration:          15m (900s)"
  assert_contains "$out" "1280x720 @ 20fps, 1200 kbps"
  assert_contains "$out" "cpus=2.5, shares=256, max_mem=2.0G, threads=2"
  assert_contains "$out" "final 1/3 = 300s"
  assert_contains "$out" "6912 MiB <= 8192 MiB"
}

case_dry_run_target() {
  local out rc=0
  out="$(PATH="$FAKE_BIN:$PATH" bash "$SCRIPT" --dry-run --mode target \
    --livekit-url https://lk.example:8443 --s3-endpoint https://s3.example:8444 --s3-bucket achilles-stg \
    --api-url https://app.example:8443/ready --duration 10m 2>&1)" || rc=$?
  assert_eq "$rc" "0" "target --dry-run exit code"
  assert_contains "$out" "Mode:              target"
  assert_contains "$out" "Target LiveKit:    https://lk.example:8443"
  assert_contains "$out" "Target S3:         https://s3.example:8444/achilles-stg"
}

expect_bad_args() {
  local label="$1"; shift
  local rc=0
  PATH="$FAKE_BIN:$PATH" bash "$SCRIPT" --dry-run "$@" >/dev/null 2>&1 || rc=$?
  [ "$rc" -ne 0 ] || fail "expected non-zero exit for: $label"
}

case_invalid_args() {
  expect_bad_args "unknown flag" --no-such-flag
  expect_bad_args "missing duration value" --duration
  expect_bad_args "zero duration" --duration 0
  expect_bad_args "negative duration" --duration -5m
  expect_bad_args "bad duration unit" --duration 10x
  expect_bad_args "bad mode" --mode staging
  expect_bad_args "bad egress-cap-drop" --egress-cap-drop maybe
  expect_bad_args "memory budget exceeded" --stack-mem-gb 4
  expect_bad_args "target missing urls" --mode target
}

case_python_metrics_and_report() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - "$TMPDIR_TEST" <<'PY' || rc=$?
import json
import struct
import sys
from pathlib import Path

import measure_recording_metrics as m

tmp = Path(sys.argv[1])

# 1. Prometheus histogram p95 jitter interpolation + packet loss
prom_text = """
# TYPE livekit_jitter_us histogram
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="1000"} 20
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="10000"} 45
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="30000"} 50
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="+Inf"} 50
livekit_jitter_us_bucket{direction="outgoing",type="AUDIO",le="1000"} 20
livekit_jitter_us_bucket{direction="outgoing",type="AUDIO",le="10000"} 45
livekit_jitter_us_bucket{direction="outgoing",type="AUDIO",le="30000"} 50
livekit_jitter_us_bucket{direction="outgoing",type="AUDIO",le="+Inf"} 50
livekit_packet_loss_total{direction="incoming"} 5
livekit_packet_total{direction="incoming"} 1000
"""
prom = m.parse_prometheus_metrics(prom_text)
assert prom["p95_jitter_ms"] is not None
assert abs(prom["p95_jitter_ms"] - 20.0) < 1e-6, f"expected 20.0ms, got {prom['p95_jitter_ms']}"
assert abs(prom["server_loss_pct"] - 0.5) < 1e-6, f"expected 0.5%, got {prom['server_loss_pct']}"

prom_fallback = m.parse_prometheus_metrics("""
livekit_packet_loss_percent_sum{type="VIDEO"} 0.6
livekit_packet_loss_percent_count{type="VIDEO"} 3
""")
assert abs(prom_fallback["server_loss_pct"] - 0.2) < 1e-6

# 2. lk perf load-test subscriber packet loss parsing
lt_text = """
Track loading:
│ Sub 0  │ TR_AM8PeN9douJrFq │ audio │ 154   │ 24.7kbps │ 1 (0.64%) │
│        │ TR_VCBgBVdRX2bVzK │ video │ 846   │ 900kbps  │ 3 (0.35%) │
Subscriber summaries:
│ Sub 0  │ 2/2    │ 924.7kbps                │ 4 (0.40%)       │ -     │
│ Total  │ 2/2    │ 924.7kbps (924.7kbps avg) │ 4 (0.40%)      │ 0     │
"""
lt = m.parse_loadtest_output(lt_text)
assert abs(lt["loss_pct"] - 0.40) < 1e-6, f"unexpected loss_pct: {lt}"
assert lt["lost_packets"] == 4

lt_zero = m.parse_loadtest_output("│ Total  │ 2/2    │ 1.2Mbps │ 0 (0%)          │ 0     │")
assert lt_zero["loss_pct"] == 0.0

# 3. PTS dropped frames calculation
pts_clean = [i / 24.0 for i in range(24)]
d_clean = m.compute_dropped_frames(pts_clean, 24.0)
assert d_clean["dropped_frames"] == 0 and d_clean["dropped_pct"] == 0.0

pts_drop = [0.0, 1.0 / 24.0, 4.0 / 24.0, 5.0 / 24.0]  # 2 missing frames between 1/24 and 4/24
d_drop = m.compute_dropped_frames(pts_drop, 24.0)
assert d_drop["dropped_frames"] == 2, d_drop
assert abs(d_drop["dropped_pct"] - (2.0 / 6.0) * 100.0) < 1e-6

# 4. silencedetect parser + MP4 faststart atom order
sil = m.parse_silencedetect("[silencedetect @ 0x1] silence_duration: 0.185\nsilence_duration: 0.420\n")
assert sil["gap_count"] == 2 and abs(sil["max_gap_ms"] - 420.0) < 1e-6

def write_box(fh, name: bytes, payload_len: int) -> None:
    fh.write(struct.pack(">I4s", 8 + payload_len, name) + b"\x00" * payload_len)

mp4_fast = tmp / "fast.mp4"
with mp4_fast.open("wb") as fh:
    write_box(fh, b"ftyp", 4)
    write_box(fh, b"moov", 8)
    write_box(fh, b"mdat", 16)
assert m.check_mp4_faststart(str(mp4_fast))["faststart"] is True

mp4_slow = tmp / "slow.mp4"
with mp4_slow.open("wb") as fh:
    write_box(fh, b"ftyp", 4)
    write_box(fh, b"mdat", 16)
    write_box(fh, b"moov", 8)
assert m.check_mp4_faststart(str(mp4_slow))["faststart"] is False

# 5. Samples aggregation & Markdown table pass/fail evaluation
samples_file = tmp / "samples.jsonl"
samples = [
    {
        "ts": 100.0,
        "host_swap": {"swap_pages": 10, "swap_used_kb": 0},
        "containers": {
            "c-pg": {"mem_bytes": 200 * 1024**2, "usage_usec": 1_000_000, "nr_throttled": 1, "throttled_usec": 5_000},
            "c-eg": {"mem_bytes": 1000 * 1024**2, "usage_usec": 2_000_000, "nr_throttled": 2, "throttled_usec": 10_000},
        },
    },
    {
        "ts": 105.0,
        "host_swap": {"swap_pages": 10, "swap_used_kb": 0},
        "containers": {
            "c-pg": {"mem_bytes": 256 * 1024**2, "usage_usec": 1_500_000, "nr_throttled": 1, "throttled_usec": 5_000},
            "c-eg": {"mem_bytes": 1280 * 1024**2, "usage_usec": 9_500_000, "nr_throttled": 5, "throttled_usec": 45_000},
        },
    },
]
samples_file.write_text("\n".join(json.dumps(s) for s in samples), encoding="utf-8")
summary = m.summarize_samples(str(samples_file), {"swap_pages": 10, "swap_used_kb": 0}, {"c-pg": 1536, "c-eg": 2560})
assert abs(summary["peak_stack_gb"] - (1536 * 1024**2) / (1024**3)) < 1e-6
assert summary["containers"]["c-eg"]["throttled_periods"] == 3
assert abs(summary["containers"]["c-eg"]["throttled_ms"] - 35.0) < 1e-6
assert abs(summary["containers"]["c-eg"]["avg_cpu_pct"] - 150.0) < 1e-6

base_data = {
    "packet_loss_pct": 0.25, "sub_loss_str": "0.25%", "srv_loss_str": "0.10%",
    "p95_jitter_ms": 12.4, "dropped_pct": 0.5, "dropped_frames": 1, "actual_frames": 200,
    "audio_gap_count": 0, "audio_max_gap_ms": 0.0,
    "api_p50_ms": 5.0, "api_p95_ms": 15.0, "api_p99_ms": 42.0,
    "peak_stack_gb": 2.8, "stack_mem_gb": 8,
    "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
    "size_mb": 12.3, "bitrate_kbps": 1510.0, "duration_s": 60.0,
    "stop_upload_s": 1.8, "hash_s": 0.3, "backup_s": 2.4, "backup_ok": True,
    "range_206": True, "faststart": True, "containers": summary["containers"],
}
md_pass, ok_pass = m.render_report(base_data)
assert ok_pass is True, md_pass
for expected in ("| Packet loss |", "| p95 jitter |", "| Dropped frames |", "| Audio gaps (>=100ms) |", "| API p99 |", "| Peak stack memory |", "| Swap delta |", "| **TOTAL** |"):
    assert expected in md_pass, f"missing {expected}"

fail_data = dict(base_data, p95_jitter_ms=34.5, peak_stack_gb=6.9, swap_pages_delta=4, audio_gap_count=1)
md_fail, ok_fail = m.render_report(fail_data)
assert ok_fail is False
assert md_fail.count("| FAIL |") >= 4, md_fail
PY
  assert_eq "$rc" "0" "python metrics & report unit tests"
}

case_swap_criterion() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - <<'PY' || rc=$?
import measure_recording_metrics as m

# With cgroup swap data available, the stack's own swap decides the pass: host-wide
# page counters (pswpin+pswpout) moving without the stack swapping must not fail it.
ok = m.render_report({
    "stack_swap_peak_mb": 0.0, "swap_pages_delta": 1234, "swap_used_delta_mb": 0.0,
    "range_206": True, "backup_ok": True,
})
assert ok[1] is True, ok[0]
assert "| Swap delta |" in ok[0], ok[0]
assert "stack 0.0 MiB (host +0.0 MiB, 1234 pages)" in ok[0], ok[0]
assert "| FAIL |" not in ok[0], ok[0]

# Stack swap above zero fails the run even with no host-wide swap movement.
bad = m.render_report({
    "stack_swap_peak_mb": 4.5, "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
    "range_206": True, "backup_ok": True,
})
assert bad[1] is False, bad[0]
assert bad[0].count("| FAIL |") == 1, bad[0]
PY
  assert_eq "$rc" "0" "swap criterion unit test"
}

run_case "help flag" case_help
run_case "dry-run local" case_dry_run_local
run_case "dry-run target" case_dry_run_target
run_case "invalid args rejected" case_invalid_args
run_case "python metrics & report" case_python_metrics_and_report
run_case "swap criterion" case_swap_criterion

echo "measure_recording_test: ${passed} passed, ${failures} failed"
[ "$failures" -eq 0 ]
