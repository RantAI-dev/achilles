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

# Dry-run runs with no inherited ACHILLES_* or S3_* variables, so the host shell cannot change a result.
dry_run() {
  env -u ACHILLES_EGRESS_S3_ACCESS_KEY_ID -u ACHILLES_EGRESS_S3_SECRET_ACCESS_KEY \
    -u ACHILLES_S3_REGION -u S3_REGION -u LIVEKIT_API_KEY -u LIVEKIT_API_SECRET \
    PATH="$FAKE_BIN:$PATH" bash "$SCRIPT" --dry-run "$@" 2>&1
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
  assert_contains "$out" "--livekit-rtc-url"
  assert_contains "$out" "--egress-s3-endpoint"
  assert_contains "$out" "--ca-cert"
  assert_contains "$out" "--keep-s3-object"
}

case_dry_run_local() {
  local out rc=0
  out="$(dry_run --duration 15m)" || rc=$?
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
  out="$(dry_run --mode target \
    --livekit-url https://lk.example:8443 --s3-endpoint https://s3.example:8444 --s3-bucket achilles-stg \
    --api-url https://app.example:8443/ready --duration 10m)" || rc=$?
  assert_eq "$rc" "0" "target --dry-run exit code"
  assert_contains "$out" "Mode:              target"
  assert_contains "$out" "Target LiveKit:    https://lk.example:8443"
  assert_contains "$out" "Target S3:         https://s3.example:8444/achilles-stg"
  assert_contains "$out" "Target RTC URL:    https://lk.example:8443 (livekit-cli clients)"
  assert_contains "$out" "Keep S3 object:    no"
  assert_contains "$out" "CA certificate:    <system roots>"
}

