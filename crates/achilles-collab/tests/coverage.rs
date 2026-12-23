#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Fix 15: coverage of plan sentences that no other test reads. Where a test found a defect,
//! the fix landed with the fix it belongs to and the test stays as the pin.

mod support;

use std::sync::Arc;

use achilles_auth::SessionContext;
use achilles_collab::access::DocRole;
use achilles_collab::config::CollabConfig;
use achilles_collab::protocol::{
    ClientFrame, ServerFrame, decode_server_frame, encode_client_frame,
};
use achilles_collab::run_document_socket;
use achilles_collab::transport::{
    BoxFuture, DocInbound, DocOutbound, DocTransport, TransportClosed,
};
use achilles_crdt::CrdtError;
use support::{Client, GENERATION, Harness, IP, ORIGIN, Peer};
use tokio::sync::mpsc;
use uuid::Uuid;

/// A client that has sent its auth frame and HELLO, and has read its SYNC.
async fn joined(h: &Harness, session: &SessionContext) -> Client {
    let mut client = h.open(session);
    client.expect_sync().await;
    client
}

fn other_error() -> CrdtError {
    CrdtError::Db(sqlx::Error::PoolTimedOut)
}

/// A failed rebuild closes every member 1013 (the sender already has its 4400) and drops the
/// room: the next join loads a fresh one.
#[tokio::test(start_paused = true)]
async fn a_failed_rebuild_closes_every_member_1013_and_drops_the_room() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    h.store.queue_load_error(other_error());
    ada_client.update(GENERATION, Peer::new(1).bad_element());
    ada_client.expect_close(4400).await;
    bob_client.expect_close(1013).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1, "the dropped room checkpointed");
    let carol = h.member(DocRole::Editor, "Carol");
    let mut carol_client = h.open(&carol);
    carol_client.expect_sync().await;
}

/// A panicking room actor (here: a handler panic on the actor thread) closes every member 1013
/// through the room-closed path, and the room checkpoint is spawned as it unwinds.
#[tokio::test(start_paused = true)]
async fn a_dead_actor_task_closes_every_member_1013() {
    let h = Harness::new();
    let ada = h.member(DocRole::Editor, "Ada");
    let bob = h.member(DocRole::Editor, "Bob");
    let mut ada_client = joined(&h, &ada).await;
    let mut bob_client = joined(&h, &bob).await;
    let blob = Uuid::now_v7();
    h.handler.panic_next_blob_check();
    ada_client.update(GENERATION, Peer::new(1).paragraph_referencing(blob));
    ada_client.expect_close(1013).await;
    bob_client.expect_close(1013).await;
    h.settle().await;
    assert_eq!(h.store.checkpoints(), 1, "the unwound room checkpointed");
}

/// A SYNC diff past the outbound queue cap is refused with the `state_refetch` error and a 4409
/// close, and nothing of it is queued.
#[tokio::test(start_paused = true)]
async fn an_oversized_sync_closes_4409_with_the_state_refetch_error() {
    let config = CollabConfig {
        outbound_queue_bytes: 1024,
        ..CollabConfig::default()
    };
    let h = Harness::with_config(config);
    h.store.seed(Peer::new(1).paragraph(&"x".repeat(5000)));
    let ada = h.member(DocRole::Editor, "Ada");
    let mut client = h.open(&ada);
    let code = client.expect_close(4409).await;
    assert_eq!(code.as_deref(), Some("state_refetch"));
}

/// A joined socket that sends nothing for the idle timeout closes 4408. Server pings along the
/// way do not count as activity (and are not answered here).
#[tokio::test(start_paused = true)]
async fn a_socket_that_sends_nothing_closes_4408_after_the_idle_timeout() {
    let h = Harness::new();
    let vic = h.member(DocRole::Viewer, "Vic");
    let mut client = joined(&h, &vic).await;
    tokio::time::advance(std::time::Duration::from_secs(91)).await;
    h.settle().await;
    let mut saw_error = false;
    loop {
        match client.next_raw(support::WAIT).await {
            Next2::Message(DocOutbound::Binary(bytes)) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Error { .. } => saw_error = true,
                    other => panic!("expected the timeout error, got {other:?}"),
                }
            }
            Next2::Message(DocOutbound::Close { code, .. }) => {
                assert_eq!(code, 4408);
                break;
            }
            Next2::Message(DocOutbound::Ping | DocOutbound::Text(_)) => {}
            other => panic!("expected the 4408 close, got {other:?}"),
        }
    }
    assert!(saw_error, "the 44xx close follows its ERROR frame");
}

/// The byte transport of the bounded-inbound test: inbound capacity 2, so a socket that stops
/// reading is observable as a full channel.
struct BoundedTransport {
    inbound: Option<mpsc::Receiver<DocInbound>>,
    outbound: mpsc::Sender<DocOutbound>,
}

impl DocTransport for BoundedTransport {
    fn recv(&mut self) -> BoxFuture<'_, Option<DocInbound>> {
        Box::pin(async move {
            match self.inbound.as_mut() {
                Some(receiver) => receiver.recv().await,
                None => None,
            }
        })
    }

    fn send(&mut self, frame: DocOutbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move { self.outbound.send(frame).await.map_err(|_| TransportClosed) })
    }
}

/// The result of one raw read in this file (`support::Next`, aliased against the harness's).
use support::Next as Next2;

