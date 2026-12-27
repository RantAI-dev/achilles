//! The steps of part `forwarder`, with their outputs in the order of the README. The changes of the
//! dump, the last output of each, are not from here.

use achilles_sfu::codec::vp8::Vp8Descriptor;
use achilles_sfu::forwarder::{
    ForwardError, Forwarder, Mime, SenderReport, TranslationParams, VideoLayerMode,
};
use achilles_sfu::packet::PacketInfo;
use achilles_sfu::rtpmunger::{SnTs, TranslationParamsRtp};
use achilles_sfu::send_clock::SentPacket;
use serde_json::{Value, json};

use super::Replay;
use super::common::Step;
use super::common::forwarder as allocation;
use super::common::rtp;
use super::common::values::{flag, int, list, number, uint};
use super::common::vp8::{self, hex, unhex};
use super::dump::report_value;

/// Given to the port where Go drew no number. Asking for them shows in the outputs, using them in
/// the dump.
const NOT_DRAWN: (u16, u32) = (0xDEAD, 0xDEAD_BEEF);

pub fn call(replay: &mut Replay, step: &Step<'_>) -> Vec<Value> {
    let now = replay.now;
    let f = &mut replay.forwarder;
    match (step.name, step.inputs) {
        ("advance_to", [to]) => {
            replay.now = int(to);
            vec![]
        }
        ("get_translation_params", [layer, packet]) => {
            let payload = unhex(&list(packet)[5]);
            let packet = read_packet(packet, &payload, replay.mime);
            match f.get_translation_params(&packet, number(layer), now, &replay.clock) {
                Ok(params) => params_values(&params),
                Err(error) => vec![error_value(error)],
            }
        }
        ("set_ref_sender_report", [layer, report]) => {
            let report = (!report.is_null()).then(|| read_report(report));
            f.set_ref_sender_report(number(layer), report);
            vec![]
        }
        ("get_sender_report_params", []) => {
            let (layer, is_single_stream, ts_offset, report) = f.get_sender_report_params();
            vec![
                json!(layer),
                json!(is_single_stream),
                json!(ts_offset),
                report_value(report),
            ]
        }
        ("get_sn_ts_for_padding", [num, frame_rate, force_marker, seed]) => {
            let ((sn, ts), start) = start_numbers(f, step, seed);
            let result = f.get_sn_ts_for_padding(
                uint(num),
                uint(frame_rate),
                flag(force_marker),
                now,
                sn,
                ts,
            );
            match result {
                Ok(pairs) => vec![start, Value::Null, pairs_value(&pairs)],
                Err(error) => vec![start, error_value(error)],
            }
        }
        ("get_sn_ts_for_blank_frames", [frame_rate, num_packets, seed]) => {
            let ((sn, ts), start) = start_numbers(f, step, seed);
            let result = f.get_sn_ts_for_blank_frames(
                uint(frame_rate),
                uint(num_packets),
                now,
                &replay.clock,
                sn,
                ts,
            );
            match result {
                Ok((pairs, frame_end_needed)) => vec![
                    start,
                    Value::Null,
                    pairs_value(&pairs),
                    json!(frame_end_needed),
                ],
                Err(error) => vec![start, error_value(error)],
            }
        }
        ("get_padding", [frame_end_needed]) => match f.get_padding(flag(frame_end_needed)) {
            Ok(header) => vec![Value::Null, json!(hex(header.as_slice()))],
            Err(error) => vec![error_value(error)],
        },
        ("filter_rtx", [sequence_numbers]) => {
            // D-10: the port does not take the list, Go hands it back as it is
            for number in list(sequence_numbers) {
                uint::<u16>(number);
            }
            vec![json!(f.rtx_disallowed_layers())]
        }
        ("determine_codec", [mode]) => {
            f.determine_codec(replay.mime, replay.clock_rate, read_layer_mode(mode));
            vec![]
        }
        ("stats_update", inputs) => {
            let packet = read_sent_packet(inputs);
            replay.clock.on_packet(now, &packet);
            vec![]
        }
        ("maybe_adjust_first_packet_time", [report, ts_offset]) => {
            let report = read_report(report);
            replay
                .clock
                .maybe_adjust_first_packet_time(now, &report, uint(ts_offset));
            vec![]
        }
        ("get_expected_rtp_timestamp", []) => {
            vec![json!(replay.clock.expected_rtp_timestamp(now))]
        }
        // the one step of part `forwarderalloc` that is none here: packets set the current layer
        ("set_current", _) => panic!("unknown step set_current"),
        (name, inputs) => allocation::call(f, name, inputs, now),
    }
}

/// The numbers for a call that may start the stream, and what the output says about them: the two
/// numbers when the port takes them, `null` when it does not.
fn start_numbers(f: &Forwarder, step: &Step<'_>, seed: &Value) -> ((u16, u32), Value) {
    // only Go draws from it
    uint::<u64>(seed);
    let numbers = match &step.outputs[0] {
        Value::Null => NOT_DRAWN,
        drawn => match list(drawn) {
            [sn, ts] => (uint(sn), uint(ts)),
            _ => panic!("{drawn} are no start numbers"),
        },
    };
    let (sn, ts) = numbers;
    let output = if f.debug_state().started {
        Value::Null
    } else {
        json!([sn, ts])
    };
    (numbers, output)
}