case_dry_run_target_egress_s3() {
  local out envf
  envf="$TMPDIR_TEST/egress-scoped.env"
  printf 'ACHILLES_EGRESS_S3_ACCESS_KEY_ID=egress-ak\nACHILLES_EGRESS_S3_SECRET_ACCESS_KEY=egress-sk\n' >"$envf"
  local target=(--mode target --livekit-url https://lk.example:8443 --s3-endpoint https://s3.example:8444 --s3-bucket achilles-stg)
  # No egress endpoint: the S3 override is omitted, so LiveKit's egress.yaml storage.s3 writes.
  out="$(dry_run "${target[@]}")"
  assert_contains "$out" "Egress S3:         omitted (LiveKit uses egress.yaml storage.s3 via --omit-s3-override)"
  # A scoped key alone must not turn on the override against the public --s3-endpoint.
  out="$(dry_run "${target[@]}" --env-file "$envf")"
  assert_contains "$out" "Egress S3:         omitted (LiveKit uses egress.yaml storage.s3 via --omit-s3-override)"
  if grep -Fq -- "https://s3.example:8444 (scoped key)" <<<"$out"; then fail "scoped key alone enabled the public S3 override"; fi
  # An explicit egress endpoint enables the override, with the scoped key when one is given.
  out="$(dry_run "${target[@]}" --env-file "$envf" --egress-s3-endpoint http://seaweedfs:8333)"
  assert_contains "$out" "Egress S3:         http://seaweedfs:8333 (scoped key)"
  # An explicit egress endpoint without a scoped key uses the admin key.
  out="$(dry_run "${target[@]}" --egress-s3-endpoint https://egress-s3.example:8444)"
  assert_contains "$out" "Egress S3:         https://egress-s3.example:8444 (admin key)"
  # Keep-S3-object and the CA certificate are shown as resolved.
  local ca="$TMPDIR_TEST/root.crt"
  printf 'not-a-real-cert\n' >"$ca"
  out="$(dry_run "${target[@]}" --keep-s3-object --ca-cert "$ca")"
  assert_contains "$out" "CA certificate:    $(realpath "$ca")"
  assert_contains "$out" "Keep S3 object:    yes"
}

case_env_file_region() {
  local envf out
  envf="$TMPDIR_TEST/region.env"
  printf 'ACHILLES_S3_REGION=ap-southeast-3\n' >"$envf"
  local target=(--mode target --livekit-url https://lk.example:8443 --s3-endpoint https://s3.example:8444 --s3-bucket achilles-stg)
  # The default of us-east-1 must not shadow ACHILLES_S3_REGION from --env-file.
  out="$(dry_run "${target[@]}" --env-file "$envf")"
  assert_contains "$out" "(region: ap-southeast-3)"
  out="$(dry_run "${target[@]}")"
  assert_contains "$out" "(region: us-east-1)"
  # A region exported in the shell still wins over the default.
  out="$(env -u ACHILLES_S3_REGION PATH="$FAKE_BIN:$PATH" S3_REGION=eu-west-1 bash "$SCRIPT" --dry-run "${target[@]}" 2>&1)"
  assert_contains "$out" "(region: eu-west-1)"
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
  expect_bad_args "rtc url in local mode" --livekit-rtc-url https://lk.example:8443
  expect_bad_args "egress s3 endpoint in local mode" --egress-s3-endpoint https://s3.example:8444
  expect_bad_args "keep s3 object in local mode" --keep-s3-object
  expect_bad_args "unreadable ca cert" --ca-cert "$TMPDIR_TEST/no-such-root.crt"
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
clean = {"swap_peak_bytes": 0, "swap_bytes": 0, "swap_max_bytes": 0, "oom": 0, "oom_kill": 0}
states = {n: {"running": True, "oom_killed": False, "started_at": "2026-01-01T00:00:00Z"} for n in ("c-pg", "c-eg")}
samples_file = tmp / "samples.jsonl"
samples = [
    {
        "ts": 100.0,
        "host_swap": {"swap_pages": 10, "swap_used_kb": 0},
        "container_states": states,
        "containers": {
            "c-pg": {"mem_bytes": 200 * 1024**2, "usage_usec": 1_000_000, "nr_throttled": 1, "throttled_usec": 5_000, **clean},
            "c-eg": {"mem_bytes": 1000 * 1024**2, "usage_usec": 2_000_000, "nr_throttled": 2, "throttled_usec": 10_000, **clean},
        },
    },
    {
        "ts": 105.0,
        "host_swap": {"swap_pages": 10, "swap_used_kb": 0},
        "containers": {
            "c-pg": {"mem_bytes": 256 * 1024**2, "usage_usec": 1_500_000, "nr_throttled": 1, "throttled_usec": 5_000, **clean},
            "c-eg": {"mem_bytes": 1280 * 1024**2, "usage_usec": 9_500_000, "nr_throttled": 5, "throttled_usec": 45_000, **clean},
        },
    },
    {
        "ts": 110.0,
        "host_swap": {"swap_pages": 10, "swap_used_kb": 0},
        "final": True,
        "container_states": states,
        "containers": {
            "c-pg": {"mem_bytes": 200 * 1024**2, **clean},
            "c-eg": {"mem_bytes": 1000 * 1024**2, **clean},
        },
    },
]
samples_file.write_text("\n".join(json.dumps(s) for s in samples), encoding="utf-8")
summary = m.summarize_samples(str(samples_file), {"swap_pages": 10, "swap_used_kb": 0}, {"c-pg": 1536, "c-eg": 2560})
assert abs(summary["peak_stack_gb"] - (1536 * 1024**2) / (1024**3)) < 1e-6
assert summary["containers"]["c-eg"]["throttled_periods"] == 3
assert abs(summary["containers"]["c-eg"]["throttled_ms"] - 35.0) < 1e-6
assert abs(summary["containers"]["c-eg"]["avg_cpu_pct"] - 150.0) < 1e-6
assert summary["stack_swap_by_container"] == {"c-pg": 0, "c-eg": 0} and summary["stack_swap_peak_mb"] == 0.0
assert summary["stack_oom_by_container"] == {"c-pg": 0, "c-eg": 0} and summary["stack_swap_max_all_zero"] is True
assert summary["container_states_final"] == summary["container_states_start"] and summary["expected_containers"] == ["c-eg", "c-pg"]

base_data = {
    "mode": "local",
    "packet_loss_pct": 0.25, "sub_loss_str": "0.25%", "srv_loss_str": "0.10%",
    "p95_jitter_ms": 12.4, "dropped_pct": 0.5, "dropped_frames": 1, "actual_frames": 200,
    "audio_gap_count": 0, "audio_max_gap_ms": 0.0,
    "api_p50_ms": 5.0, "api_p95_ms": 15.0, "api_p99_ms": 42.0,
    "peak_stack_gb": 2.8, "stack_mem_gb": 8,
    "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
    "stack_swap_peak_mb": summary["stack_swap_peak_mb"],
    "stack_swap_by_container": summary["stack_swap_by_container"],
    "stack_swap_max_by_container": summary["stack_swap_max_by_container"],
    "stack_swap_max_all_zero": summary["stack_swap_max_all_zero"],
    "stack_oom_by_container": summary["stack_oom_by_container"],
    "container_states_start": summary["container_states_start"],
    "container_states_final": summary["container_states_final"],
    "expected_containers": summary["expected_containers"],
    "size_mb": 12.3, "bitrate_kbps": 1510.0, "duration_s": 60.0,
    "stop_upload_s": 1.8, "hash_s": 0.3, "backup_s": 2.4, "backup_ok": True,
    "range_206": True, "faststart": True, "containers": summary["containers"],
}
md_pass, verdict_pass = m.render_report(base_data)
assert verdict_pass == "PASS", md_pass
for expected in ("| Packet loss |", "| p95 jitter |", "| Dropped frames |", "| Audio gaps (>=100ms) |", "| API p99 |", "| Peak stack memory |", "| Swap delta |", "| OOM kills / restarts |", "| Host swap |", "| **TOTAL** |"):
    assert expected in md_pass, f"missing {expected}"

fail_data = dict(base_data, p95_jitter_ms=34.5, peak_stack_gb=6.9, swap_pages_delta=4, audio_gap_count=1,
                 stack_swap_peak_mb=4.5, stack_swap_by_container={"c-pg": 0, "c-eg": 4718592})
md_fail, verdict_fail = m.render_report(fail_data)
assert verdict_fail == "FAIL"
assert md_fail.count("| FAIL |") >= 4, md_fail
PY
  assert_eq "$rc" "0" "python metrics & report unit tests"
}

case_swap_criterion() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - "$TMPDIR_TEST" <<'PY' || rc=$?
import sys
from pathlib import Path

import measure_recording_metrics as m

tmp = Path(sys.argv[1])

# Every other required criterion passes, so only swap/OOM decide each verdict.
def passing(**overrides):
    state = {"running": True, "oom_killed": False, "started_at": "2026-01-01T00:00:00Z"}
    data = {
        "mode": "local",
        "packet_loss_pct": 0.1, "sub_loss_str": "0.10%", "srv_loss_str": "n/a",
        "p95_jitter_ms": 12.0, "dropped_pct": 0.0, "dropped_frames": 0, "actual_frames": 1200,
        "audio_gap_count": 0, "audio_max_gap_ms": 0.0,
        "api_p50_ms": 5.0, "api_p95_ms": 15.0, "api_p99_ms": 42.0,
        "peak_stack_gb": 2.8, "stack_mem_gb": 8,
        "swap_pages_delta": 0, "swap_used_delta_mb": 0.0, "stack_swap_peak_mb": 0.0,
        "stack_swap_by_container": {"c-eg": 0}, "stack_swap_max_by_container": {"c-eg": 0},
        "stack_swap_max_all_zero": True, "expected_containers": ["c-eg"],
        "stack_oom_by_container": {"c-eg": 0},
        "container_states_start": {"c-eg": dict(state)}, "container_states_final": {"c-eg": dict(state)},
        "range_206": True, "backup_ok": True,
    }
    data.update(overrides)
    return data

# Local mode: container swap decides; host pages moving on the shared machine is INFO only.
ok = m.render_report(passing(swap_pages_delta=1234, swap_used_delta_mb=0.0))
assert ok[1] == "PASS", ok[0]
assert "stack 0.0 MiB (container swap off)" in ok[0], ok[0]
assert "| Host swap | +0.0 MiB, 1234 pages (shared machine, other work included) | info | INFO |" in ok[0], ok[0]
assert "| FAIL |" not in ok[0], ok[0]

# Target/omitted mode is strict by default: host swap growth fails the same data.
for strict in (passing(mode="target", swap_pages_delta=1234), {k: v for k, v in passing(swap_pages_delta=1234).items() if k != "mode"}):
    md_strict, verdict_strict = m.render_report(strict)
    assert verdict_strict == "FAIL", md_strict
    assert md_strict.count("| FAIL |") == 1, md_strict

# Stack swap above zero fails the run even with no host-wide swap movement.
bad = m.render_report(passing(stack_swap_peak_mb=4.5, stack_swap_by_container={"c-eg": 4718592}))
assert bad[1] == "FAIL", bad[0]
assert bad[0].count("| FAIL |") == 1, bad[0]

# Empty samples (target mode): swap is not measured, never a 0.0 MiB PASS.
empty_file = tmp / "empty-samples.jsonl"
empty_file.write_text("", encoding="utf-8")
for summary in (
    m.summarize_samples(str(empty_file), {"swap_pages": 10, "swap_used_kb": 0}, {}),
    m.summarize_samples(str(tmp / "no-samples.jsonl"), {"swap_pages": 10, "swap_used_kb": 0}, {}),
    m.summarize_samples("", {"swap_pages": 10, "swap_used_kb": 0}, {}),
):
    assert summary["swap_used_delta_mb"] is None, summary
    assert summary["swap_pages_delta"] is None, summary
    assert summary["stack_swap_peak_mb"] is None, summary

unmeasured = dict(swap_pages_delta=None, swap_used_delta_mb=None, stack_swap_peak_mb=None, stack_swap_by_container={})
md_empty, verdict_empty = m.render_report(passing(**unmeasured))
assert verdict_empty == "INCOMPLETE", md_empty
assert "| Swap delta | N/A | 0 | N/A |" in md_empty, md_empty
assert "swap_delta" in m.missing_criteria(passing(**unmeasured))
PY
  assert_eq "$rc" "0" "swap criterion unit test"
}

case_verdict_never_pass_when_unmeasured() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - <<'PY' || rc=$?
import measure_recording_metrics as m

REQUIRED = ["packet_loss", "p95_jitter", "dropped_frames", "audio_gaps", "api_p99", "peak_stack_memory", "swap_delta", "stack_oom", "range_206"]

# Nothing measured: the verdict is INCOMPLETE, never PASS, and every criterion is named as missing.
md, verdict = m.render_report({})
assert verdict == "INCOMPLETE", md
assert m.missing_criteria({}) == REQUIRED, m.missing_criteria({})

all_none = {
    "packet_loss_pct": None, "p95_jitter_ms": None, "dropped_pct": None, "audio_gap_count": None,
    "api_p99_ms": None, "peak_stack_gb": None, "swap_pages_delta": None, "swap_used_delta_mb": None,
    "range_206": None, "backup_ok": None,
}
md_none, verdict_none = m.render_report(all_none)
assert verdict_none == "INCOMPLETE", md_none
assert "| N/A |" in md_none, md_none

# A failed backup is FAIL even when every measured criterion passes.
md_b, verdict_b = m.render_report({
    "packet_loss_pct": 0.1, "p95_jitter_ms": 12.0, "dropped_pct": 0.0, "audio_gap_count": 0,
    "api_p99_ms": 42.0, "peak_stack_gb": 2.8, "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
    "range_206": True, "backup_ok": False,
})
assert verdict_b == "FAIL", md_b
PY
  assert_eq "$rc" "0" "unmeasured metrics never pass"
}

