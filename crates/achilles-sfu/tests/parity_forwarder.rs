//! Replays the cases recorded from LiveKit's forwarder (`tests/fixtures/README.md`, part
//! `forwarderalloc`) and compares every output, every dump and the final state.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

use achilles_sfu::codecmunger;
use achilles_sfu::forwarder::{CodecMungerDebugState, Forwarder, Mime, RefInfo, VideoLayerMode};
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::rtpmunger::RtpMunger;
use common::forwarder::{Init, PacketHalf, call, dump};
use common::values::int;
use common::{Step, run_part};
use serde_json::{Value, json};

impl PacketHalf {
    // forwarder.go:303-319, NewForwarder, and DetermineCodec for the mime, the clock rate and the
    // temporal layer selector
    fn at_start(init: &Init) -> Self {
        let mime = init.codec.map(|(mime, _)| mime);
        Self {
            mime,
            clock_rate: init.codec.map_or(0, |(_, clock_rate)| clock_rate),
            kind: init.kind,
            skip_reference_ts: false,
            disable_opportunistic_allocation: init.disable_opportunistic_allocation,
            last_ssrc: 0,
            last_reference_payload_type: -1,
            last_switch_ext_incoming_ts: 0,
            reference_layer_spatial: -1,
            dummy_start_ts_offset: 0,
            ref_infos: [RefInfo::default(); 3],
            ref_video_layer_mode: VideoLayerMode::Unused,
            temporal_layer_selector: (mime == Some(Mime::Vp8)).then_some("vp8"),
            started: false,
            pre_start_time: None,
            start_pending: false,
            ext_first_ts: 0,
            packet_temporal: 0,
            rtp_munger: RtpMunger::new().debug_state(),
            codec_munger: if mime == Some(Mime::Vp8) {
                CodecMungerDebugState::Vp8(codecmunger::Vp8::new().debug_state())
            } else {
                CodecMungerDebugState::Null(codecmunger::Null::new().debug_state())
            },
        }
    }
}

struct Replay {
    forwarder: Forwarder,
    now: MonoNanos,
    at_start: PacketHalf,
}

fn build(init: &Value) -> Replay {
    let init = Init::read(init);
    let mut forwarder = init.forwarder();
    // no case records the clock rate, and nothing that is replayed reads it
    if let Some((mime, clock_rate)) = init.codec {
        forwarder.determine_codec(mime, clock_rate, VideoLayerMode::Unused);
    }
    Replay {
        forwarder,
        now: init.now,
        at_start: PacketHalf::at_start(&init),
    }
}

/// One step, and what has to hold after it besides the recorded values.
fn step(replay: &mut Replay, step: &Step<'_>) -> Vec<Value> {
    // every field, the private ones too, for a call that must change nothing
    let before = format!("{:?}", replay.forwarder);
    let outputs = match (step.name, step.inputs) {
        ("advance_to", [to]) => {
            replay.now = int(to);
            vec![]
        }
        (name, inputs) => call(&mut replay.forwarder, name, inputs, replay.now),
    };
    if outputs == [json!("invalid")] {
        let after = format!("{:?}", replay.forwarder);
        assert_eq!(
            before, after,
            "{} is invalid but changed the state",
            step.name
        );
    }
    let (_, packets) = dump(&replay.forwarder);
    assert_eq!(packets, replay.at_start, "a field no dump has moved");
    outputs
}

#[test]
fn the_forwarder_allocates_as_livekit_does() {
    run_part(
        "forwarderalloc",
        &[
            ("available_gaps", 1),
            ("capacity", 1),
            ("grace", 3),
            ("holes", 1),
            ("invalid", 1),
            ("max_between", 1),
            ("mute", 2),
            ("next_higher", 1),
            ("no_codec", 1),
            ("not_opportunistic", 1),
            ("optimal", 2),
            ("optimal_current", 1),
            ("opus", 1),
            ("overshoot", 1),
            ("pause", 2),
            ("random", 1),
            ("setters", 1),
            ("single_layer", 1),
            ("transitions", 2),
            ("wished_gone", 2),
        ],
        build,
        step,
        |replay| dump(&replay.forwarder).0,
    );
}
