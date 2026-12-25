//! Replays the cases recorded from LiveKit's forwarder as a whole (`tests/fixtures/README.md`, part
//! `forwarder`): the packets, reports and padding between the allocation calls. Every output, the
//! fields each step changed, the whole state after every step and every dump are compared.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

#[path = "parity_packets/changes.rs"]
mod changes;
mod common;
#[path = "parity_packets/dump.rs"]
mod dump;
#[path = "parity_packets/steps.rs"]
mod steps;

use achilles_sfu::forwarder::{Forwarder, Kind, Mime, VideoLayerMode};
use achilles_sfu::packet::MonoNanos;
use achilles_sfu::send_clock::SendClock;
use common::forwarder::Init;
use common::{Step, differences, run_part};
use serde_json::{Value, json};

struct Replay {
    forwarder: Forwarder,
    clock: SendClock,
    now: MonoNanos,
    mime: Mime,
    clock_rate: u32,
    kind: Kind,
    /// The dump of the port after the step before.
    before: Value,
    /// The recorded changes of every step so far, put together.
    go: Value,
}

// downtrack.go:616 and :626, Bind
fn build(init: &Value) -> Replay {
    let init = Init::read(init);
    let (mime, clock_rate) = match (init.kind, init.codec) {
        (Kind::Video, Some(codec @ (Mime::Vp8, _)))
        | (Kind::Audio, Some(codec @ (Mime::Opus, _))) => codec,
        (kind, codec) => panic!("a track of {kind:?} with the codec {codec:?}"),
    };
    let mut clock = SendClock::new();
    clock.set_clock_rate(clock_rate);
    let mut forwarder = init.forwarder();
    forwarder.determine_codec(mime, clock_rate, VideoLayerMode::OneSpatialLayerPerStream);
    Replay {
        forwarder,
        clock,
        now: init.now,
        mime,
        clock_rate,
        kind: init.kind,
        before: json!({}),
        go: json!({}),
    }
}

/// One step. Its last output is what it changed in the dump. Equal changes from the first step on
/// mean an equal state after every step, and that is compared too, so a step cannot rest on it.
fn step(replay: &mut Replay, step: &Step<'_>) -> Vec<Value> {
    let mut outputs = steps::call(replay, step);
    let after = dump::whole(replay);
    let changed = changes::between(&replay.before, &after);
    let recorded = step.outputs.last().expect("the changes of the step");
    changes::merge(&mut replay.go, recorded);
    // changes that differ are reported by the comparison of the outputs
    if changed == *recorded {
        let mut found = Vec::new();
        differences(&replay.go, &after, "", &mut found);
        assert!(found.is_empty(), "whole state: {}", found.join("\n  "));
    }
    outputs.push(changed);
    replay.before = after;
    outputs
}

#[test]
fn the_forwarder_rewrites_packets_as_livekit_does() {
    run_part(
        "forwarder",
        &[
            ("alloc_between", 1),
            ("late_start", 1),
            ("mixed", 1),
            ("mute", 1),
            ("one_stream", 1),
            ("padding", 2),
            ("padding_gap", 1),
            ("restart", 1),
            ("sound", 1),
            ("steady", 1),
            ("subscribed", 1),
            ("switch_refused", 1),
            ("switch_reports", 1),
            ("switch_wrap", 1),
            ("temporal0", 1),
        ],
        build,
        step,
        |replay| dump::whole(replay),
    );
}
