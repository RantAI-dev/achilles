#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for W1-6 admission, the auth frame and frame limits (plan behaviours 11 to 15,
//! 18 to 21). Written by the lead before the build; do not edit to make them pass.

mod support;

use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::Ordering;
use std::time::Duration;

use achilles_auth::OrgRole;
use achilles_realtime::gateway::{AdmitError, GatewaySettings};
use achilles_realtime::protocol::PresenceStatus;
use achilles_realtime::socket::Inbound;
use serde_json::json;
use support::{End, World, fast};
use uuid::Uuid;

fn org() -> Uuid {
    Uuid::now_v7()
}

#[tokio::test]
async fn eleven_a_waiting_socket_cap_per_ip_and_overall() {
    let world = World::new(GatewaySettings {
        max_pending: 5,
        max_pending_per_ip: 2,
        ..fast()
    });
    let ip = |n: u8| IpAddr::V4(Ipv4Addr::new(10, 0, 1, n));
    let a1 = world.open_from(ip(1)).unwrap();
    let _a2 = world.open_from(ip(1)).unwrap();
    assert!(matches!(world.open_from(ip(1)), Err(AdmitError::Busy)));
    let _b = world.open_from(ip(2)).unwrap();
    let _c = world.open_from(ip(3)).unwrap();
    let _d = world.open_from(ip(4)).unwrap();
    assert!(
        matches!(world.open_from(ip(5)), Err(AdmitError::Busy)),
        "five sockets wait overall"
    );

    // Authenticating frees the waiting slot.
    let session = world.user(org(), OrgRole::Member);
    let mut a1 = a1;
    a1.send_json(json!({"type": "auth", "ticket": world.ticket(&session)}));
    assert_eq!(a1.frame().await["type"], "ready");
    assert!(world.open_from(ip(1)).is_ok());
}

#[tokio::test]
async fn eleven_a_waiting_slot_is_freed_when_the_socket_ends() {
    let world = World::new(GatewaySettings {
        max_pending_per_ip: 1,
        ..fast()
    });
    let mut first = world.open();
    assert!(matches!(
        world.open_from(support::IP),
        Err(AdmitError::Busy)
    ));
    first.expect_error_close("unauthenticated", 4401).await;
    first.task.await.unwrap();
    assert!(world.open_from(support::IP).is_ok());
}

#[tokio::test]
async fn twelve_no_auth_frame_in_time_is_4401() {
    let world = World::new(fast());
    let mut client = world.open();
    client.expect_error_close("unauthenticated", 4401).await;
}

#[tokio::test]
async fn twelve_a_first_frame_that_is_not_auth_is_4401() {
    let world = World::new(fast());
    for first in [
        Inbound::Text(json!({"type": "ping"}).to_string()),
        Inbound::Text("{not json".to_owned()),
        Inbound::Text(json!({"type": "auth", "ticket": "x", "extra": 1}).to_string()),
        Inbound::Binary,
    ] {
        let mut client = world.open();
        client.send(first);
        client.expect_error_close("unauthenticated", 4401).await;
    }
}

#[tokio::test]
async fn twelve_websocket_pings_and_pongs_do_not_count_as_the_first_frame() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let mut client = world.open();
    client.send(Inbound::Ping);
    client.send(Inbound::Pong);
    client.send_json(json!({"type": "auth", "ticket": world.ticket(&session)}));
    assert_eq!(client.frame().await["type"], "ready");
}

#[tokio::test]
async fn thirteen_an_unknown_ticket_is_4401_and_a_used_one_too() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let ticket = world.ticket(&session);
    let mut first = world.open();
    first.send_json(json!({"type": "auth", "ticket": ticket}));
    assert_eq!(first.frame().await["type"], "ready");
    let mut second = world.open();
    second.send_json(json!({"type": "auth", "ticket": ticket}));
    second.expect_error_close("unauthenticated", 4401).await;
    let mut unknown = world.open();
    unknown.send_json(json!({"type": "auth", "ticket": achilles_auth::new_token()}));
    unknown.expect_error_close("unauthenticated", 4401).await;
}

#[tokio::test]
async fn thirteen_an_inactive_session_is_4401_and_an_unavailable_check_is_1013() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let ticket = world.ticket(&session);
    world.sessions.revoke(session.session_id);
    let mut client = world.open();
    client.send_json(json!({"type": "auth", "ticket": ticket}));
    client.expect_error_close("unauthenticated", 4401).await;

    let other = world.user(org(), OrgRole::Member);
    let ticket = world.ticket(&other);
    world.sessions.unavailable.store(true, Ordering::SeqCst);
    let mut client = world.open();
    client.send_json(json!({"type": "auth", "ticket": ticket}));
    client.expect_error_close("unavailable", 1013).await;
}