case_zero_video_frames_fail() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - <<'PY' || rc=$?
import measure_recording_metrics as m

# An MP4 with no video frames is 100% dropped, not 0%: it must fail, never pass.
drops = m.compute_dropped_frames([], 20.0)
assert drops == {"actual_frames": 0, "dropped_frames": 0, "dropped_pct": 100.0}, drops

md, verdict = m.render_report({
    "packet_loss_pct": 0.1, "p95_jitter_ms": 12.0, "dropped_pct": drops["dropped_pct"],
    "dropped_frames": 0, "actual_frames": 0, "audio_gap_count": 0, "api_p99_ms": 42.0,
    "peak_stack_gb": 2.8, "swap_pages_delta": 0, "swap_used_delta_mb": 0.0, "range_206": True, "backup_ok": True,
})
assert verdict == "FAIL", md
assert "| Dropped frames | 100.00% (0/0) | <= 2.0% | FAIL |" in md, md

try:
    m.compute_dropped_frames([0.0, 0.04], 0.0)
except ValueError:
    pass
else:
    raise AssertionError("non-positive fps must be rejected, not reported as 0%")
PY
  assert_eq "$rc" "0" "zero video frames fail the run"
}

case_api_errors_fail_p99() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - <<'PY' || rc=$?
import measure_recording_metrics as m

def passing(**overrides):
    data = {
        "packet_loss_pct": 0.1, "p95_jitter_ms": 12.0, "dropped_pct": 0.0, "dropped_frames": 0,
        "actual_frames": 1200, "audio_gap_count": 0, "api_p50_ms": 5.0, "api_p95_ms": 15.0,
        "api_p99_ms": 42.0, "peak_stack_gb": 2.8, "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
        "mode": "local", "stack_swap_peak_mb": 0.0, "stack_swap_by_container": {"c-eg": 0},
        "stack_swap_max_by_container": {"c-eg": 0}, "stack_swap_max_all_zero": True, "expected_containers": ["c-eg"],
        "stack_oom_by_container": {"c-eg": 0},
        "container_states_start": {"c-eg": {"running": True, "oom_killed": False, "started_at": "T0"}},
        "container_states_final": {"c-eg": {"running": True, "oom_killed": False, "started_at": "T0"}},
        "range_206": True, "backup_ok": True,
    }
    data.update(overrides)
    return data

assert m.render_report(passing())[1] == "PASS"

# A probe that failed (non-2xx or curl error) fails API p99 even when the latencies are fine.
md, verdict = m.render_report(passing(api_errors=2))
assert verdict == "FAIL", md
assert "| API p99 | 42.0 ms (p50 5.0 / p95 15.0) (errors: 2) | <= 250 ms, 0 errors | FAIL |" in md, md

md_only, verdict_only = m.render_report(passing(api_p99_ms=None, api_errors=1))
assert verdict_only == "FAIL", md_only
assert "| API p99 | N/A (errors: 1) |" in md_only, md_only

md_slow, verdict_slow = m.render_report(passing(api_p99_ms=251.0))
assert verdict_slow == "FAIL", md_slow
PY
  assert_eq "$rc" "0" "api errors fail the API criterion"
}

case_report_recommendation() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - "$TMPDIR_TEST" <<'PY' || rc=$?
import argparse
import contextlib
import io
import json
import sys
from pathlib import Path

import measure_recording as cli

tmp = Path(sys.argv[1])
PROM = """
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="1000"} 20
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="10000"} 45
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="30000"} 50
livekit_jitter_us_bucket{direction="incoming",type="VIDEO",le="+Inf"} 50
livekit_packet_loss_total{direction="incoming"} 0
livekit_packet_total{direction="incoming"} 1000
"""
LOADTEST = "│ Total  │ 2/2    │ 1.2Mbps │ 0 (0%)          │ 0     │\n"
CLEAN_CTR = {"mem_bytes": 1024**3, "swap_peak_bytes": 0, "swap_bytes": 0, "swap_max_bytes": 0, "oom": 0, "oom_kill": 0}
STATE = {"c-eg": {"running": True, "oom_killed": False, "started_at": "2026-01-01T00:00:00Z"}}
HOST_SWAP = {"swap_pages": 8602, "swap_used_kb": 34304}
SAMPLE = {"ts": 100.0, "host_swap": HOST_SWAP, "container_states": STATE,
          "containers": {"c-eg": {**CLEAN_CTR, "usage_usec": 1000, "nr_throttled": 0, "throttled_usec": 0}}}
FINAL_SAMPLE = {"ts": 105.0, "host_swap": HOST_SWAP, "final": True, "container_states": STATE,
                "containers": {"c-eg": dict(CLEAN_CTR)}}

