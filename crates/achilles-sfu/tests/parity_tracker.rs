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

use std::cell::RefCell;

use common::run_part;

#[test]
fn streamtracker() {
    run_part(
        "streamtracker",
        &[
            ("bitrate_layers", 4),
            ("bitrate_limits", 1),
            ("comes_back", 1),
            ("configs", 2),
            ("ignored", 1),
            ("pause", 1),
            ("random", 1),
            ("reset", 1),
            ("screen_share", 1),
            ("slow_layer", 1),
            ("start_stop", 1),
            ("ticks", 1),
        ],
        tracker::Run::new,
        tracker::Run::call,
        tracker::Run::dump,
    );
}

#[test]
fn trackermanager() {
    run_part(
        "trackermanager",
        &[
            ("gaps", 1),
            ("random", 1),
            ("remove", 1),
            ("screen_share", 1),
            ("start", 1),
            ("track_info", 1),
        ],
        // the manager hands out a tracker by `&mut` only, and its dump asks for each of them
        |init| RefCell::new(manager::Run::new(init)),
        |run, step| run.get_mut().call(step),
        |run| run.borrow_mut().dump(),
    );
}

#[test]
fn keyframelimit() {
    run_part(
        "keyframelimit",
        &[
            ("requester_events", 2),
            ("requester_lock", 1),
            ("requester_random", 1),
            ("requester_rtt", 1),
            ("throttle_force", 1),
            ("throttle_limits", 4),
            ("throttle_random", 1),
        ],
        keyframe::Run::new,
        keyframe::Run::call,
        keyframe::Run::dump,
    );
}
