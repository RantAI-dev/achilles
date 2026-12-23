#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! An update that waits, at its socket for the person's turn or in its room for a slot, ends with
//! whatever ends its sender, and after 30 seconds. Nothing of it is applied then.

mod lanes_support;
mod support;

use std::time::Duration;

use achilles_auth::SessionContext;
use achilles_collab::config::CollabConfig;
use achilles_collab::manager::RecheckScope;
use lanes_support::{Rig, acked, closed, pass, send, settle, silent, within};
use support::{Client, GENERATION, Peer};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Waits {
    /// At the socket: the person's other document holds their turn.
    ForTheirTurn,
    /// In the room: somebody else's update holds the one slot.
    ForASlot,
}

const BOTH: [Waits; 2] = [Waits::ForTheirTurn, Waits::ForASlot];

struct Stuck {
    rig: Rig,
    ada: SessionContext,
    room: Uuid,
    /// Ada's socket whose update, by writer 1, waits.
    client: Client,
    /// The socket whose apply is in the way, held as writer `blocking`.
    other: Client,
    blocking: u64,
}

async fn stuck(waits: Waits) -> Stuck {
    let rig = Rig::new(1);
    let ada = rig.person();
    let room = Uuid::now_v7();
    // Another session of the same person, or somebody else.
    let (holder, blocking) = match waits {
        Waits::ForTheirTurn => {
            let mut second = ada.clone();
            second.session_id = Uuid::now_v7();
            rig.sessions.add(&second);
            (second, 11)
        }
        Waits::ForASlot => (rig.person(), 90),
    };
    let other = rig.join(&holder, Uuid::now_v7()).await;
    rig.handler.heavy(blocking);
    rig.handler.hold(blocking);
    send(&other, blocking).await;
    rig.applying(blocking).await;
    let client = rig.join(&ada, room).await;
    rig.handler.heavy(1);
    send(&client, 1).await;
    // A join is answered after what reached the room before it, so the update waits now, however
    // long its check took on the blocking pool.
    rig.join(&rig.person(), room).await;
    Stuck {
        rig,
        ada,
        room,
        client,
        other,
        blocking,
    }
}

impl Stuck {
    /// Frees what was in the way. The socket that had it sends another heavy update, which
    /// waits behind the first for the turn or the slot had the first still waited.
    async fn nothing_applied_it(&mut self) {
        self.rig.handler.open(self.blocking);
        acked(&mut self.other).await;
        self.rig.handler.heavy(3);
        send(&self.other, 3).await;
        acked(&mut self.other).await;
        assert!(!self.rig.handler.applies().contains(&1), "it was applied");
        assert_eq!(self.rig.committed(self.room), 0);
    }
}

#[tokio::test(start_paused = true)]
async fn a_revoked_session_takes_its_waiting_update_with_it() {
    for waits in BOTH {
        let mut stuck = stuck(waits).await;
        stuck.rig.registry.disconnect_session(stuck.ada.session_id);
        closed(&mut stuck.client, 4401).await;
        settle().await;
        stuck.nothing_applied_it().await;
    }
}

