#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Every turn and every slot is given back, however the update that held it ends.

mod lanes_support;
mod support;

use lanes_support::{Rig, acked, closed, send, settle, within};
use support::{Client, GENERATION, Peer};
use uuid::Uuid;

/// Nothing is held, and nothing is kept for a person with no socket.
fn all_free(rig: &Rig, slots: usize) {
    assert_eq!(rig.manager.free_apply_slots(), slots, "slots");
    assert_eq!(rig.manager.lanes_kept(), 0, "people");
}

async fn gone(mut client: Client) {
    client.hang_up();
    settle().await;
}

/// A heavy update of writer 90 that holds the one slot.
async fn holding(rig: &Rig) -> Client {
    let holder = rig.join(&rig.person(), Uuid::now_v7()).await;
    rig.handler.heavy(90);
    rig.handler.hold(90);
    send(&holder, 90).await;
    rig.applying(90).await;
    assert_eq!(rig.manager.free_apply_slots(), 0);
    assert_eq!(rig.manager.lanes_kept(), 1);
    holder
}

#[tokio::test(start_paused = true)]
async fn after_a_refusal_both_are_free() {
    let rig = Rig::new(1);
    let ada = rig.person();
    let mut refused = rig.join(&ada, Uuid::now_v7()).await;
    let mut other = rig.join(&ada, Uuid::now_v7()).await;
    rig.handler.heavy(1);
    rig.handler.hold(1);
    refused.update(GENERATION, Peer::new(1).bad_element());
    rig.applying(1).await;
    assert_eq!(rig.manager.free_apply_slots(), 0);
    rig.handler.open(1);
    closed(&mut refused, 4400).await;
    send(&other, 2).await;
    acked(&mut other).await;
    gone(refused).await;
    gone(other).await;
    all_free(&rig, 1);
}

#[tokio::test(start_paused = true)]
async fn after_a_panic_in_the_apply_both_are_free() {
    let rig = Rig::new(1);
    let mut ada = rig.join(&rig.person(), Uuid::now_v7()).await;
    rig.handler.heavy(1);
    rig.handler.panic_on(1);
    send(&ada, 1).await;
    closed(&mut ada, 4400).await;
    gone(ada).await;
    all_free(&rig, 1);
}

#[tokio::test(start_paused = true)]
async fn a_member_who_left_while_waiting_for_a_slot_gives_both_back() {
    let rig = Rig::new(1);
    let mut holder = holding(&rig).await;
    let room = Uuid::now_v7();
    let ada = rig.join(&rig.person(), room).await;
    let mut ben = rig.join(&rig.person(), room).await;
    rig.handler.heavy(1);
    send(&ada, 1).await;
    // His answer shows that hers waits in the room.
    send(&ben, 2).await;
    acked(&mut ben).await;
    assert_eq!(rig.manager.lanes_kept(), 3);
    gone(ada).await;
    assert_eq!(rig.manager.lanes_kept(), 2);
    gone(ben).await;
    rig.handler.open(90);
    acked(&mut holder).await;
    gone(holder).await;
    all_free(&rig, 1);
}

#[tokio::test(start_paused = true)]
async fn a_room_that_ends_with_a_waiting_update_gives_up_its_place() {
    let rig = Rig::new(1);
    let mut holder = holding(&rig).await;
    let room = Uuid::now_v7();
    let mut ada = rig.join(&rig.person(), room).await;
    rig.handler.heavy(1);
    send(&ada, 1).await;
    let mut ben = rig.join(&rig.person(), room).await;
    send(&ben, 2).await;
    acked(&mut ben).await;
    within("the close", rig.manager.close_asset(room)).await;
    ada.expect_update().await;
    closed(&mut ada, 4409).await;
    gone(ada).await;
    gone(ben).await;
    rig.handler.open(90);
    acked(&mut holder).await;
    gone(holder).await;
    all_free(&rig, 1);
}

#[tokio::test(start_paused = true)]
async fn a_socket_that_ends_during_its_apply_frees_both_when_the_apply_does() {
    let rig = Rig::new(1);
    let holder = holding(&rig).await;
    gone(holder).await;
    assert_eq!(rig.manager.free_apply_slots(), 0, "the apply still runs");
    assert_eq!(rig.manager.lanes_kept(), 1);
    let manager = std::sync::Arc::clone(&rig.manager);
    let shutdown = tokio::spawn(async move { manager.shutdown().await });
    settle().await;
    rig.handler.open(90);
    within("the shutdown", shutdown).await.unwrap();
    all_free(&rig, 1);
}
