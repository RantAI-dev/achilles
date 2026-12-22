#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The registry claim itself, reached directly (W4-3, second review): the per-user document
//! limit refuses the thirty-third claim, another user is unaffected, and a freed slot admits
//! again; a claim made after shutdown began is refused as shutting down.

mod support;

use std::sync::Arc;
use std::time::Duration;

use achilles_collab::access::DocRole;
use achilles_realtime::registry::{ClaimError, SocketKind};
use support::{Harness, IP};

#[tokio::test(start_paused = true)]
async fn the_thirty_third_claim_of_a_user_is_limit_reached() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let mut leases = Vec::new();
    for _ in 0..32 {
        let mut admission = h.registry.admit(IP).expect("admission within the caps");
        let lease = h
            .registry
            .claim(&admission, SocketKind::Document, &ada)
            .expect("a claim within the per-user limit");
        admission.release_waiting();
        leases.push(lease);
    }

    let admission = h.registry.admit(IP).expect("admission within the caps");
    assert!(
        matches!(
            h.registry.claim(&admission, SocketKind::Document, &ada),
            Err(ClaimError::LimitReached)
        ),
        "the thirty-third document socket of a user is refused at the claim"
    );

    // Another user is unaffected by Ada's limit.
    let bob = h.member(DocRole::Editor, "Bob");
    let mut admission = h.registry.admit(IP).expect("admission within the caps");
    let bob_lease = h
        .registry
        .claim(&admission, SocketKind::Document, &bob)
        .expect("another user still claims");
    admission.release_waiting();
    drop(bob_lease);

    // Freeing one of Ada's slots admits her again.
    drop(leases.pop());
    let mut admission = h.registry.admit(IP).expect("admission within the caps");
    h.registry
        .claim(&admission, SocketKind::Document, &ada)
        .expect("a freed slot admits again");
    admission.release_waiting();
}

#[tokio::test(start_paused = true)]
async fn a_claim_after_shutdown_began_is_shutting_down() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let admission = h.registry.admit(IP).expect("admission before shutdown");

    let registry = Arc::clone(&h.registry);
    tokio::spawn(async move { registry.shutdown(Duration::from_secs(60)).await });
    h.settle().await;

    assert!(
        matches!(
            h.registry.claim(&admission, SocketKind::Document, &ada),
            Err(ClaimError::ShuttingDown)
        ),
        "a claim during shutdown is refused as shutting down"
    );
}
