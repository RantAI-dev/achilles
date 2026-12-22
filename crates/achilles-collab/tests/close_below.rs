#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance tests of `close_asset_below`: a late answer about a restore closes a room of the old
//! generation and leaves a room of the new one alone. Written before the build; do not edit to make a
//! test pass.

mod support;

use std::time::Duration;

use achilles_collab::access::DocRole;
use support::{GENERATION, Harness, Peer};

#[tokio::test(start_paused = true)]
async fn a_room_below_the_generation_is_closed_4409_without_a_checkpoint() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_sync().await;
    client.update(GENERATION, Peer::new(1).paragraph("before the restore"));
    assert_eq!(client.expect_ack().await, 1);
    h.manager.close_asset_below(h.asset, GENERATION + 1).await;
    client.expect_close(4409).await;
    tokio::time::advance(Duration::from_secs(60)).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_room_of_the_generation_keeps_its_members() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_sync().await;
    h.manager.close_asset_below(h.asset, GENERATION).await;
    client.update(GENERATION, Peer::new(1).paragraph("after the restore"));
    assert_eq!(client.expect_ack().await, 1);
}
