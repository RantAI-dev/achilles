#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 6: a join is admitted only under the access epoch it was checked at. A recheck between
//! the socket's access check and its join makes the join stale; the socket checks again.

mod support;

use achilles_collab::access::DocRole;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use support::{EMPTY_STATE_VECTOR, GENERATION, Harness, Next, WAIT};

#[tokio::test(start_paused = true)]
async fn a_join_racing_a_recheck_that_revoked_access_closes_4403_and_never_joins() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.connect();
    client.auth(&h.ticket_for(&session, h.asset));
    // The socket has passed its access check and waits for HELLO.
    h.settle().await;
    h.access.revoke(h.asset, session.user_id);
    h.manager
        .recheck(RecheckScope::AssetUser {
            asset_id: h.asset,
            user_id: session.user_id,
        })
        .await;
    client.hello(GENERATION, EMPTY_STATE_VECTOR.to_vec());
    let mut saw_sync = false;
    let mut error_code = None;
    loop {
        match client.next(WAIT).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Sync { .. } => saw_sync = true,
                    ServerFrame::Error { code } => error_code = Some(code),
                    _ => {}
                }
            }
            Next::Message(DocOutbound::Close { code, .. }) => {
                assert_eq!(code, 4403);
                break;
            }
            Next::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
            other => panic!("expected a 4403 close, got {other:?}"),
        }
    }
    assert!(
        !saw_sync,
        "the socket was never a member: no SYNC was queued"
    );
    assert!(
        error_code.is_some(),
        "the 44xx close follows its ERROR frame"
    );
    assert_eq!(h.store.append_attempts(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_join_racing_a_recheck_that_kept_access_is_admitted_after_rechecking() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let mut client = h.connect();
    client.auth(&h.ticket_for(&session, h.asset));
    h.settle().await;
    h.manager
        .recheck(RecheckScope::AssetUser {
            asset_id: h.asset,
            user_id: session.user_id,
        })
        .await;
    client.hello(GENERATION, EMPTY_STATE_VECTOR.to_vec());
    let synced = client.expect_sync().await;
    assert_eq!(synced.role, DocRole::Editor);
}
