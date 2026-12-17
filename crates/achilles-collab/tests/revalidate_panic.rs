#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A panic in the access check must not stop revalidation for good (W4-3): the round whose
//! task panicked counts as unavailable for its members, its waiters fire, and the next round
//! runs.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::manager::RecheckScope;
use support::{Client, GENERATION, Harness, Peer};

const BOUND: Duration = Duration::from_secs(5);

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

#[tokio::test(start_paused = true)]
async fn a_panicking_access_check_counts_as_unavailable_and_the_next_round_runs() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut ada_client = joined(&h, &ada).await;

    h.access.panic_next_check();
    let manager = Arc::clone(&h.manager);
    tokio::time::timeout(
        BOUND,
        manager.recheck(RecheckScope::Asset { asset_id: h.asset }),
    )
    .await
    .expect("the recheck returns although its round panicked");

    // Unavailable keeps the member: Ada still writes.
    ada_client.update(GENERATION, Peer::new(1).paragraph("still here"));
    assert_eq!(ada_client.expect_ack().await, 1);

    // The next round runs and closes her once revoked.
    h.access.revoke(h.asset, ada.user_id);
    tokio::time::timeout(
        BOUND,
        manager.recheck(RecheckScope::Asset { asset_id: h.asset }),
    )
    .await
    .expect("the next recheck returns");
    ada_client.expect_close(4403).await;
}
