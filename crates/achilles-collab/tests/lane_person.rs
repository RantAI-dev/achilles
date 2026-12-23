#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! One person applies one update at a time over all their documents, and the server applies only a
//! few heavy ones at once. Nobody else waits for either.

mod lanes_support;
mod support;

use lanes_support::{HEAVY, Rig, acked, send, silent};
use uuid::Uuid;

/// An edit of a second person in `asset`. Its ACK shows that the room has handled what reached it
/// before, and that nothing there waits.
async fn edit(rig: &Rig, asset: Uuid, writer: u64) {
    let mut other = rig.join(&rig.person(), asset).await;
    send(&other, writer).await;
    acked(&mut other).await;
}

#[tokio::test(start_paused = true)]
async fn one_person_has_one_update_applying_over_all_their_documents() {
    for cost in [1, HEAVY] {
        let rig = Rig::new(4);
        let ada = rig.person();
        let rooms = [Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7()];
        let mut sockets = Vec::new();
        for room in rooms {
            sockets.push(rig.join(&ada, room).await);
        }
        for writer in [11, 12, 13] {
            rig.handler.cost(writer, cost);
            rig.handler.hold(writer);
        }
        send(&sockets[0], 11).await;
        rig.applying(11).await;
        send(&sockets[1], 12).await;
        send(&sockets[2], 13).await;
        edit(&rig, rooms[1], 2).await;
        assert_eq!(rig.handler.applies(), [11, 2], "cost {cost}");
        assert_eq!(rig.handler.checks_of(12), 0, "not even checked");

        rig.handler.open(11);
        rig.applying(12).await;
        edit(&rig, rooms[2], 3).await;
        assert_eq!(rig.handler.checks_of(13), 0, "one at a time, in order");
        rig.handler.open(12);
        rig.applying(13).await;
        rig.handler.open(13);
        // The edit of the second person reached this socket before its ACK.
        sockets[2].expect_update().await;
        acked(&mut sockets[2]).await;
    }
}

#[tokio::test(start_paused = true)]
async fn another_persons_ordinary_edits_go_on_while_every_slot_is_taken() {
    let rig = Rig::new(1);
    let (busy_room, free_room, third_room) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
    let mut ada = rig.join(&rig.person(), busy_room).await;
    rig.handler.heavy(11);
    rig.handler.hold(11);
    send(&ada, 11).await;
    rig.applying(11).await;
    assert_eq!(rig.manager.free_apply_slots(), 0);

    // An edit at the bound is an ordinary one: it needs no slot.
    rig.handler.cost(2, 1 << 20);
    edit(&rig, free_room, 2).await;

    let mut carol = rig.join(&rig.person(), third_room).await;
    rig.handler.heavy(3);
    send(&carol, 3).await;
    edit(&rig, third_room, 4).await;
    assert_eq!(rig.handler.applies(), [11, 2, 4], "the heavy one waits");
    assert_eq!(rig.committed(third_room), 1);
    // The other member's edit reaches Carol; her own update is not answered.
    carol.expect_update().await;
    silent(&mut carol).await;

    rig.handler.open(11);
    acked(&mut ada).await;
    acked(&mut carol).await;
    assert_eq!(rig.committed(third_room), 2);
}

#[tokio::test(start_paused = true)]
async fn no_more_heavy_updates_apply_at_once_than_there_are_slots() {
    let rig = Rig::new(2);
    let mut sockets = Vec::new();
    let mut rooms = Vec::new();
    for writer in [21, 22, 23] {
        rig.handler.heavy(writer);
        rig.handler.hold(writer);
        rooms.push(Uuid::now_v7());
        sockets.push(rig.join(&rig.person(), rooms[rooms.len() - 1]).await);
        send(&sockets[sockets.len() - 1], writer).await;
        // One at a time, so that it is known which two find the slots.
        if writer != 23 {
            rig.applying(writer).await;
        }
    }
    edit(&rig, rooms[2], 2).await;
    assert_eq!(rig.handler.checks_of(23), 1);
    assert!(!rig.handler.applies().contains(&23));
    assert_eq!(rig.handler.seen().running, 2);
    rig.handler.open(21);
    rig.applying(23).await;
}