def run(name, *, prom, containers, api_errors):
    d = tmp / name
    d.mkdir()
    meta = d / "meta.json"
    meta.write_text(json.dumps({"run_id": name, "mode": "local", "stack_mem_gb": 8, "stop_upload_s": 1.0,
                                "hash_s": 0.5, "backup_s": 2.0, "backup_ok": True, "range_206": True,
                                "limits_mb": {"c-eg": 2560}}))
    mp4 = d / "mp4.json"
    mp4.write_text(json.dumps({"size_mb": 12.0, "duration_s": 60.0, "bitrate_kbps": 1500.0, "actual_frames": 1200,
                               "dropped_frames": 0, "dropped_pct": 0.0, "audio_gap_count": 0,
                               "audio_max_gap_ms": 0.0, "faststart": True, "boxes": []}))
    samples = d / "samples.jsonl"
    samples.write_text(json.dumps(SAMPLE) + "\n" + json.dumps(FINAL_SAMPLE) + "\n" if containers else "")
    swap = d / "swap.json"
    swap.write_text(json.dumps({"swap_pages": 0, "swap_used_kb": 0}))
    lat = d / "lat.txt"
    lat.write_text("10.0\n20.0\n30.0\n")
    errs = d / "errs.txt"
    errs.write_text("1\n" * api_errors)
    prom_path = d / "prom.txt"
    prom_path.write_text(PROM)
    lt = d / "loadtest.out"
    lt.write_text(LOADTEST)
    ns = argparse.Namespace(meta=str(meta), mp4_json=str(mp4), samples=str(samples), swap_baseline=str(swap),
                            prom=str(prom_path) if prom else "", api_latencies=str(lat), api_errors=str(errs),
                            loadtests=[str(lt)])
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        assert cli.cmd_report(ns) == 0
    return buf.getvalue().strip().splitlines()

lines = run("pass", prom=True, containers=True, api_errors=0)
assert lines[-1] == "Recommendation: PASS (local limits held; the staging run decides 4 or 8 CPU)", lines[-1]
assert any("| Host swap | +33.5 MiB, 8602 pages (shared machine, other work included) | info | INFO |" in line for line in lines), lines
assert any("stack 0.0 MiB (container swap off)" in line for line in lines), lines

lines = run("fail", prom=True, containers=True, api_errors=2)
assert lines[-1] == "Recommendation: FAIL (thresholds exceeded; evaluate 8 CPU)", lines[-1]
assert any("(errors: 2)" in line for line in lines), lines

lines = run("incomplete", prom=False, containers=False, api_errors=0)
assert lines[-1] == ("Recommendation: INCOMPLETE (missing metrics: p95_jitter, peak_stack_memory, swap_delta, stack_oom; "
                     "cannot claim PASS)"), lines[-1]
assert any("| Swap delta | N/A | 0 | N/A |" in line for line in lines), lines
PY
  assert_eq "$rc" "0" "report recommendation line"
}

case_start_egress_s3_override() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - <<'PY' || rc=$?
import argparse
import contextlib
import io
import os

import measure_recording as cli

sent = []

def fake_twirp(base_url, method, body, token, timeout=20.0):
    sent.append(body)
    return {"egress_id": "EG_test"}

cli.twirp_call = fake_twirp
os.environ["LIVEKIT_API_KEY"] = "key"
os.environ["LIVEKIT_API_SECRET"] = "secret"

def args(omit):
    return argparse.Namespace(livekit_url="https://lk.example", room="room", width=1280, height=720, fps=20,
                              video_bitrate=1200, audio_bitrate=128, filepath="egress/measure/run.mp4",
                              s3_endpoint="https://s3.example:8444", s3_bucket="achilles-stg",
                              s3_region="ap-southeast-3", omit_s3_override=omit)

# Omitted override: the request carries no s3 block and needs no admin S3 credentials.
os.environ.pop("S3_ACCESS_KEY_ID", None)
os.environ.pop("S3_SECRET_ACCESS_KEY", None)
with contextlib.redirect_stdout(io.StringIO()) as out:
    assert cli.cmd_start_egress(args(True)) == 0
assert out.getvalue().strip() == "EG_test", out.getvalue()
file_output = sent[-1]["file_outputs"][0]
assert "s3" not in file_output, file_output
assert file_output["filepath"] == "egress/measure/run.mp4" and file_output["disable_manifest"] is True, file_output

# Explicit override: the request carries the S3 block with the given endpoint, bucket and region.
os.environ["S3_ACCESS_KEY_ID"] = "ak"
os.environ["S3_SECRET_ACCESS_KEY"] = "sk"
with contextlib.redirect_stdout(io.StringIO()):
    assert cli.cmd_start_egress(args(False)) == 0
s3 = sent[-1]["file_outputs"][0]["s3"]
assert s3["endpoint"] == "https://s3.example:8444" and s3["bucket"] == "achilles-stg", s3
assert s3["region"] == "ap-southeast-3" and s3["access_key"] == "ak", s3
PY
  assert_eq "$rc" "0" "start-egress S3 override"
}

wait_for_socket() {
  local sock="$1" tries=0
  while [ ! -S "$sock" ]; do
    tries=$((tries + 1))
    [ "$tries" -le 50 ] || return 1
    sleep 0.1
  done
}

case_stream_h264_loop() {
  local dir="$TMPDIR_TEST/stream" sock stop fixture pid srv_rc rc=0 out tries=0
  mkdir -p "$dir"
  sock="$dir/screen.sock"; stop="$dir/stop"; fixture="$dir/screen.h264"
  # 150001 bytes with a period of 251: 64 KiB chunks end mid-period, and the last chunk is short.
  python3 -B -c 'import sys; sys.stdout.buffer.write(bytes(i % 251 for i in range(150001)))' >"$fixture"
  # A stale regular file where the socket goes: the helper must replace it.
  : >"$sock"

  python3 -B "$LIB_DIR/measure_recording.py" stream-h264-loop --file "$fixture" --socket "$sock" --stop-file "$stop" &
  pid=$!
  if ! wait_for_socket "$sock"; then
    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null || true
    fail "socket never appeared at $sock"
    return
  fi

  # The client reads more than 3x the file length over one connection, and the bytes repeat the file exactly.
  out="$(python3 -B - "$sock" "$stop" "$fixture" <<'PY' 2>&1
import os
import socket
import sys
from pathlib import Path

sock_path, stop_path, fixture_path = sys.argv[1:4]
payload = Path(fixture_path).read_bytes()
want = 3 * len(payload) + 1
mode = os.stat(sock_path).st_mode & 0o777
if mode != 0o666:
    sys.exit(f"socket mode is {oct(mode)}, want 0o666 so livekit-cli (uid 65534) can connect")
c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
c.settimeout(5)
c.connect(sock_path)
got = bytearray()
while len(got) < want:
    chunk = c.recv(65536)
    if not chunk:
        sys.exit(f"stream ended after {len(got)} bytes, want more than {want - 1}")
    got += chunk
if bytes(got) != (payload * (len(got) // len(payload) + 1))[: len(got)]:
    sys.exit("stream bytes are not the fixture repeated")
# Touching the stop file ends the stream: the server closes the connection, so read until EOF.
Path(stop_path).touch()
tail = 0
while True:
    chunk = c.recv(65536)
    if not chunk:
        break
    tail += len(chunk)
print(f"read={len(got)} tail={tail}")
PY
  )" || rc=$?
  assert_eq "$rc" "0" "stream client exit code: $out"
  assert_contains "$out" "read="

  while kill -0 "$pid" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -gt 50 ]; then kill -9 "$pid" 2>/dev/null; fail "stream helper still running 5s after the stop file"; break; fi
    sleep 0.1
  done
  wait "$pid" && srv_rc=0 || srv_rc=$?
  assert_eq "$srv_rc" "0" "stream helper exit code after stop file"
  [ ! -e "$sock" ] || fail "socket file left behind after clean exit"

  # SIGTERM from the script's cleanup also exits cleanly and removes the socket.
  local sock2="$dir/term.sock" stop2="$dir/term.stop"
  python3 -B "$LIB_DIR/measure_recording.py" stream-h264-loop --file "$fixture" --socket "$sock2" --stop-file "$stop2" &
  pid=$!
  if ! wait_for_socket "$sock2"; then
    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null || true
    fail "socket never appeared for the SIGTERM case"
    return
  fi
  kill -TERM "$pid"
  wait "$pid" && srv_rc=0 || srv_rc=$?
  assert_eq "$srv_rc" "0" "stream helper exit code after SIGTERM"
  [ ! -e "$sock2" ] || fail "socket file left behind after SIGTERM"

  # An empty file is refused before any socket is created.
  : >"$dir/empty.h264"
  rc=0; out="$(python3 -B "$LIB_DIR/measure_recording.py" stream-h264-loop --file "$dir/empty.h264" \
    --socket "$dir/empty.sock" --stop-file "$stop" 2>&1)" || rc=$?
  [ "$rc" -ne 0 ] || fail "expected a non-zero exit for an empty H.264 file"
  assert_contains "$out" "empty H.264 file"
  [ ! -e "$dir/empty.sock" ] || fail "socket created for an empty H.264 file"
}

