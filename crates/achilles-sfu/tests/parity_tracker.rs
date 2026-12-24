//! The stream tracker, the tracker manager and the limits on key frame requests against the cases
//! recorded from LiveKit's Go code. The format is in `fixtures/README.md`. Every case is replayed,
//! and each part fails once at its end with the first differing step of every failing case.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::arithmetic_side_effects,
    reason = "tests"
)]

mod common;
#[path = "parity_tracker/keyframe.rs"]
mod keyframe;
#[path = "parity_tracker/manager.rs"]
mod manager;
#[path = "parity_tracker/runner.rs"]
mod runner;
#[path = "parity_tracker/tracker.rs"]
mod tracker;

use runner::run_part;

#[test]
fn streamtracker() {
    run_part(
        "streamtracker",
        tracker::Run::new,
        tracker::Run::call,
        tracker::Run::dump,
    );
}

#[test]
fn trackermanager() {
    run_part(
        "trackermanager",
        manager::Run::new,
        manager::Run::call,
        manager::Run::dump,
    );
}

#[test]
fn keyframelimit() {
    run_part(
        "keyframelimit",
        keyframe::Run::new,
        keyframe::Run::call,
        keyframe::Run::dump,
    );
}
