#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-6 screen-scoped presence (plan behaviours 22 to 27 and the visibility half
//! of 33). Written by the lead before the build; do not edit to make them pass.

mod support;

use std::sync::atomic::Ordering;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_realtime::protocol::PresenceStatus;
use serde_json::json;
use support::{World, fast};
use uuid::Uuid;

const QUIET: Duration = Duration::from_millis(150);

fn online(id: Uuid) -> (Uuid, String) {
    (id, "online".to_owned())
}
fn offline(id: Uuid) -> (Uuid, String) {
    (id, "offline".to_owned())
}

#[tokio::test]
async fn twenty_two_twenty_three_the_snapshot_lists_visible_ids_in_order_without_duplicates() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let peer = world.user(org, OrgRole::Member);
    let guest = world.user(org, OrgRole::Guest);
    let stranger = world.user(Uuid::now_v7(), OrgRole::Member);
    let mut client = world.connect(&me).await;
    let snapshot = client
        .watch(&[
            guest.user_id,
            stranger.user_id,
            me.user_id,
            Uuid::now_v7(),
            peer.user_id,
            guest.user_id,
        ])
        .await;
    assert_eq!(
        snapshot,
        vec![
            offline(guest.user_id),
            online(me.user_id),
            offline(peer.user_id)
        ]
    );
}

#[tokio::test]
async fn twenty_two_limits_and_bad_ids_are_4400_and_empty_clears() {
    let world = World::new(fast());
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let hundred: Vec<Uuid> = (0..100).map(|_| Uuid::now_v7()).collect();
    let mut client = world.connect(&me).await;
    assert_eq!(client.watch(&hundred).await, vec![]);
    // 101 entries with a duplicate are 100 distinct ids: accepted.
    let mut with_dup: Vec<String> = hundred.iter().map(ToString::to_string).collect();
    with_dup.push(hundred[0].to_string());
    client.send_json(json!({"type": "presence.watch", "userIds": with_dup}));
    assert_eq!(client.frame().await["type"], "presence.snapshot");
    assert_eq!(client.watch(&[]).await, vec![]);

    let mut too_many = world.connect(&me).await;
    let ids: Vec<String> = (0..101).map(|_| Uuid::now_v7().to_string()).collect();
    too_many.send_json(json!({"type": "presence.watch", "userIds": ids}));
    too_many.expect_error_close("invalid_request", 4400).await;

    let mut bad = world.connect(&me).await;
    bad.send_json(json!({"type": "presence.watch", "userIds": ["not-a-uuid"]}));
    bad.expect_error_close("invalid_request", 4400).await;
}

#[tokio::test]
async fn twenty_four_changes_reach_watchers_of_that_user_only() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let watcher_s = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let other = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&watcher_s).await;
    assert_eq!(
        watcher.watch(&[target.user_id]).await,
        vec![offline(target.user_id)]
    );

    let _other_socket = world.connect(&other).await;
    let mut target_socket = world.connect(&target).await;
    assert_eq!(
        watcher.frame().await,
        json!({"type": "presence.changed", "userId": target.user_id.to_string(), "status": "online"})
    );
    target_socket.hang_up();
    assert_eq!(
        watcher.frame().await,
        json!({"type": "presence.changed", "userId": target.user_id.to_string(), "status": "offline"})
    );
    assert_eq!(
        watcher.frame_within(QUIET).await,
        None,
        "nothing about `other`"
    );
}

#[tokio::test]
async fn twenty_four_a_replaced_set_stops_old_updates() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let a = world.user(org, OrgRole::Member);
    let b = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    client.watch(&[a.user_id]).await;
    assert_eq!(client.watch(&[b.user_id]).await, vec![offline(b.user_id)]);
    let _a_socket = world.connect(&a).await;
    let _b_socket = world.connect(&b).await;
    assert_eq!(client.frame().await["userId"], b.user_id.to_string());
    assert_eq!(client.frame_within(QUIET).await, None);
}

#[tokio::test]
async fn twenty_five_a_guest_watcher_sees_only_themself() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let guest = world.user(org, OrgRole::Guest);
    let member = world.user(org, OrgRole::Member);
    let _member_socket = world.connect(&member).await;
    let mut client = world.connect(&guest).await;
    assert_eq!(
        client.watch(&[member.user_id, guest.user_id]).await,
        vec![online(guest.user_id)]
    );
}

