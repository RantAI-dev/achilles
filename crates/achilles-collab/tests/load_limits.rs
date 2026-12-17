#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 10: room loads. The byte caps are checked after `load_state` and before the document is
//! built, with the encoded length of the snapshot plus the updates, and corrected after the
//! build with the real size. The load permit is held until the document is built.

mod support;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{Harness, Peer};

/// A stored state whose payloads are large but whose built document is tiny (everything was
/// deleted again): the pre-build length already passes the cap, so the room is refused 1013
/// without being built.
#[tokio::test(start_paused = true)]
async fn a_load_whose_stored_bytes_pass_the_cap_is_refused_before_the_build() {
    let config = CollabConfig {
        byte_cap: 500_000,
        org_share_percent: 100,
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    let peer = Peer::new(1);
    let big = peer.paragraph(&"x".repeat(100_000));
    let deleted = peer.delete_first_block();
    h.store.seed(big);
    h.store.seed(deleted);
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    client.expect_close(1013).await;
}
