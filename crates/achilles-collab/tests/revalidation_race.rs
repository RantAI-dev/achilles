#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A finished revalidation round must not be taken for a lost one (W4-3, third review): on a
//! multi-thread runtime the round task can send its answers and end between the actor polling
//! `check_rx` (still pending) and polling the finished handle in the same biased select. The
//! round is then applied from the channel, never read one round late by the next round.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use achilles_collab::protocol::{ServerFrame, decode_server_frame};
use achilles_collab::transport::DocOutbound;
use support::{Client, GENERATION, Harness, Next, Peer};

/// How often the race is repeated. Each round is a fresh asset and member, revoked before one
/// recheck against an access check that answers at once.
const ROUNDS: usize = 500;
/// How long one read may wait for a frame that must already be on its way.
const READ: Duration = Duration::from_secs(2);

/// The kinds of the frames a socket sends until its close, the close last; whatever arrived
/// when the reads ran out, close or not.
async fn kinds_until_close(client: &mut Client) -> Vec<String> {
    let mut kinds = Vec::new();
    loop {
        match client.next_raw(READ).await {
            Next::Message(DocOutbound::Binary(bytes)) => {
                let frame = decode_server_frame(&bytes).expect("a valid server frame");
                kinds.push(
                    match frame {
                        ServerFrame::Sync { .. } => "Sync",
                        ServerFrame::Update { .. } => "Update",
                        ServerFrame::Ack { .. } => "Ack",
                        ServerFrame::Awareness { .. } => "Awareness",
                        ServerFrame::Error { .. } => "Error",
                    }
                    .to_owned(),
                );
            }
            Next::Message(DocOutbound::Close { code, .. }) => {
                kinds.push(format!("Close({code})"));
                return kinds;
            }
            Next::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
            Next::Silent | Next::Gone => return kinds,
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_recheck_applies_the_round_that_answered_while_the_actor_looked_away() {
    // No interval rounds: every check counted below is a join's or this recheck's.
    let config = CollabConfig {
        revalidate_interval: Duration::from_secs(3600),
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    for round in 0..ROUNDS {
        let asset = h.new_asset();
        let ada = h.member_on(asset, h.org, DocRole::Editor, "Ada");
        let mut client = h.open_on(&ada, asset);
        client.expect_sync().await;

        h.access.revoke(asset, ada.user_id);
        let before = h.access.checks_entered();
        Arc::clone(&h.manager)
            .recheck(RecheckScope::Asset { asset_id: asset })
            .await;

        // The recheck has returned, so its round has been applied: the member revoked before
        // it is already closed out. A late update gets no ack; the ERROR frame and the 4403
        // close are what arrives. Taken one round late, an Ack arrives instead and no close.
        client.update(GENERATION, Peer::new(round as u64 + 1).paragraph("late"));
        assert_eq!(
            kinds_until_close(&mut client).await,
            ["Error", "Close(4403)"],
            "round {round}: the revoked member was closed by the recheck that returned"
        );
        assert_eq!(
            h.access.checks_entered(),
            before + 1,
            "round {round}: the recheck ran exactly its own one check, none shifted"
        );
        client.hang_up();
    }
}
