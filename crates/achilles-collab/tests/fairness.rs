#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 4: while messages keep arriving, the room's due timers (the revalidation interval and
//! the awareness flush) must still be served before the next message.

mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use support::{Client, GENERATION, Harness, Peer};

/// Rate limits high enough that the test's own traffic never trips them.
fn generous() -> CollabConfig {
    CollabConfig {
        frame_rate_per_sec: 1_000_000,
        frame_rate_burst: 1_000_000,
        byte_rate_per_sec: 1 << 40,
        byte_rate_burst: 1 << 40,
        ..CollabConfig::default()
    }
}

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn a_revoked_editor_is_closed_within_one_interval_while_updates_keep_arriving() {
    let interval = Duration::from_secs(1);
    let config = CollabConfig {
        revalidate_interval: interval,
        ..generous()
    };
    let h = Harness::with_config(config);
    // Each append takes 20 ms of simulated time, so 300 queued updates need about 6 s to drain.
    h.store.set_append_delay(Duration::from_millis(20));
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = joined(&h, &ada).await;
    h.access.revoke(h.asset, ada.user_id);
    let peer = Peer::new(1);
    let updates: Vec<Vec<u8>> = (0..300).map(|_| peer.paragraph("x")).collect();
    for update in updates {
        client.update(GENERATION, update);
    }
    let start = tokio::time::Instant::now();
    client.expect_close(4403).await;
    let elapsed = start.elapsed();
    assert!(
        elapsed < interval * 2,
        "closed after {elapsed:?}; the backlog needed every timer to wait for it"
    );
    assert!(
        h.store.append_attempts() < 300,
        "the room stopped long before the backlog drained"
    );
}
