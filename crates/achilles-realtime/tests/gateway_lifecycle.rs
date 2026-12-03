#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-6 fan-out, queues, the session lifecycle and shutdown (plan behaviours 28
//! to 34). Written by the lead before the build; do not edit to make them pass.

mod support;

use std::time::{Duration, SystemTime};

use achilles_auth::OrgRole;
use achilles_realtime::bus::{RealtimeBus, Topic};
use achilles_realtime::gateway::{AdmitError, GatewaySettings};
use achilles_realtime::protocol::Event;
use serde_json::{Value, json};
use support::{End, World, fast};
use uuid::Uuid;

const QUIET: Duration = Duration::from_millis(150);

fn event(org_id: Uuid, n: u64) -> Event {
    Event {
        id: Uuid::now_v7(),
        event_type: "message.created".to_owned(),
        occurred_at: SystemTime::now(),
        tenant_id: org_id,
        data: json!({"n": n}),
    }
}

fn n_of(frame: &Value) -> Option<u64> {
    (frame["type"] == "event").then(|| frame["event"]["data"]["n"].as_u64().unwrap())
}

#[tokio::test]
async fn twenty_eight_a_topic_is_removed_when_its_last_subscription_drops() {
    let world = World::new(fast());
    let topic = Topic::Presence {
        user_id: Uuid::now_v7(),
    };
    let first = world.bus.subscribe(&topic);
    let second = world.bus.subscribe(&topic);
    assert_eq!(world.bus.topic_count(), 1);
    drop(first);
    assert_eq!(world.bus.topic_count(), 1);
    drop(second);
    assert_eq!(world.bus.topic_count(), 0);
}

#[tokio::test]
async fn twenty_eight_sockets_leave_no_topics_behind() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let peers: Vec<_> = (0..5).map(|_| world.user(org, OrgRole::Member)).collect();
    let mut client = world.connect(&me).await;
    let ids: Vec<Uuid> = peers.iter().map(|p| p.user_id).collect();
    client.watch(&ids).await;
    client.watch(&ids[..2]).await;
    client.hang_up();
    client.task.await.unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(world.bus.topic_count(), 0);
}

#[tokio::test]
async fn thirty_one_an_event_reaches_only_that_users_sockets_in_that_org() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let me_elsewhere = achilles_auth::SessionContext {
        session_id: Uuid::now_v7(),
        org_id: Uuid::now_v7(),
        ..me.clone()
    };
    world.sessions.add(&me_elsewhere);
    let peer = world.user(org, OrgRole::Member);
    let mut a = world.connect(&me).await;
    let mut b = world.connect(&world.another_session(&me)).await;
    let mut elsewhere = world.connect(&me_elsewhere).await;
    let mut other = world.connect(&peer).await;

    let sent = event(org, 1);
    world.gateway.publish_to_user(org, me.user_id, sent.clone());
    let expected = json!({"type": "event", "event": {
        "id": sent.id.to_string(),
        "type": "message.created",
        "occurredAt": achilles_core::time::format_ts(sent.occurred_at),
        "tenantId": org.to_string(),
        "data": {"n": 1},
    }});
    assert_eq!(a.frame().await, expected);
    assert_eq!(b.frame().await, expected);
    assert_eq!(elsewhere.frame_within(QUIET).await, None);
    assert_eq!(other.frame_within(QUIET).await, None);

    world.gateway.request_resync(org, me.user_id);
    assert_eq!(a.frame().await, json!({"type": "resync"}));
    assert_eq!(b.frame().await, json!({"type": "resync"}));
    assert_eq!(elsewhere.frame_within(QUIET).await, None);
}

