#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 12: rooms that never end. A join whose reply fails leaves the grace timer as it was, and
//! an aborted socket task still leaves its room (its `Leave` comes from a drop guard).

mod support;

use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{EMPTY_STATE_VECTOR, GENERATION, Harness, Peer};

fn short_grace() -> CollabConfig {
    CollabConfig {
        join_grace: Duration::from_secs(1),
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    }
}

/// Waits for the room's checkpoint instead of counting a fixed number of steps: the room's
/// document build runs on the blocking pool, and `settle`'s yields do not wait for that real
/// thread, so a step count gives up early on a busy machine. Each round lets the room work,
/// pushes the paused clock past the grace, and gives the blocking pool real time; with the
/// clock paused only a real sleep does that. Bounded at 600 rounds (120 s of paused time,
/// about 3 s of real sleep), after which the caller's assertion fails if the room never ends.
async fn await_checkpoint(h: &Harness) {
    for _ in 0..600 {
        h.settle().await;
        if h.store.checkpoints() == 1 {
            return;
        }
        tokio::time::advance(Duration::from_millis(200)).await;
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[tokio::test(start_paused = true)]
async fn a_join_whose_reply_fails_still_ends_the_room_after_the_grace() {
    let h = Harness::with_config(short_grace());
    h.store.hold_loads();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.connect();
    client.auth(&h.ticket_for(&session, h.asset));
    client.hello(GENERATION, EMPTY_STATE_VECTOR.to_vec());
    // The socket is gone before the room can answer its join: wait until its join reached the
    // room (the load is entered) so the abort lands while the reply is outstanding.
    for _ in 0..100_000 {
        if h.store.loads() >= 1 {
            break;
        }
        tokio::task::yield_now().await;
    }
    client.abort_task();
    h.store.release_loads();
    await_checkpoint(&h).await;
    assert_eq!(
        h.store.checkpoints(),
        1,
        "the room ended after the grace and checkpointed"
    );
}

#[tokio::test(start_paused = true)]
async fn an_aborted_socket_leaves_its_room_and_the_room_ends_after_the_grace() {
    let h = Harness::with_config(short_grace());
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&session);
    client.expect_sync().await;
    client.update(GENERATION, Peer::new(1).paragraph("kept"));
    assert_eq!(client.expect_ack().await, 1);
    client.abort_task();
    await_checkpoint(&h).await;
    assert_eq!(
        h.store.checkpoints(),
        1,
        "the aborted socket left, the grace ran out, and the room checkpointed"
    );
}