case_api_probe_status() {
  local dir="$TMPDIR_TEST/api" port srv_pid lat errs port_file tries=0
  mkdir -p "$dir"
  port_file="$dir/port"
  # A local HTTP server: /ok answers 200, anything else answers 503.
  python3 -B - >"$port_file" <<'PY' &
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/ok" else 503)
        self.send_header("Content-Length", "0")
        self.end_headers()
    def log_message(self, *args):
        pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
print(srv.server_address[1], flush=True)
srv.serve_forever()
PY
  srv_pid=$!
  while [ ! -s "$port_file" ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 50 ]; then kill "$srv_pid" 2>/dev/null; fail "test HTTP server did not start"; return; fi
    sleep 0.1
  done
  port="$(head -n1 "$port_file")"

  # Run the real run_api_loop from the script for one URL and return the counts of both files.
  # shellcheck disable=SC2034 # the globals below are read by run_api_loop, which the eval defines
  probe_url() {
    eval "$(sed -n '/^run_api_loop() {/,/^}/p' "$SCRIPT")"
    WORKDIR="$dir"; STOP_FILE="$dir/stop"; CA_ARGS=(); BG_PIDS=(); API_URL="$1"
    rm -f "$STOP_FILE"
    run_api_loop
    sleep 1.2
    touch "$STOP_FILE"
    wait "${BG_PIDS[@]}" 2>/dev/null || true
    lat="$(wc -l <"$dir/api_latencies.txt")"; errs="$(wc -l <"$dir/api_errors.txt")"
  }

  probe_url "http://127.0.0.1:${port}/ok"
  [ "$lat" -ge 1 ] || fail "2xx probes recorded no latency"
  assert_eq "$errs" "0" "2xx probes recorded errors"

  probe_url "http://127.0.0.1:${port}/bad"
  assert_eq "$lat" "0" "503 probes recorded a latency"
  [ "$errs" -ge 1 ] || fail "503 probes recorded no error"

  # Connection refused on a closed port (curl exit 7) is also one error per probe, never a latency.
  probe_url "http://127.0.0.1:1/unreachable"
  assert_eq "$lat" "0" "refused connections recorded a latency"
  [ "$errs" -ge 1 ] || fail "refused connections recorded no error"

  kill "$srv_pid" 2>/dev/null || true
  wait "$srv_pid" 2>/dev/null || true
}

case_audio_stream_absence() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - "$TMPDIR_TEST" <<'PY' || rc=$?
import json
import struct
import subprocess
import sys
from pathlib import Path

import measure_recording_metrics as m

tmp = Path(sys.argv[1])
mp4 = tmp / "audio-test.mp4"

def write_box(fh, name, payload_len):
    fh.write(struct.pack(">I4s", 8 + payload_len, name) + b"\x00" * payload_len)

with mp4.open("wb") as fh:
    write_box(fh, b"ftyp", 4)
    write_box(fh, b"moov", 8)
    write_box(fh, b"mdat", 16)

state = {"audio": "", "audio_rc": 0, "sil_rc": 0, "sil_err": "", "packets": ""}

def fake_run(cmd, capture_output=True, text=True, check=False, **kwargs):
    joined = " ".join(cmd)
    if cmd[0] == "ffmpeg":
        return subprocess.CompletedProcess(cmd, state["sil_rc"], stdout="", stderr=state["sil_err"])
    if "packet=pts_time" in joined:
        return subprocess.CompletedProcess(cmd, 0, stdout=state["packets"], stderr="")
    if "stream=codec_type" in joined:
        return subprocess.CompletedProcess(cmd, state["audio_rc"], stdout=state["audio"], stderr="")
    if "format=duration" in joined:
        fmt = {"duration": "2.0", "size": str(mp4.stat().st_size), "bit_rate": "1000000"}
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"format": fmt}), stderr="")
    if "best_effort_timestamp_time" in joined:
        return subprocess.CompletedProcess(cmd, 0, stdout="0.0\n0.05\n0.1\n", stderr="")
    raise AssertionError(f"unexpected command: {cmd}")

def passing(**overrides):
    data = {
        "packet_loss_pct": 0.1, "p95_jitter_ms": 12.0, "dropped_pct": 0.0, "dropped_frames": 0,
        "actual_frames": 1200, "audio_gap_count": 0, "audio_max_gap_ms": 0.0,
        "api_p50_ms": 5.0, "api_p95_ms": 15.0, "api_p99_ms": 42.0,
        "peak_stack_gb": 2.8, "stack_mem_gb": 8, "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
        "mode": "local", "stack_swap_peak_mb": 0.0, "stack_swap_by_container": {"c-eg": 0},
        "stack_swap_max_by_container": {"c-eg": 0}, "stack_swap_max_all_zero": True, "expected_containers": ["c-eg"],
        "stack_oom_by_container": {"c-eg": 0},
        "container_states_start": {"c-eg": {"running": True, "oom_killed": False, "started_at": "T0"}},
        "container_states_final": {"c-eg": {"running": True, "oom_killed": False, "started_at": "T0"}},
        "range_206": True, "backup_ok": True,
    }
    data.update(overrides)
    return data

