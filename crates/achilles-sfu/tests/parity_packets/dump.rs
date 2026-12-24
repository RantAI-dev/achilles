//! The whole dump of part `forwarder`: that of part `forwarderalloc`, the fields the packets change
//! and what the send clock keeps.

use achilles_sfu::codecmunger::NullDebugState;
use achilles_sfu::forwarder::{CodecMungerDebugState, RefInfo, SenderReport, VideoLayerMode};
use achilles_sfu::send_clock::{SendClock, SendClockDebugState};
use serde_json::{Value, json};

use super::Replay;
use super::common::forwarder::{PacketHalf, dump};
use super::common::{rtp, vp8};

pub fn whole(replay: &Replay) -> Value {
    let (mut dumped, packets) = dump(&replay.forwarder);
    let PacketHalf {
        mime,
        clock_rate,
        kind,
        skip_reference_ts,
        disable_opportunistic_allocation,
        last_ssrc,
        last_reference_payload_type,
        last_switch_ext_incoming_ts,
        reference_layer_spatial,
        dummy_start_ts_offset,
        ref_infos,
        ref_video_layer_mode,
        temporal_layer_selector,
        started,
        pre_start_time,
        start_pending,
        ext_first_ts,
        packet_temporal,
        rtp_munger,
        codec_munger,
    } = packets;
    // Set when the forwarder is built or its codec determined, and not recorded.
    assert_eq!(
        (mime, clock_rate, kind, disable_opportunistic_allocation),
        (Some(replay.mime), replay.clock_rate, replay.kind, false),
        "a field no dump has moved"
    );
    dumped["vls"]["tls"] = json!(temporal_layer_selector);
    let more = json!({
        "now": replay.now,
        "started": started,
        "pre_start_time": pre_start_time,
        "start_pending": start_pending,
        "ext_first_ts": ext_first_ts,
        "last_ssrc": last_ssrc,
        "last_reference_payload_type": last_reference_payload_type,
        "last_switch_ext_incoming_ts": last_switch_ext_incoming_ts,
        "reference_layer_spatial": reference_layer_spatial,
        "dummy_start_ts_offset": dummy_start_ts_offset,
        "ref_infos": ref_infos.map(ref_info_value),
        "ref_video_layer_mode": layer_mode_value(ref_video_layer_mode),
        "skip_reference_ts": skip_reference_ts,
        "packet_temporal": packet_temporal,
        "rtp_munger": rtp::munger_value(rtp_munger),
        "codec_munger": codec_munger_value(codec_munger),
        "stats": stats_value(&replay.clock),
    });
    for (key, value) in more.as_object().unwrap() {
        let twice = dumped
            .as_object_mut()
            .unwrap()
            .insert(key.clone(), value.clone());
        assert_eq!(twice, None, "{key} stands in both halves of the dump");
    }
    dumped
}

fn codec_munger_value(state: CodecMungerDebugState) -> Value {
    match state {
        CodecMungerDebugState::Null(NullDebugState { seeded_state }) => {
            // no step seeds it, and its dump is empty
            assert_eq!(seeded_state, None);
            json!({})
        }
        CodecMungerDebugState::Vp8(state) => vp8::munger_value(state),
    }
}

fn ref_info_value(info: RefInfo) -> Value {
    let RefInfo {
        sender_report,
        ts_offset,
        is_ts_offset_valid,
    } = info;
    json!({
        "sender_report": report_value(sender_report),
        "ts_offset": ts_offset,
        "is_ts_offset_valid": is_ts_offset_valid,
    })
}

pub fn report_value(report: Option<SenderReport>) -> Value {
    let Some(report) = report else {
        return Value::Null;
    };
    let SenderReport {
        rtp_timestamp,
        rtp_timestamp_ext,
        ntp_timestamp,
        at,
        at_adjusted,
        packets,
        octets,
    } = report;
    assert_eq!(
        u64::from(rtp_timestamp),
        rtp_timestamp_ext & 0xFFFF_FFFF,
        "the short time of a report is the low half of the long one"
    );
    json!([
        ntp_timestamp,
        rtp_timestamp_ext,
        at,
        at_adjusted,
        packets,
        octets
    ])
}

fn layer_mode_value(mode: VideoLayerMode) -> Value {
    json!(match mode {
        VideoLayerMode::Unused => "unused",
        VideoLayerMode::OneSpatialLayerPerStream => "one_spatial_layer_per_stream",
        VideoLayerMode::MultipleSpatialLayersPerStream => "multiple_spatial_layers_per_stream",
        VideoLayerMode::OneSpatialLayerPerStreamIncompleteRtcpSr => {
            "one_spatial_layer_per_stream_incomplete_rtcp_sr"
        }
    })
}

fn stats_value(clock: &SendClock) -> Value {
    let SendClockDebugState {
        clock_rate,
        start_time,
        first_time,
        ext_start_ts,
    } = clock.debug_state();
    json!({
        "clock_rate": clock_rate,
        // the port has no flag, the first packet sets this value
        "initialized": ext_start_ts.is_some(),
        "start_time": start_time,
        "first_time": first_time,
        "ext_start_ts": ext_start_ts.unwrap_or(0),
    })
}
