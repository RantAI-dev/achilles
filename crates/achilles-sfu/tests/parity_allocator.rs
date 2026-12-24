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

use common::replay::run_part;
use run::Run;

#[test]
fn the_stream_allocator_decides_as_livekit_does() {
    run_part("streamallocator", Run::new, Run::call, Run::dump);
}