orig_run = m.subprocess.run
m.subprocess.run = fake_run
try:
    # No audio stream: silencedetect succeeding with no gaps must not score 0/PASS.
    state.update(audio="", audio_rc=0, sil_rc=0, sil_err="")
    res = m.analyze_mp4_file(str(mp4), 20.0)
    assert res["audio_gap_count"] is None and res["audio_max_gap_ms"] is None, res
    assert res["audio_error"] == "no audio stream", res
    md, verdict = m.render_report(passing(
        audio_gap_count=res["audio_gap_count"], audio_max_gap_ms=res["audio_max_gap_ms"],
        audio_error=res["audio_error"]))
    assert verdict == "FAIL", md
    assert "| Audio gaps (>=100ms) | error: no audio stream | 0 | FAIL |" in md, md

    # Audio present but silencedetect fails: also FAIL, never 0 gaps.
    state.update(audio="audio\n", audio_rc=0, sil_rc=1, sil_err="", packets="0.0,0.05\n0.05,0.05\n")
    res = m.analyze_mp4_file(str(mp4), 20.0)
    assert res["audio_gap_count"] is None and res["audio_error"] == "silencedetect failed", res
    md, verdict = m.render_report(passing(
        audio_gap_count=res["audio_gap_count"], audio_max_gap_ms=res["audio_max_gap_ms"],
        audio_error=res["audio_error"]))
    assert verdict == "FAIL", md
    assert "error: silencedetect failed" in md and "| FAIL |" in md, md

    # Positive control: audio present, silencedetect ok, no gaps -> PASS.
    state.update(audio="audio\n", audio_rc=0, sil_rc=0, sil_err="", packets="0.0,0.05\n0.05,0.05\n")
    res = m.analyze_mp4_file(str(mp4), 20.0)
    assert res["audio_gap_count"] == 0 and res["audio_error"] is None, res
    md, verdict = m.render_report(passing(audio_gap_count=res["audio_gap_count"],
                                          audio_max_gap_ms=res["audio_max_gap_ms"],
                                          audio_error=res["audio_error"]))
    assert verdict == "PASS", md
finally:
    m.subprocess.run = orig_run

# No audio_error and no measurement: INCOMPLETE, not FAIL and not PASS.
md, verdict = m.render_report(passing(audio_gap_count=None, audio_max_gap_ms=None))
assert verdict == "INCOMPLETE", md
assert "audio_gaps" in m.missing_criteria(passing(audio_gap_count=None, audio_max_gap_ms=None))
PY
  assert_eq "$rc" "0" "audio absence / silencedetect failure fails"
}

case_cleanup_waits_before_s3_delete() {
  local dir="$TMPDIR_TEST/cleanup" fakebin="$TMPDIR_TEST/cleanup-bin" order="$TMPDIR_TEST/cleanup-order.log"
  local out="" rc=0 stop_line wait_line curl_line
  mkdir -p "$dir" "$fakebin"
  cat >"$fakebin/curl" <<'FAKECURL'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$CLEANUP_LOG"
cat >/dev/null
printf '%s' "${CURL_CODE:-204}"
FAKECURL
  cat >"$fakebin/docker" <<'FAKEDOCKER2'
#!/usr/bin/env bash
exit 0
FAKEDOCKER2
  cat >"$dir/helper.py" <<'PYHELPER'
import os
import sys

with open(os.environ["CLEANUP_LOG"], "a", encoding="utf-8") as fh:
    fh.write("helper " + " ".join(sys.argv[1:]) + "\n")
PYHELPER
  chmod +x "$fakebin/curl" "$fakebin/docker"

  # shellcheck disable=SC2034 # the globals below are read by cleanup, which the eval defines
  run_cleanup() {
    local code="$1" stopped="${2:-0}" terminal="${3:-0}"
    : >"$order"
    out="$(
      (
        export PATH="$fakebin:$PATH"
        export CLEANUP_LOG="$order" CURL_CODE="$code"
        HELPER_PY="$dir/helper.py"
        STOP_FILE="$dir/stop"; WORKDIR="$dir/work"; mkdir -p "$WORKDIR"
        BG_PIDS=(); CONTAINERS_CREATED=(); SAMPLER_PID=""
        EGRESS_ID="EG_test"; EGRESS_STOPPED="$stopped"; EGRESS_TERMINAL="$terminal"; LIVEKIT_URL="https://lk.example:8443"
        MODE="target"; KEEP_S3_OBJECT=0; S3_REGION="us-east-1"
        S3_ENDPOINT="https://s3.example:8444"; S3_BUCKET="bkt"; MP4_KEY="egress/measure/run.mp4"
        PREFIX="achilles-w3119-meas"; NET_NAME="net"; CA_ARGS=()
        # shellcheck disable=SC2329 # invoked indirectly by the eval-defined cleanup
        curl_s3_auth() { printf 'user = "a:b"\n'; }
        # shellcheck disable=SC2329 # invoked indirectly by the eval-defined cleanup
        log() { printf '[test] %s\n' "$*" >&2; }
        eval "$(sed -n '/^cleanup() {/,/^}/p' "$SCRIPT")"
        cleanup
      ) 2>&1
    )" || rc=$?
  }

  # A failed DELETE (403) warns on stderr, and the order is stop -> wait -> delete.
  run_cleanup 403
  assert_eq "$rc" "0" "cleanup subshell exit with 403 delete"
  stop_line="$(grep -n 'stop-egress' "$order" | head -n1 | cut -d: -f1)"
  wait_line="$(grep -n 'wait-egress.*EGRESS_COMPLETE,EGRESS_FAILED,EGRESS_ABORTED' "$order" | head -n1 | cut -d: -f1)"
  curl_line="$(grep -n 'curl .*DELETE' "$order" | head -n1 | cut -d: -f1)"
  [ -n "$stop_line" ] && [ -n "$wait_line" ] && [ -n "$curl_line" ] || fail "cleanup order log incomplete: $(cat "$order")"
  if [ -n "$stop_line" ] && [ -n "$wait_line" ] && [ -n "$curl_line" ]; then
    [ "$stop_line" -lt "$wait_line" ] && [ "$wait_line" -lt "$curl_line" ] || fail "wait-egress must run before S3 DELETE: $(cat "$order")"
  fi
  assert_contains "$out" "warning: S3 DELETE https://s3.example:8444/bkt/egress/measure/run.mp4 returned HTTP 403"

  # A 2xx DELETE is silent.
  rc=0
  run_cleanup 204
  assert_eq "$rc" "0" "cleanup subshell exit with 204 delete"
  case "$out" in *"warning: S3 DELETE"*) fail "2xx S3 DELETE must not warn: $out" ;; esac

  # Interrupted between stop-egress and wait-egress (STOPPED=1, TERMINAL=0): cleanup must
  # still wait for a terminal state before the S3 DELETE, without stopping again.
  rc=0
  run_cleanup 204 1 0
  assert_eq "$rc" "0" "cleanup subshell exit when interrupted during wait-egress"
  stop_line="$(grep -n 'stop-egress' "$order" | head -n1 | cut -d: -f1)"
  wait_line="$(grep -n 'wait-egress.*EGRESS_COMPLETE,EGRESS_FAILED,EGRESS_ABORTED' "$order" | head -n1 | cut -d: -f1)"
  curl_line="$(grep -n 'curl .*DELETE' "$order" | head -n1 | cut -d: -f1)"
  [ -z "$stop_line" ] || fail "cleanup must not stop again when EGRESS_STOPPED=1: $(cat "$order")"
  [ -n "$wait_line" ] && [ -n "$curl_line" ] || fail "cleanup during wait-egress must still call wait-egress: $(cat "$order")"
  if [ -n "$wait_line" ] && [ -n "$curl_line" ]; then
    [ "$wait_line" -lt "$curl_line" ] || fail "wait-egress must run before S3 DELETE when TERMINAL=0: $(cat "$order")"
  fi

  # Egress already terminal (TERMINAL=1): no second wait is needed before the DELETE.
  rc=0
  run_cleanup 204 1 1
  assert_eq "$rc" "0" "cleanup subshell exit when egress already terminal"
  wait_line="$(grep -n 'wait-egress' "$order" | head -n1 | cut -d: -f1)"
  curl_line="$(grep -n 'curl .*DELETE' "$order" | head -n1 | cut -d: -f1)"
  [ -z "$wait_line" ] || fail "cleanup must not wait again when EGRESS_TERMINAL=1: $(cat "$order")"
  [ -n "$curl_line" ] || fail "cleanup must still delete the S3 object when terminal: $(cat "$order")"
}

