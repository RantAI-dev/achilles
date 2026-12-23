#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A heavy update that finds every slot taken waits in its room without holding the room up, and
//! the waiting ones are served in order.

mod lanes_support;
mod support;

use lanes_support::{Rig, acked, closed, send, settle, silent, within};
use support::Client;
use uuid::Uuid;

/// A rig with one slot, and somebody's heavy update holding it.
async fn taken() -> (Rig, Client) {
    let rig = Rig::new(1);
    let holder = rig.join(&rig.person(), Uuid::now_v7()).await;
    rig.handler.heavy(90);
    rig.handler.hold(90);
    send(&holder, 90).await;
    rig.applying(90).await;
    (rig, holder)
}

/// A new member of `room` sends one heavy update as `writer`.
async fn heavy(rig: &Rig, room: Uuid, writer: u64) -> Client {
    let client = rig.join(&rig.person(), room).await;
    rig.handler.heavy(writer);
    send(&client, writer).await;
    client
}

/// A light edit that is answered: the room has handled everything sent to it before.
async fn marker(rig: &Rig, room: Uuid, writer: u64) {
    let mut client = rig.join(&rig.person(), room).await;
    send(&client, writer).await;
    acked(&mut client).await;
}

#[tokio::test(start_paused = true)]
async fn a_member_is_served_while_anothers_heavy_update_waits() {
    let (rig, _holder) = taken().await;
    let room = Uuid::now_v7();
    let mut ada = heavy(&rig, room, 1).await;
    marker(&rig, room, 2).await;
    assert_eq!(rig.handler.applies(), [90, 2]);
    ada.expect_update().await;
    silent(&mut ada).await;
    rig.handler.open(90);
    acked(&mut ada).await;
}

#[tokio::test(start_paused = true)]
async fn a_person_busy_elsewhere_does_not_hold_a_member_back() {
    let rig = Rig::new(1);
    let room = Uuid::now_v7();
    let ada = rig.person();
    let elsewhere = rig.join(&ada, Uuid::now_v7()).await;
    let mut here = rig.join(&ada, room).await;
    rig.handler.hold(11);
    send(&elsewhere, 11).await;
    rig.applying(11).await;
    send(&here, 12).await;
    marker(&rig, room, 2).await;
    assert_eq!(rig.handler.applies(), [11, 2]);
    rig.handler.open(11);
    here.expect_update().await;
    acked(&mut here).await;
}

#[tokio::test(start_paused = true)]
async fn waiting_updates_hold_back_a_leave_an_edit_and_a_shutdown_for_one_apply_at_most() {
    let (rig, mut holder) = taken().await;
    let room = Uuid::now_v7();
    let mut waiting = Vec::new();
    for writer in [21, 22, 23, 24] {
        rig.handler.hold(writer);
        waiting.push(heavy(&rig, room, writer).await);
    }
    let mut ben = rig.join(&rig.person(), room).await;
    rig.handler.open(90);
    acked(&mut holder).await;
    rig.applying(21).await;

    // While the room is busy with the first of them.
    send(&ben, 2).await;
    waiting[3].hang_up();
    settle().await;
    let manager = std::sync::Arc::clone(&rig.manager);
    let shutdown = tokio::spawn(async move { manager.shutdown().await });
    settle().await;
    rig.handler.open(21);

    // The shutdown reaches the sockets itself, so the answer to the edit may never be read.
    closed(&mut ben, 1001).await;
    within("the shutdown", shutdown).await.unwrap();
    assert_eq!(rig.handler.applies(), [90, 21, 2]);
    assert_eq!(rig.handler.checks_of(22), 1, "it was not tried again");
}

#[tokio::test(start_paused = true)]
async fn a_new_heavy_update_goes_behind_the_waiting_ones() {
    let (rig, mut holder) = taken().await;
    let room = Uuid::now_v7();
    let _first = heavy(&rig, room, 21).await;
    let _second = heavy(&rig, room, 22).await;
    let late = rig.join(&rig.person(), room).await;
    rig.handler.heavy(23);
    for writer in [21, 22, 23] {
        rig.handler.hold(writer);
    }
    rig.handler.open(90);
    acked(&mut holder).await;
    rig.applying(21).await;
    send(&late, 23).await;
    rig.handler.open(21);
    rig.applying(22).await;
    assert_eq!(rig.handler.checks_of(23), 1, "checked, and parked behind");
    assert_eq!(rig.handler.applies(), [90, 21, 22]);
    rig.handler.open(22);
    rig.applying(23).await;
}

#[tokio::test(start_paused = true)]
async fn slots_go_to_the_rooms_in_the_order_they_asked() {
    let (rig, _holder) = taken().await;
    let mut sockets = Vec::new();
    for writer in [21, 22, 23] {
        let room = Uuid::now_v7();
        rig.handler.hold(writer);
        sockets.push(heavy(&rig, room, writer).await);
        marker(&rig, room, writer + 10).await;
    }
    rig.handler.open(90);
    for (writer, next) in [(21, 22), (22, 23)] {
        rig.applying(writer).await;
        assert!(!rig.handler.applies().contains(&next));
        rig.handler.open(writer);
    }
    rig.applying(23).await;
}

#[tokio::test(start_paused = true)]
async fn an_update_that_waited_is_checked_again_on_the_document_as_it_is_then() {
    let (rig, _holder) = taken().await;
    let room = Uuid::now_v7();
    let mut ada = heavy(&rig, room, 1).await;
    marker(&rig, room, 2).await;
    rig.handler.open(90);
    ada.expect_update().await;
    assert_eq!(acked(&mut ada).await, 2);
    let checks: Vec<Vec<u8>> = rig
        .handler
        .seen()
        .checks
        .into_iter()
        .filter_map(|(writer, sv)| (writer == 1).then_some(sv))
        .collect();
    assert_eq!(checks.len(), 2);
    assert_ne!(checks[0], checks[1], "the second saw the other's edit");
}