#[tokio::test]
async fn twenty_nine_an_overflow_discards_the_queue_and_sends_one_resync_first() {
    let world = World::new(GatewaySettings {
        queue_capacity: 4,
        write_timeout: Duration::from_secs(5),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    client.stall_writes(true);
    for n in 0..20 {
        world
            .gateway
            .publish_to_user(org, me.user_id, event(org, n));
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    client.stall_writes(false);
    world
        .gateway
        .publish_to_user(org, me.user_id, event(org, 100));

    let mut frames = Vec::new();
    while let Some(frame) = client.frame_within(QUIET).await {
        frames.push(frame);
    }
    let resyncs: Vec<usize> = frames
        .iter()
        .enumerate()
        .filter(|(_, f)| f["type"] == "resync")
        .map(|(i, _)| i)
        .collect();
    assert_eq!(resyncs.len(), 1, "{frames:?}");
    let after: Vec<u64> = frames[resyncs[0]..].iter().filter_map(n_of).collect();
    assert_eq!(after.last(), Some(&100), "{frames:?}");
    assert!(after.len() < 20, "frames were dropped: {frames:?}");
    // At most the one frame that was mid-write when the queue filled comes before the resync.
    assert!(resyncs[0] <= 1, "{frames:?}");
}

#[tokio::test]
async fn twenty_nine_a_resync_is_sent_even_when_nothing_follows() {
    let world = World::new(GatewaySettings {
        queue_capacity: 2,
        write_timeout: Duration::from_secs(5),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    client.stall_writes(true);
    for n in 0..10 {
        world
            .gateway
            .publish_to_user(org, me.user_id, event(org, n));
    }
    client.stall_writes(false);
    let mut saw_resync = false;
    while let Some(frame) = client.frame_within(QUIET).await {
        saw_resync |= frame["type"] == "resync";
    }
    assert!(saw_resync);
}

#[tokio::test]
async fn twenty_nine_no_queued_presence_change_arrives_after_a_newer_snapshot() {
    let world = World::new(GatewaySettings {
        write_timeout: Duration::from_secs(5),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let a = world.user(org, OrgRole::Member);
    let b = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    client.watch(&[a.user_id]).await;
    client.stall_writes(true);
    let _a_socket = world.connect(&a).await; // queues presence.changed(a, online)
    tokio::time::sleep(Duration::from_millis(50)).await;
    let ids = [b.user_id.to_string()];
    client.send_json(json!({"type": "presence.watch", "userIds": ids}));
    tokio::time::sleep(Duration::from_millis(50)).await;
    client.stall_writes(false);
    let mut frames = Vec::new();
    while let Some(frame) = client.frame_within(QUIET).await {
        frames.push(frame);
    }
    let snapshot_at = frames
        .iter()
        .position(|f| f["type"] == "presence.snapshot")
        .expect("a snapshot");
    assert!(
        frames[snapshot_at..]
            .iter()
            .all(|f| f["userId"] != a.user_id.to_string()),
        "{frames:?}"
    );
}

#[tokio::test]
async fn thirty_a_stalled_write_drops_the_transport() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    client.stall_writes(true);
    world
        .gateway
        .publish_to_user(org, me.user_id, event(org, 1));
    tokio::time::timeout(Duration::from_secs(2), &mut client.task)
        .await
        .expect("the socket task ends after the 300 ms write timeout")
        .unwrap();
    client.stall_writes(false);
    let (_, end) = client.end().await;
    assert_eq!(end, End::Dropped);
}

#[tokio::test]
async fn thirty_two_disconnect_session_closes_only_that_session() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mine_too = world.another_session(&me);
    let mut target = world.connect(&me).await;
    let mut kept = world.connect(&mine_too).await;
    world
        .gateway
        .publish_to_user(org, me.user_id, event(org, 1));
    world.gateway.disconnect_session(me.session_id);
    let (frames, end) = target.end().await;
    assert_eq!(end, End::Closed(4401));
    assert_eq!(frames.last().unwrap()["error"]["code"], "unauthenticated");
    let _ = kept.frame().await; // the event
    kept.send_json(json!({"type": "ping"}));
    assert_eq!(kept.frame().await, json!({"type": "pong"}));
}

#[tokio::test]
async fn thirty_two_disconnect_user_by_org_or_everywhere() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let elsewhere = achilles_auth::SessionContext {
        session_id: Uuid::now_v7(),
        org_id: Uuid::now_v7(),
        ..me.clone()
    };
    world.sessions.add(&elsewhere);
    let mut here = world.connect(&me).await;
    let mut there = world.connect(&elsewhere).await;
    world.gateway.disconnect_user(me.user_id, Some(org));
    here.expect_error_close("unauthenticated", 4401).await;
    there.send_json(json!({"type": "ping"}));
    assert_eq!(there.frame().await, json!({"type": "pong"}));
    world.gateway.disconnect_user(me.user_id, None);
    there.expect_error_close("unauthenticated", 4401).await;
}

#[tokio::test]
async fn thirty_two_a_stalled_peer_is_dropped_within_the_close_budget() {
    let world = World::new(GatewaySettings {
        write_timeout: Duration::from_secs(5),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    client.stall_writes(true);
    world
        .gateway
        .publish_to_user(org, me.user_id, event(org, 1));
    tokio::time::sleep(Duration::from_millis(30)).await;
    world.gateway.disconnect_session(me.session_id);
    tokio::time::timeout(Duration::from_secs(1), &mut client.task)
        .await
        .expect("dropped within the 200 ms budget, not the 5 s write timeout")
        .unwrap();
}

#[tokio::test]
async fn thirty_three_a_revoked_session_is_closed_on_the_tick_and_an_outage_is_not() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let survivor = world.user(org, OrgRole::Member);
    let mut client = world.connect(&me).await;
    let mut kept = world.connect(&survivor).await;
    world.sessions.revoke(me.session_id);
    client.expect_error_close("unauthenticated", 4401).await;

    world
        .sessions
        .unavailable
        .store(true, std::sync::atomic::Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(500)).await;
    kept.send_json(json!({"type": "ping"}));
    assert_eq!(kept.frame().await, json!({"type": "pong"}));
}

#[tokio::test]
async fn thirty_four_shutdown_closes_every_socket_with_1001_and_refuses_new_ones() {
    let world = World::new(fast());
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mut ready = world.connect(&me).await;
    let mut waiting = world.open();
    let admission = world.gateway.admit(support::IP).unwrap();

    let started = std::time::Instant::now();
    let gateway = world.gateway.clone();
    let shutdown = tokio::spawn(async move { gateway.shutdown(Duration::from_secs(2)).await });
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(matches!(
        world.gateway.admit(support::IP),
        Err(AdmitError::ShuttingDown)
    ));

    for client in [&mut ready, &mut waiting] {
        let (frames, end) = client.end().await;
        assert_eq!(end, End::Closed(1001));
        assert!(
            frames.iter().all(|f| f["type"] != "error"),
            "no error frame on shutdown: {frames:?}"
        );
    }
    assert!(!shutdown.is_finished(), "an admission is still outstanding");
    drop(admission);
    shutdown.await.unwrap();
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn thirty_four_an_admission_that_reaches_run_during_shutdown_closes_at_once() {
    let world = World::new(fast());
    let gateway = world.gateway.clone();
    let mut client = world.open(); // admitted and running
    let shutdown = tokio::spawn(async move { gateway.shutdown(Duration::from_secs(2)).await });
    let (_, end) = client.end().await;
    assert_eq!(end, End::Closed(1001));
    shutdown.await.unwrap();
}

#[tokio::test]
async fn thirty_four_shutdown_returns_at_its_timeout_with_a_stalled_peer() {
    let world = World::new(GatewaySettings {
        write_timeout: Duration::from_secs(10),
        close_budget: Duration::from_secs(10),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let client = world.connect(&me).await;
    client.stall_writes(true);
    world
        .gateway
        .publish_to_user(org, me.user_id, event(org, 1));
    tokio::time::sleep(Duration::from_millis(30)).await;
    let started = std::time::Instant::now();
    world.gateway.shutdown(Duration::from_millis(300)).await;
    assert!(started.elapsed() < Duration::from_secs(1));
}