case_audio_timestamp_gaps() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - "$TMPDIR_TEST" <<'PY' || rc=$?
import json
import struct
import subprocess
import sys
from pathlib import Path

import measure_recording_metrics as m

tmp = Path(sys.argv[1])

# Pure helper: truncated audio (ends at 4s in a 10s video) is one trailing gap.
early_end = m.compute_audio_timestamp_gaps([(0.0, 1.0), (1.0, 1.0), (2.0, 1.0), (3.0, 1.0)], 0.0, 10.0)
assert early_end["gap_count"] == 1, early_end
assert abs(early_end["max_gap_ms"] - 6000.0) < 1e-6, early_end

# Late-starting audio (first packet at 5s) is one leading gap.
late_start = m.compute_audio_timestamp_gaps([(5.0, 1.0), (6.0, 1.0), (7.0, 1.0), (8.0, 1.0), (9.0, 1.0)], 0.0, 10.0)
assert late_start["gap_count"] == 1, late_start
assert abs(late_start["max_gap_ms"] - 5000.0) < 1e-6, late_start

# A 2s hole between consecutive audio packets is one internal gap.
hole = m.compute_audio_timestamp_gaps([(0.0, 1.0), (1.0, 1.0), (4.0, 1.0), (5.0, 1.0)], 0.0, 6.0)
assert hole["gap_count"] == 1, hole
assert abs(hole["max_gap_ms"] - 2000.0) < 1e-6, hole

# Continuous audio covering the video span has no gaps.
continuous = m.compute_audio_timestamp_gaps([(0.0, 1.0), (1.0, 1.0), (2.0, 1.0), (3.0, 1.0)], 0.0, 4.0)
assert continuous == {"gap_count": 0, "max_gap_ms": 0.0, "gaps_s": []}, continuous

# Sub-threshold holes (<100ms) do not count.
tiny = m.compute_audio_timestamp_gaps([(0.0, 1.0), (1.05, 1.0)], 0.0, 2.05)
assert tiny["gap_count"] == 0, tiny

# analyze_mp4_file combines packet gaps with silencedetect: truncated audio fails
# even when silencedetect reports no silent samples.
mp4 = tmp / "ts-gaps.mp4"

def write_box(fh, name, payload_len):
    fh.write(struct.pack(">I4s", 8 + payload_len, name) + b"\x00" * payload_len)

with mp4.open("wb") as fh:
    write_box(fh, b"ftyp", 4)
    write_box(fh, b"moov", 8)
    write_box(fh, b"mdat", 16)

state = {"packets": "0.0,1.0\n1.0,1.0\n2.0,1.0\n3.0,1.0\n"}

def fake_run(cmd, capture_output=True, text=True, check=False, **kwargs):
    joined = " ".join(cmd)
    if cmd[0] == "ffmpeg":
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
    if "packet=pts_time" in joined:
        return subprocess.CompletedProcess(cmd, 0, stdout=state["packets"], stderr="")
    if "stream=codec_type" in joined:
        return subprocess.CompletedProcess(cmd, 0, stdout="audio\n", stderr="")
    if "format=duration" in joined:
        fmt = {"duration": "10.0", "size": str(mp4.stat().st_size), "bit_rate": "1000000"}
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"format": fmt}), stderr="")
    if "best_effort_timestamp_time" in joined:
        return subprocess.CompletedProcess(cmd, 0, stdout="0.0\n9.95\n", stderr="")
    raise AssertionError(f"unexpected command: {cmd}")

def passing(**overrides):
    data = {
        "packet_loss_pct": 0.1, "p95_jitter_ms": 12.0, "dropped_pct": 0.0, "dropped_frames": 0,
        "actual_frames": 1200, "audio_gap_count": 0, "audio_max_gap_ms": 0.0,
        "api_p50_ms": 5.0, "api_p95_ms": 15.0, "api_p99_ms": 42.0,
        "peak_stack_gb": 2.8, "stack_mem_gb": 8, "swap_pages_delta": 0, "swap_used_delta_mb": 0.0,
        "range_206": True, "backup_ok": True,
    }
    data.update(overrides)
    return data

orig_run = m.subprocess.run
m.subprocess.run = fake_run
try:
    res = m.analyze_mp4_file(str(mp4), 20.0)
    assert res["audio_error"] is None, res
    assert res["audio_gap_count"] == 1, res
    assert abs(res["audio_max_gap_ms"] - 5950.0) < 1e-6, res
    md, verdict = m.render_report(passing(
        audio_gap_count=res["audio_gap_count"], audio_max_gap_ms=res["audio_max_gap_ms"],
        audio_error=res["audio_error"]))
    assert verdict == "FAIL", md

    # No audio packets at all: an error, never 0 gaps.
    state["packets"] = ""
    res = m.analyze_mp4_file(str(mp4), 20.0)
    assert res["audio_gap_count"] is None and res["audio_max_gap_ms"] is None, res
    assert res["audio_error"] == "no audio packets", res
finally:
    m.subprocess.run = orig_run
PY
  assert_eq "$rc" "0" "audio timestamp gaps counted"
}

