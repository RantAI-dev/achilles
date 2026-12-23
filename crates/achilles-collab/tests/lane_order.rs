#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What one socket sends is applied in the order it was sent, however long its first update
//! waits, and a long queue is taken in without loss.

mod lanes_support;
mod support;

use std::time::Duration;

use achilles_collab::config::CollabConfig;
use achilles_collab::protocol::ServerFrame;
use lanes_support::{Rig, acked, pass, send, settle, silent, waiting, within};
use serde_json::json;
use support::{GENERATION, Peer};
use uuid::Uuid;
use yrs::Update;

#[tokio::test(start_paused = true)]
async fn nothing_overtakes_a_socket_whose_first_update_waits_for_a_slot() {
    let rig = Rig::new(1);
    let room = Uuid::now_v7();
    let mut holder = rig.join(&rig.person(), Uuid::now_v7()).await;
    rig.handler.heavy(90);
    rig.handler.hold(90);
    send(&holder, 90).await;
    rig.applying(90).await;

    let mut ada = rig.join(&rig.person(), room).await;
    let mut ben = rig.join(&rig.person(), room).await;
    let writer = Peer::new(1);
    rig.handler.heavy(1);
    ada.update(GENERATION, writer.paragraph("first"));
    ada.update(GENERATION, Update::EMPTY_V1.to_vec());
    // It builds on the first: applied ahead of it, it would be a gap and close the socket.
    ada.update(GENERATION, writer.paragraph("second"));
    settle().await;
    send(&ben, 2).await;
    acked(&mut ben).await;
    ada.expect_update().await;
    silent(&mut ada).await;

    rig.handler.open(90);
    acked(&mut holder).await;
    let mut seqs = Vec::new();
    for _ in 0..3 {
        seqs.push(acked(&mut ada).await);
    }
    assert_eq!(seqs, [2, 2, 3]);
    assert_eq!(rig.committed(room), 3);
}

#[tokio::test(start_paused = true)]
async fn a_queue_past_4_mib_is_read_on_after_it_drained_and_nothing_is_lost() {
    let rig = Rig::with_config(CollabConfig {
        byte_rate_burst: 32 << 20,
        outbound_queue_bytes: 32 << 20,
        apply_slots: 1,
        ..CollabConfig::default()
    });
    let (held_room, room) = (Uuid::now_v7(), Uuid::now_v7());
    let ada = rig.person();
    let mut first = rig.join(&ada, held_room).await;
    let mut second = rig.join(&ada, room).await;
    let mut ben = rig.join(&rig.person(), room).await;
    rig.handler.hold(11);
    send(&first, 11).await;
    rig.applying(11).await;

    let writer = Peer::new(12);
    let long = "x".repeat(900_000);
    for _ in 0..5 {
        second.update(GENERATION, writer.paragraph(&long));
    }
    second.awareness(&json!({ "at": "the end" }));
    pass(Duration::from_millis(500)).await;
    // Awareness goes to the room at once, so this one is still unread.
    silent(&mut ben).await;

    rig.handler.open(11);
    acked(&mut first).await;
    for seq in 1..=5 {
        assert_eq!(acked(&mut second).await, seq);
    }
    assert_eq!(rig.committed(room), 5);
    pass(Duration::from_millis(500)).await;
    loop {
        match within("the awareness", ben.frame()).await {
            ServerFrame::Update { .. } => {}
            ServerFrame::Awareness { .. } => break,
            other => panic!("unexpected {other:?}"),
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_socket_keeps_its_place_for_the_persons_turn_over_its_pings() {
    let rig = Rig::new(1);
    let ada = rig.person();
    let first = rig.join(&ada, Uuid::now_v7()).await;
    rig.handler.hold(11);
    send(&first, 11).await;
    rig.applying(11).await;

    // The second socket's ping is due before the third's, and before the turn comes.
    let mut second = rig.join(&ada, Uuid::now_v7()).await;
    pass(Duration::from_secs(10)).await;
    let third_room = Uuid::now_v7();
    let third = rig.join(&ada, third_room).await;
    pass(Duration::from_secs(5)).await;
    rig.handler.hold(12);
    rig.handler.hold(13);
    send(&second, 12).await;
    send(&third, 13).await;
    pass(Duration::from_secs(11)).await;
    assert!(waiting(&mut second).await.is_none(), "its ping is answered");

    rig.handler.open(11);
    rig.applying(12).await;
    // An edit of a second person there is answered: the third socket's update is not ahead of it.
    let mut ben = rig.join(&rig.person(), third_room).await;
    send(&ben, 2).await;
    acked(&mut ben).await;
    assert_eq!(rig.handler.checks_of(13), 0);
}