#[tokio::test]
async fn fourteen_the_eleventh_socket_of_a_user_is_4429_across_orgs() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let mut open = Vec::new();
    for _ in 0..9 {
        open.push(world.connect(&session).await);
    }
    // The tenth lives in another org: the cap counts the user, not the membership.
    let other_org = achilles_auth::SessionContext {
        session_id: Uuid::now_v7(),
        org_id: org(),
        ..session.clone()
    };
    world.sessions.add(&other_org);
    open.push(world.connect(&other_org).await);
    let mut eleventh = world.open();
    eleventh.send_json(json!({"type": "auth", "ticket": world.ticket(&session)}));
    eleventh.expect_error_close("rate_limited", 4429).await;

    // Closing one frees its slot.
    let mut gone = open.pop().unwrap();
    gone.hang_up();
    gone.task.await.unwrap();
    let _again = world.connect(&session).await;
}

#[tokio::test]
async fn fourteen_a_socket_that_fails_its_session_check_releases_its_slot() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let revoked = world.another_session(&session);
    for _ in 0..12 {
        let ticket = world.ticket(&revoked);
        world.sessions.revoke(revoked.session_id);
        let mut client = world.open();
        client.send_json(json!({"type": "auth", "ticket": ticket}));
        client.expect_error_close("unauthenticated", 4401).await;
        world.sessions.add(&revoked);
    }
    let mut open = Vec::new();
    for _ in 0..10 {
        open.push(world.connect(&session).await);
    }
}

#[tokio::test]
async fn fifteen_presence_counts_only_after_ready() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let mut waiting = world.open();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        world.gateway.presence_of(session.user_id),
        PresenceStatus::Offline
    );
    waiting.send_json(json!({"type": "auth", "ticket": world.ticket(&session)}));
    assert_eq!(waiting.frame().await["type"], "ready");
    assert_eq!(
        world.gateway.presence_of(session.user_id),
        PresenceStatus::Online
    );
}

#[tokio::test]
async fn eighteen_bad_frames_after_ready_are_4400() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    for bad in [
        Inbound::Binary,
        Inbound::Text("{not json".to_owned()),
        Inbound::Text(json!({"type": "nope"}).to_string()),
        Inbound::Text(json!({"type": "ping", "extra": 1}).to_string()),
        Inbound::Text(json!({"type": "presence.watch", "userIds": "x"}).to_string()),
        Inbound::Text(json!({"type": "auth", "ticket": "again"}).to_string()),
    ] {
        let mut client = world.connect(&session).await;
        client.send(bad);
        client.expect_error_close("invalid_request", 4400).await;
    }
}

#[tokio::test]
async fn nineteen_a_text_over_16_kib_is_1009_before_and_after_ready() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let big = format!(r#"{{"type":"ping","pad":"{}"}}"#, "x".repeat(16 * 1024));
    let mut waiting = world.open();
    waiting.send(Inbound::Text(big.clone()));
    waiting.expect_error_close("payload_too_large", 1009).await;
    let mut ready = world.connect(&session).await;
    ready.send(Inbound::Text(big));
    ready.expect_error_close("payload_too_large", 1009).await;

    // Exactly 16 KiB is not too large; it is then judged on its meaning.
    let mut exact = world.connect(&session).await;
    let filler = 16 * 1024 - r#"{"type":"nope","p":""}"#.len();
    exact.send(Inbound::Text(format!(
        r#"{{"type":"nope","p":"{}"}}"#,
        "x".repeat(filler)
    )));
    exact.expect_error_close("invalid_request", 4400).await;
}

#[tokio::test]
async fn twenty_the_31st_frame_in_a_window_is_4429_and_pongs_do_not_count() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let mut client = world.connect(&session).await;
    for _ in 0..40 {
        client.send(Inbound::Pong);
    }
    // The auth frame was one; 29 pings make 30.
    for _ in 0..29 {
        client.send_json(json!({"type": "ping"}));
    }
    for _ in 0..29 {
        assert_eq!(client.frame().await, json!({"type": "pong"}));
    }
    client.send(Inbound::Ping);
    client.expect_error_close("rate_limited", 4429).await;
}

#[tokio::test]
async fn twenty_websocket_pings_before_auth_count_too() {
    let world = World::new(fast());
    let mut client = world.open();
    for _ in 0..31 {
        client.send(Inbound::Ping);
    }
    client.expect_error_close("rate_limited", 4429).await;
}

#[tokio::test]
async fn twenty_one_ping_pong_server_pings_and_the_idle_timeout() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let mut client = world.connect(&session).await;
    client.stop_answering_pings();
    client.send_json(json!({"type": "ping"}));
    assert_eq!(client.frame().await, json!({"type": "pong"}));
    // Silence: pings arrive every 100 ms, then the 600 ms idle timeout closes the socket.
    let (frames, end) = client.end().await;
    assert!(client.pings >= 3, "saw {} pings", client.pings);
    assert_eq!(end, End::Closed(4408));
    assert_eq!(frames.last().unwrap()["error"]["code"], "timeout");
}

#[tokio::test]
async fn twenty_one_any_inbound_frame_keeps_the_socket_alive() {
    let world = World::new(fast());
    let session = world.user(org(), OrgRole::Member);
    let mut client = world.connect(&session).await;
    client.stop_answering_pings();
    for _ in 0..8 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        client.send(Inbound::Pong);
    }
    client.send_json(json!({"type": "ping"}));
    assert_eq!(client.frame().await, json!({"type": "pong"}));
}