#[tokio::test(start_paused = true)]
async fn access_lost_by_a_recheck_closes_4403_and_the_update_is_not_applied() {
    for waits in BOTH {
        let mut stuck = stuck(waits).await;
        stuck.rig.access.revoke(stuck.room, stuck.ada.user_id);
        within(
            "the recheck",
            stuck.rig.manager.recheck(RecheckScope::AssetUser {
                asset_id: stuck.room,
                user_id: stuck.ada.user_id,
            }),
        )
        .await;
        closed(&mut stuck.client, 4403).await;
        settle().await;
        stuck.nothing_applied_it().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_member_who_leaves_takes_their_waiting_update_along() {
    for waits in BOTH {
        let mut stuck = stuck(waits).await;
        stuck.client.hang_up();
        settle().await;
        stuck.nothing_applied_it().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_closed_asset_takes_the_waiting_update_along() {
    for waits in BOTH {
        let mut stuck = stuck(waits).await;
        within("the close", stuck.rig.manager.close_asset(stuck.room)).await;
        closed(&mut stuck.client, 4409).await;
        stuck.nothing_applied_it().await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_shutdown_closes_a_waiting_socket_at_once() {
    for waits in BOTH {
        let mut stuck = stuck(waits).await;
        let manager = std::sync::Arc::clone(&stuck.rig.manager);
        let shutdown = tokio::spawn(async move { manager.shutdown().await });
        closed(&mut stuck.client, 1001).await;
        stuck.rig.handler.open_all();
        within("the shutdown", shutdown).await.unwrap();
        assert!(!stuck.rig.handler.applies().contains(&1), "{waits:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn an_update_that_waits_30_seconds_closes_1013() {
    for waits in BOTH {
        let mut stuck = stuck(waits).await;
        pass(Duration::from_secs(29)).await;
        silent(&mut stuck.client).await;
        pass(Duration::from_secs(2)).await;
        closed(&mut stuck.client, 1013).await;
        stuck.nothing_applied_it().await;
    }
}

#[tokio::test(start_paused = true)]
async fn the_wait_does_not_start_again_when_the_update_moves_to_its_room() {
    let rig = Rig::new(1);
    let ada = rig.person();
    let room = Uuid::now_v7();
    let slot_holder = rig.join(&rig.person(), Uuid::now_v7()).await;
    rig.handler.heavy(90);
    rig.handler.hold(90);
    send(&slot_holder, 90).await;
    rig.applying(90).await;
    let mut first = rig.join(&ada, Uuid::now_v7()).await;
    rig.handler.hold(11);
    send(&first, 11).await;
    rig.applying(11).await;
    let mut second = rig.join(&ada, room).await;
    rig.handler.heavy(1);
    send(&second, 1).await;

    pass(Duration::from_secs(20)).await;
    silent(&mut second).await;
    rig.handler.open(11);
    acked(&mut first).await;
    // Now it waits in the room for the slot, with ten seconds left.
    within(
        "its check",
        rig.handler
            .watch()
            .wait_for(|seen| seen.checks.iter().any(|(writer, _)| *writer == 1)),
    )
    .await
    .unwrap();
    pass(Duration::from_secs(9)).await;
    silent(&mut second).await;
    pass(Duration::from_secs(2)).await;
    closed(&mut second, 1013).await;
    assert_eq!(rig.committed(room), 0);
}

/// The slot can come free before the room has read that the socket ended.
#[tokio::test(start_paused = true)]
async fn a_socket_that_ended_is_not_served_though_the_room_has_not_read_its_leave() {
    let mut stuck = stuck(Waits::ForASlot).await;
    let ben = stuck.rig.join(&stuck.rig.person(), stuck.room).await;
    // The room is busy with a light edit of another member.
    stuck.rig.handler.hold(2);
    send(&ben, 2).await;
    stuck.rig.applying(2).await;
    stuck.rig.handler.open(stuck.blocking);
    acked(&mut stuck.other).await;
    stuck.client.hang_up();
    settle().await;
    stuck.rig.handler.open(2);
    let mut late = stuck.rig.join(&stuck.rig.person(), stuck.room).await;
    send(&late, 3).await;
    acked(&mut late).await;
    assert!(!stuck.rig.handler.applies().contains(&1), "it was applied");
}

/// A rig whose person has a full queue: two frames, and their turn is held elsewhere.
async fn full_queue(idle: Duration) -> (Rig, Client, Client) {
    let rig = Rig::with_config(CollabConfig {
        inbound_frames: 2,
        idle_timeout: idle,
        apply_slots: 1,
        ..CollabConfig::default()
    });
    let ada = rig.person();
    let elsewhere = rig.join(&ada, Uuid::now_v7()).await;
    rig.handler.hold(11);
    send(&elsewhere, 11).await;
    rig.applying(11).await;
    let full = rig.join(&ada, Uuid::now_v7()).await;
    let writer = Peer::new(1);
    full.update(GENERATION, writer.paragraph("one"));
    full.update(GENERATION, writer.paragraph("two"));
    settle().await;
    (rig, elsewhere, full)
}

#[tokio::test(start_paused = true)]
async fn the_idle_clock_stands_while_a_full_queue_waits_and_the_wait_still_ends() {
    let (_rig, _elsewhere, mut full) = full_queue(Duration::from_secs(5)).await;
    pass(Duration::from_secs(20)).await;
    silent(&mut full).await;
    pass(Duration::from_secs(11)).await;
    closed(&mut full, 1013).await;
}

#[tokio::test(start_paused = true)]
async fn the_idle_clock_starts_again_when_the_socket_is_read_again() {
    let (rig, _elsewhere, mut full) = full_queue(Duration::from_secs(5)).await;
    pass(Duration::from_secs(12)).await;
    rig.handler.open(11);
    assert_eq!(acked(&mut full).await, 1);
    assert_eq!(acked(&mut full).await, 2);
    pass(Duration::from_secs(4)).await;
    silent(&mut full).await;
    pass(Duration::from_secs(2)).await;
    closed(&mut full, 4408).await;
}

/// The queue stops the reading by its bytes long before it holds as many frames as it may.
#[tokio::test(start_paused = true)]
async fn a_queue_full_by_bytes_whose_turn_never_comes_closes_1013() {
    let rig = Rig::with_config(CollabConfig {
        idle_timeout: Duration::from_secs(5),
        byte_rate_burst: 32 << 20,
        apply_slots: 1,
        ..CollabConfig::default()
    });
    let ada = rig.person();
    let elsewhere = rig.join(&ada, Uuid::now_v7()).await;
    rig.handler.hold(11);
    send(&elsewhere, 11).await;
    rig.applying(11).await;
    let mut full = rig.join(&ada, Uuid::now_v7()).await;
    let writer = Peer::new(1);
    let long = "x".repeat(900_000);
    for _ in 0..5 {
        full.update(GENERATION, writer.paragraph(&long));
    }
    // Longer than the idle timeout: the clock stands only because the socket is not read.
    pass(Duration::from_secs(29)).await;
    silent(&mut full).await;
    pass(Duration::from_secs(2)).await;
    closed(&mut full, 1013).await;
}
