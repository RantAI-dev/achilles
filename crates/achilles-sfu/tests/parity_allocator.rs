//! Replays the cases recorded from LiveKit's stream allocator (`tests/fixtures/README.md`, part
//! `streamallocator`) and compares every output, every call, every event, every dump and the final
//! state.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;

#[path = "parity_allocator/dump.rs"]
mod dump;
#[path = "parity_allocator/engine.rs"]
mod engine;
#[path = "parity_allocator/names.rs"]
mod names;
#[path = "parity_allocator/record.rs"]
mod record;
#[path = "parity_allocator/run.rs"]
mod run;

use common::run_part;
use run::Run;

#[test]
fn the_stream_allocator_decides_as_livekit_does() {
    run_part(
        "streamallocator",
        &[
            ("allow_pause", 2),
            ("boost_exact", 1),
            ("capacity", 1),
            ("disabled", 1),
            ("estimate_falls", 1),
            ("held_changes", 1),
            ("join", 1),
            ("late_wake", 1),
            ("min_capacity", 4),
            ("mute", 3),
            ("nack_burst_ends", 1),
            ("pause_long", 1),
            ("priorities", 1),
            ("probe_congested", 1),
            ("probe_done_after_stable", 1),
            ("probe_goal", 1),
            ("probe_stopped", 4),
            ("random", 1),
            ("remb_sources", 1),
            ("share_out", 2),
            ("stop", 2),
            ("tracks", 1),
            ("transitions", 1),
            ("unmanaged", 1),
        ],
        Run::new,
        Run::call,
        |run| run.dump(),
    );
}
