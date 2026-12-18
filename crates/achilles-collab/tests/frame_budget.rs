#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Control frames count in the frame budget like any frame, and a room whose open failed
//! spawns no checkpoint because nothing was edited (W4-3 pipeline).

mod support;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_crdt::CrdtError;
use support::{Client, Harness};

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

/// A store failure the room treats as "any other error".
fn other_error() -> CrdtError {
    CrdtError::Db(sqlx::Error::PoolTimedOut)
}

#[tokio::test(start_paused = true)]
async fn pings_count_in_the_frame_budget_and_a_flood_closes_4429() {
    let config = CollabConfig {
        frame_rate_per_sec: 0,
        frame_rate_burst: 2,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    client.ping();
    client.ping();
    client.ping();
    client.expect_close(4429).await;
}

#[tokio::test(start_paused = true)]
async fn pongs_count_in_the_frame_budget_and_a_flood_closes_4429() {
    let config = CollabConfig {
        frame_rate_per_sec: 0,
        frame_rate_burst: 1,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    client.pong();
    client.pong();
    client.expect_close(4429).await;
}

#[tokio::test(start_paused = true)]
async fn a_room_whose_open_failed_spawns_no_checkpoint() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    h.store.queue_load_error(other_error());
    let mut client = h.open(&ada);
    client.expect_close(1013).await;
    h.settle().await;
    assert_eq!(h.store.loads(), 1);
    assert_eq!(
        h.store.checkpoints(),
        0,
        "nothing was edited, so nothing is checkpointed"
    );
}