/// A socket stops reading its transport while its 32 in-flight frames are not yet handled by
/// the room: the bounded channel fills and refuses more, no frame is lost, and reading resumes
/// once the room drains.
#[tokio::test(start_paused = true)]
async fn a_socket_with_32_frames_in_flight_stops_reading_until_the_room_drains() {
    let h = Harness::new();
    let session = h.member(DocRole::Editor, "Ada");
    let blob = Uuid::now_v7();
    h.handler.hold_blob_checks();
    let (inbound_tx, inbound_rx) = mpsc::channel::<DocInbound>(2);
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<DocOutbound>(64);
    let transport = BoundedTransport {
        inbound: Some(inbound_rx),
        outbound: outbound_tx,
    };
    let admission = h
        .registry
        .admit(IP)
        .expect("the registry admits the socket");
    let socket = tokio::spawn(run_document_socket(
        Arc::clone(&h.manager),
        transport,
        Arc::clone(&h.registry),
        admission,
        Arc::clone(&h.tickets),
        h.asset,
        ORIGIN.to_owned(),
    ));
    let ticket = support::issue_ticket(&h.tickets, &session, h.asset);
    let auth = serde_json::json!({ "type": "auth", "ticket": ticket }).to_string();
    inbound_tx
        .try_send(DocInbound::Text(auth))
        .expect("the auth frame fits");
    let hello = encode_client_frame(&ClientFrame::Hello {
        generation: GENERATION,
        state_vector: support::EMPTY_STATE_VECTOR.to_vec(),
    });
    inbound_tx
        .try_send(DocInbound::Binary(hello))
        .expect("the hello fits");
    match outbound_rx.recv().await {
        Some(DocOutbound::Binary(bytes)) => {
            assert!(matches!(
                decode_server_frame(&bytes).expect("a valid server frame"),
                ServerFrame::Sync { .. }
            ));
        }
        other => panic!("expected the SYNC, got {other:?}"),
    }
    // Every update frame is built up front: a refused frame is retried as the same bytes, so
    // the peer's later blocks never depend on a block the room was never sent.
    let peer = Peer::new(1);
    let mut frames = vec![encode_client_frame(&ClientFrame::Update {
        generation: GENERATION,
        update: peer.paragraph_referencing(blob),
    })];
    for index in 0..40 {
        frames.push(encode_client_frame(&ClientFrame::Update {
            generation: GENERATION,
            update: peer.paragraph(&format!("p{index}")),
        }));
    }
    // One update enters the room and stalls in its blob check; the room holds it.
    inbound_tx
        .try_send(DocInbound::Binary(frames[0].clone()))
        .expect("the stalled update fits");
    h.settle().await;
    // The apply runs on the blocking pool; give it turns until the check is entered.
    support::wait_until(|| h.handler.blob_checks() == 1).await;
    assert_eq!(
        h.handler.blob_checks(),
        1,
        "the room is stalled in the blob check"
    );
    // Further updates fill the socket's 32 in-flight permits, then its channel, then refuse.
    // Yields between pushes let the socket read as far as its permits allow.
    let mut accepted = 0_usize;
    let mut refused = false;
    while accepted < 40 {
        match inbound_tx.try_send(DocInbound::Binary(frames[1 + accepted].clone())) {
            Ok(()) => accepted += 1,
            Err(mpsc::error::TrySendError::Full(_)) => {
                refused = true;
                break;
            }
            Err(error) => panic!("the channel closed: {error}"),
        }
        tokio::task::yield_now().await;
    }
    assert!(refused, "the bounded channel refused once reading stopped");
    assert!(
        accepted <= 34,
        "32 in flight plus the channel's 2 slots, saw {accepted} accepted"
    );
    h.handler.release_blob_checks();
    // Every accepted update is acknowledged; none is lost and the socket never closed 4429.
    let mut acks = 0_usize;
    while acks < 1 + accepted {
        match tokio::time::timeout(support::WAIT, outbound_rx.recv()).await {
            Ok(Some(DocOutbound::Binary(bytes))) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Ack { .. } => acks += 1,
                    ServerFrame::Sync { .. } => {}
                    other => panic!("expected acks only, got {other:?}"),
                }
            }
            Ok(Some(other)) => panic!("expected acks only, got {other:?}"),
            Ok(None) => panic!("the socket ended after {acks} acks"),
            Err(_) => panic!("only {acks} of {} acks arrived", 1 + accepted),
        }
    }
    // Reading has resumed: the refused remainder now fits and is acknowledged too.
    let mut sent = 1 + accepted;
    while sent < 41 {
        match inbound_tx.try_send(DocInbound::Binary(frames[sent].clone())) {
            Ok(()) => sent += 1,
            Err(mpsc::error::TrySendError::Full(_)) => assert!(
                support::wait_until(|| inbound_tx.capacity() > 0).await,
                "the socket reads again"
            ),
            Err(error) => panic!("the channel closed: {error}"),
        }
    }
    let mut total = acks;
    while total < 41 {
        match tokio::time::timeout(support::WAIT, outbound_rx.recv()).await {
            Ok(Some(DocOutbound::Binary(bytes))) => {
                match decode_server_frame(&bytes).expect("a valid server frame") {
                    ServerFrame::Ack { .. } => total += 1,
                    other => panic!("expected acks only, got {other:?}"),
                }
            }
            Ok(Some(other)) => panic!("expected acks only, got {other:?}"),
            Ok(None) => panic!("the socket ended after {total} acks"),
            Err(_) => panic!("only {total} of 41 acks arrived"),
        }
    }
    drop(socket);
}