case_swap_oom_rules() {
  local rc=0
  PYTHONPATH="$LIB_DIR" python3 -B - "$TMPDIR_TEST" <<'PY' || rc=$?
import json
import sys
from pathlib import Path

import measure_recording_memory as mem
import measure_recording_metrics as m

tmp = Path(sys.argv[1])
NAMES = ["c-a", "c-b"]
def st(**kw):
    return {"running": True, "oom_killed": False, "started_at": "T0", **kw}
def clean(**over):
    data = {
        "mode": "local", "packet_loss_pct": 0.1, "p95_jitter_ms": 12.0, "dropped_pct": 0.0,
        "dropped_frames": 0, "actual_frames": 1200, "audio_gap_count": 0, "audio_max_gap_ms": 0.0,
        "api_p50_ms": 5.0, "api_p95_ms": 15.0, "api_p99_ms": 42.0, "peak_stack_gb": 2.8, "stack_mem_gb": 8,
        "swap_pages_delta": 0, "swap_used_delta_mb": 0.0, "stack_swap_peak_mb": 0.0,
        "stack_swap_by_container": {n: 0 for n in NAMES}, "stack_swap_max_by_container": {n: 0 for n in NAMES},
        "stack_swap_max_all_zero": True, "expected_containers": list(NAMES),
        "stack_oom_by_container": {n: 0 for n in NAMES},
        "container_states_start": {n: st() for n in NAMES}, "container_states_final": {n: st() for n in NAMES},
        "range_206": True, "backup_ok": True,
    }
    data.update(over)
    return data

# Pure helpers: observed swap/OOM fails first, incomplete coverage is None.
assert mem.stack_swap_pass({"c-a": 1}, {"c-a", "c-b"}) is False
assert mem.stack_swap_pass({"c-a": 0}, {"c-a", "c-b"}) is None
assert mem.stack_oom_pass({"c-a": 0}, {"c-a": st()}, {"c-a": st(oom_killed=True)}, {"c-a"}) is False

# 1. Local PASS with host swap on the shared machine (recommendation covered by report case).
md1, v1 = m.render_report(clean(swap_used_delta_mb=33.5, swap_pages_delta=8602))
assert v1 == "PASS", md1
assert "| Host swap | +33.5 MiB, 8602 pages (shared machine, other work included) | info | INFO |" in md1, md1
assert "| Swap delta | stack 0.0 MiB (container swap off) | 0 | PASS |" in md1, md1
assert "| OOM kills / restarts | 0 kills / 0 restarts | 0 | PASS |" in md1, md1

# 2. Same data strict (target or omitted mode) fails on host swap.
for strict in (clean(mode="target", swap_used_delta_mb=33.5, swap_pages_delta=8602),
               {k: v for k, v in clean(swap_used_delta_mb=33.5, swap_pages_delta=8602).items() if k != "mode"}):
    assert m.render_report(strict)[1] == "FAIL", strict.get("mode")

# 3. swap_peak above zero fails even after current swap returns to zero.
zero = {"swap_peak_bytes": 0, "swap_bytes": 0, "swap_max_bytes": 0, "oom": 0, "oom_kill": 0}
peak = {**zero, "swap_peak_bytes": 5 * 1024**2}
rows = [
    {"ts": 1.0, "host_swap": {"swap_pages": 0, "swap_used_kb": 0}, "container_states": {n: st() for n in NAMES},
     "containers": {"c-a": peak, "c-b": zero}},
    {"ts": 2.0, "host_swap": {"swap_pages": 0, "swap_used_kb": 0}, "final": True, "container_states": {n: st() for n in NAMES},
     "containers": {"c-a": zero, "c-b": zero}},
]
peak_file = tmp / "peak-samples.jsonl"
peak_file.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
summ = m.summarize_samples(str(peak_file), {"swap_pages": 0, "swap_used_kb": 0}, {"c-a": 100, "c-b": 100})
assert summ["stack_swap_by_container"]["c-a"] == 5 * 1024**2, summ
from_summ = clean(stack_swap_peak_mb=summ["stack_swap_peak_mb"], stack_swap_by_container=summ["stack_swap_by_container"],
                  stack_swap_max_by_container=summ["stack_swap_max_by_container"],
                  stack_swap_max_all_zero=summ["stack_swap_max_all_zero"], stack_oom_by_container=summ["stack_oom_by_container"],
                  container_states_start=summ["container_states_start"], container_states_final=summ["container_states_final"],
                  expected_containers=summ["expected_containers"])
assert m.render_report(from_summ)[1] == "FAIL", from_summ

# 4. One of two expected containers missing swap data is INCOMPLETE.
assert m.render_report(clean(stack_swap_by_container={"c-a": 0}, stack_swap_peak_mb=None))[1] == "INCOMPLETE"
assert "swap_delta" in m.missing_criteria(clean(stack_swap_by_container={"c-a": 0}, stack_swap_peak_mb=None))

# 5. Swap above zero beside a missing container is FAIL, not INCOMPLETE.
assert m.render_report(clean(stack_swap_by_container={"c-a": 5 * 1024**2}, stack_swap_peak_mb=5.0))[1] == "FAIL"

# 6. An OOM kill fails even while the container is still running.
md6, v6 = m.render_report(clean(stack_oom_by_container={"c-a": 1, "c-b": 0}))
assert v6 == "FAIL", md6
assert "| OOM kills / restarts | 1 kills / 0 restarts | 0 | FAIL |" in md6, md6

# 7. A restart (started_at change) or a stopped final container fails.
restarted = {n: st() for n in NAMES}; restarted["c-a"] = st(started_at="T1")
assert m.render_report(clean(container_states_final=restarted))[1] == "FAIL"
stopped = {n: st() for n in NAMES}; stopped["c-b"] = st(running=False)
assert m.render_report(clean(container_states_final=stopped))[1] == "FAIL"

# 8. Missing final container states (sampler died mid-run) is INCOMPLETE.
assert m.render_report(clean(container_states_final={}))[1] == "INCOMPLETE"
assert "stack_oom" in m.missing_criteria(clean(container_states_final={}))

# 9. Missing cgroup swap files omit keys instead of defaulting to zero.
assert mem.read_container_states([]) == {}
cg = tmp / "cg"; cg.mkdir()
assert mem.read_cgroup_memory(str(cg)) == {}
(cg / "memory.swap.peak").write_text("1048576\n", encoding="utf-8")
(cg / "memory.swap.current").write_text("0\n", encoding="utf-8")
(cg / "memory.swap.max").write_text("max\n", encoding="utf-8")
(cg / "memory.events").write_text("oom 0\nmax 7\noom_kill 1\nlow 0\n", encoding="utf-8")
assert mem.read_cgroup_memory(str(cg)) == {"swap_peak_bytes": 1048576, "swap_bytes": 0, "swap_max_bytes": -1, "oom": 0, "oom_kill": 1}
(cg / "memory.swap.max").write_text("2684354560\n", encoding="utf-8")
assert mem.read_cgroup_memory(str(cg))["swap_max_bytes"] == 2684354560
PY
  assert_eq "$rc" "0" "swap and oom rules"
}

run_case "help flag" case_help
run_case "dry-run local" case_dry_run_local
run_case "dry-run target" case_dry_run_target
run_case "dry-run target egress s3 override" case_dry_run_target_egress_s3
run_case "env-file region honoured" case_env_file_region
run_case "invalid args rejected" case_invalid_args
run_case "python metrics & report" case_python_metrics_and_report
run_case "swap criterion" case_swap_criterion
run_case "unmeasured metrics never pass" case_verdict_never_pass_when_unmeasured
run_case "zero video frames fail" case_zero_video_frames_fail
run_case "api errors fail p99" case_api_errors_fail_p99
run_case "report recommendation line" case_report_recommendation
run_case "start-egress s3 override" case_start_egress_s3_override
run_case "stream h264 loop over unix socket" case_stream_h264_loop
run_case "api probe status and curl exit" case_api_probe_status
run_case "audio absence fails" case_audio_stream_absence
run_case "cleanup waits before s3 delete" case_cleanup_waits_before_s3_delete
run_case "audio timestamp gaps" case_audio_timestamp_gaps
run_case "swap and oom rules" case_swap_oom_rules

echo "measure_recording_test: ${passed} passed, ${failures} failed"
[ "$failures" -eq 0 ]