fn read_packet<'a>(value: &Value, payload: &'a [u8], mime: Mime) -> PacketInfo<'a> {
    let [
        ext_sequence_number,
        ext_timestamp,
        ssrc,
        payload_type,
        marker,
        _payload,
        spatial,
        temporal,
        is_key_frame,
        is_out_of_order,
        arrival,
    ] = list(value)
    else {
        panic!("{value} is no packet")
    };
    let packet = PacketInfo {
        ext_sequence_number: uint(ext_sequence_number),
        ext_timestamp: uint(ext_timestamp),
        ssrc: uint(ssrc),
        payload_type: uint(payload_type),
        marker: flag(marker),
        payload,
        spatial: number(spatial),
        temporal: number(temporal),
        is_key_frame: flag(is_key_frame),
        vp8: None,
        is_out_of_order: flag(is_out_of_order),
        arrival: int(arrival),
    };
    if mime != Mime::Vp8 || payload == [0x80] {
        // sound, or the one recorded payload that is too short to parse
        assert!(mime != Mime::Vp8 || Vp8Descriptor::parse(payload).is_err());
        return packet;
    }
    let parsed = packet.clone().with_vp8().expect("a recorded packet parses");
    assert_eq!(
        (parsed.temporal, parsed.is_key_frame),
        (packet.temporal, packet.is_key_frame),
        "what the receive buffer reads from the payload"
    );
    parsed
}

fn read_report(value: &Value) -> SenderReport {
    let [
        ntp_timestamp,
        rtp_timestamp_ext,
        at,
        at_adjusted,
        packets,
        octets,
    ] = list(value)
    else {
        panic!("{value} is no report")
    };
    let rtp_timestamp_ext: u64 = uint(rtp_timestamp_ext);
    SenderReport {
        rtp_timestamp: u32::try_from(rtp_timestamp_ext & 0xFFFF_FFFF).unwrap(),
        rtp_timestamp_ext,
        ntp_timestamp: uint(ntp_timestamp),
        at: int(at),
        at_adjusted: int(at_adjusted),
        packets: uint(packets),
        octets: uint(octets),
    }
}

fn read_sent_packet(inputs: &[Value]) -> SentPacket {
    let [
        time,
        ext_sequence_number,
        ext_timestamp,
        marker,
        header_size,
        payload_size,
        padding_size,
        is_out_of_order,
    ] = inputs
    else {
        panic!("{} inputs of stats_update", inputs.len())
    };
    // these three only go into counts of bytes and frames, which the port does not keep
    flag(marker);
    uint::<u64>(header_size);
    uint::<u64>(padding_size);
    SentPacket {
        time: int(time),
        ext_sequence_number: uint(ext_sequence_number),
        ext_timestamp: uint(ext_timestamp),
        has_payload: uint::<u64>(payload_size) > 0,
        is_out_of_order: flag(is_out_of_order),
    }
}

fn read_layer_mode(value: &Value) -> VideoLayerMode {
    match value.as_str() {
        Some("unused") => VideoLayerMode::Unused,
        Some("multiple_spatial_layers_per_stream") => {
            VideoLayerMode::MultipleSpatialLayersPerStream
        }
        Some("one_spatial_layer_per_stream") => VideoLayerMode::OneSpatialLayerPerStream,
        Some("one_spatial_layer_per_stream_incomplete_rtcp_sr") => {
            VideoLayerMode::OneSpatialLayerPerStreamIncompleteRtcpSr
        }
        _ => panic!("unknown layer mode {value}"),
    }
}

fn params_values(params: &TranslationParams) -> Vec<Value> {
    let TranslationParams {
        should_drop,
        is_starting,
        is_resuming,
        is_switching,
        rtp:
            TranslationParamsRtp {
                sn_ordering,
                ext_sequence_number,
                ext_timestamp,
                wire_sequence_number,
            },
        incoming_header_size,
        codec_bytes: _, // both are read through `codec_header`
        codec_bytes_len: _,
        marker,
        is_end_of_layer_frame,
        pad_dropped_slot,
    } = *params;
    // Not in Go (D-11): the same number without a multiple of 65,536.
    assert_eq!(
        wire_sequence_number & 0xFFFF,
        ext_sequence_number & 0xFFFF,
        "the number for the transport"
    );
    vec![
        Value::Null,
        json!(should_drop),
        json!(is_starting),
        json!(is_resuming),
        json!(is_switching),
        json!(marker),
        json!(is_end_of_layer_frame),
        json!(pad_dropped_slot),
        json!(rtp::ordering(sn_ordering)),
        json!(ext_sequence_number),
        json!(ext_timestamp),
        json!(incoming_header_size),
        json!(hex(params.codec_header())),
    ]
}

fn pairs_value(pairs: &[SnTs]) -> Value {
    pairs
        .iter()
        .map(|pair| {
            let SnTs {
                ext_sequence_number,
                ext_timestamp,
            } = *pair;
            json!([ext_sequence_number, ext_timestamp])
        })
        .collect()
}

fn error_value(error: ForwardError) -> Value {
    json!(match error {
        ForwardError::Invalid => "invalid",
        ForwardError::RtpMunger(error) => rtp::munger_error(error),
        ForwardError::CodecMunger(error) => vp8::munger_error(error),
    })
}