#[tokio::test]
async fn twenty_six_two_sockets_one_user_and_the_offline_grace() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;

    let mut first = world.connect(&target).await;
    assert_eq!(watcher.frame().await["status"], "online");
    let mut second = world.connect(&target).await;
    first.hang_up();
    assert_eq!(
        watcher.frame_within(Duration::from_millis(500)).await,
        None,
        "one socket is left"
    );
    second.hang_up();
    second.task.await.unwrap();
    // Inside the 300 ms grace the user still reads online.
    assert_eq!(
        world.gateway.presence_of(target.user_id),
        PresenceStatus::Online
    );
    assert_eq!(watcher.frame().await["status"], "offline");
    assert_eq!(
        world.gateway.presence_of(target.user_id),
        PresenceStatus::Offline
    );
}

#[tokio::test]
async fn twenty_six_a_reconnect_inside_the_grace_publishes_nothing() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;
    let mut first = world.connect(&target).await;
    assert_eq!(watcher.frame().await["status"], "online");

    first.hang_up();
    first.task.await.unwrap();
    let _again = world.connect(&target).await;
    assert_eq!(watcher.frame_within(Duration::from_millis(600)).await, None);
    assert_eq!(
        world.gateway.presence_of(target.user_id),
        PresenceStatus::Online
    );
}

#[tokio::test]
async fn twenty_six_rapid_flaps_end_in_the_true_state() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;
    for _ in 0..5 {
        let mut s = world.connect(&target).await;
        s.hang_up();
        s.task.await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let _last = world.connect(&target).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        world.gateway.presence_of(target.user_id),
        PresenceStatus::Online
    );
    let mut last_status = None;
    while let Some(frame) = watcher.frame_within(QUIET).await {
        last_status = Some(frame["status"].clone());
    }
    assert_eq!(last_status, Some(json!("online")));
}

#[tokio::test]
async fn twenty_six_a_socket_that_never_became_ready_changes_nothing() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;
    let ticket = world.ticket(&target);
    world.sessions.revoke(target.session_id);
    let mut failed = world.open();
    failed.send_json(json!({"type": "auth", "ticket": ticket}));
    failed.expect_error_close("unauthenticated", 4401).await;
    assert_eq!(watcher.frame_within(Duration::from_millis(500)).await, None);
}

#[tokio::test]
async fn twenty_seven_a_visibility_failure_on_watch_is_1013() {
    let world = World::new(fast());
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let mut client = world.connect(&me).await;
    world.visibility.failing.store(true, Ordering::SeqCst);
    client.send_json(json!({"type": "presence.watch", "userIds": [me.user_id.to_string()]}));
    client.expect_error_close("unavailable", 1013).await;
}

#[tokio::test]
async fn thirty_three_the_tick_drops_users_who_are_no_longer_visible() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;
    world
        .visibility
        .hidden
        .lock()
        .unwrap()
        .insert(target.user_id);
    // Two 200 ms ticks.
    tokio::time::sleep(Duration::from_millis(450)).await;
    let _target_socket = world.connect(&target).await;
    assert_eq!(watcher.frame_within(Duration::from_millis(300)).await, None);
}

#[tokio::test]
async fn thirty_three_the_tick_uses_the_refreshed_role() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;
    world.sessions.set_role(me.session_id, OrgRole::Guest);
    tokio::time::sleep(Duration::from_millis(450)).await;
    let _target_socket = world.connect(&target).await;
    assert_eq!(watcher.frame_within(Duration::from_millis(300)).await, None);
}

#[tokio::test]
async fn thirty_three_a_failing_visibility_on_the_tick_keeps_the_socket_and_the_set() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let target = world.user(org, OrgRole::Member);
    let mut watcher = world.connect(&me).await;
    watcher.watch(&[target.user_id]).await;
    world.visibility.failing.store(true, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(450)).await;
    let _target_socket = world.connect(&target).await;
    assert_eq!(watcher.frame().await["status"], "online");
}
