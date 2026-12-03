#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Regression tests for review findings: a hung dependency must not stall the socket's timers
//! (behaviours 21, 27), an aborted socket task must not leave its user online (behaviour 26), and
//! a steady outbound stream must not starve the ping and idle timers (behaviour 21). Written by
//! the lead.

mod support;

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SocketContext, VisibilityError,
};
use achilles_realtime::protocol::{Event, PresenceStatus};
use achilles_realtime::socket::{Inbound, Outbound, Transport, TransportClosed};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use serde_json::json;
use support::{FakeSessions, World, fast};
use tokio::sync::mpsc;
use uuid::Uuid;

/// A visibility query that never answers.
struct Hung;

impl PresenceVisibility for Hung {
    fn visible<'a>(
        &'a self,
        _viewer: &'a SessionContext,
        _targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(std::future::pending())
    }
}

struct Chan {
    rx: mpsc::UnboundedReceiver<Inbound>,
    tx: mpsc::UnboundedSender<Outbound>,
}

impl Transport for Chan {
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
        Box::pin(async move { self.rx.recv().await })
    }
    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move { self.tx.send(frame).map_err(|_| TransportClosed) })
    }
}

#[tokio::test]
async fn a_hung_visibility_query_ends_as_unavailable_within_the_dependency_timeout() {
    let session = SessionContext {
        session_id: Uuid::now_v7(),
        user_id: Uuid::now_v7(),
        org_id: Uuid::now_v7(),
        org_role: OrgRole::Member,
    };
    let sessions = Arc::new(FakeSessions::default());
    sessions.add(&session);
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings {
            ttl: Duration::from_secs(30),
            per_session: 8,
            capacity: 100,
        },
    ));
    let gateway = Gateway::new(
        GatewaySettings {
            dependency_timeout: Duration::from_millis(200),
            ..fast()
        },
        tickets.clone(),
        sessions,
        Arc::new(Hung),
        Arc::new(BroadcastBus::new(64)),
    );
    let ticket = achilles_auth::new_token();
    tickets
        .issue(&ticket, session.clone(), support::WEB)
        .unwrap();
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let admission = gateway.admit(ip).unwrap();
    let (in_tx, in_rx) = mpsc::unbounded_channel();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let task = tokio::spawn(gateway.clone().run(
        admission,
        Chan {
            rx: in_rx,
            tx: out_tx,
        },
        SocketContext {
            ip,
            origin: support::WEB.to_owned(),
            request_id: "req-test".to_owned(),
        },
    ));
    in_tx
        .send(Inbound::Text(
            json!({"type": "auth", "ticket": ticket}).to_string(),
        ))
        .unwrap();
    in_tx
        .send(Inbound::Text(
            json!({"type": "presence.watch", "userIds": [session.user_id.to_string()]}).to_string(),
        ))
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    let mut texts = Vec::new();
    let close = loop {
        match tokio::time::timeout_at(deadline, out_rx.recv()).await {
            Err(_) => panic!("the socket is still waiting on the hung query; frames {texts:?}"),
            Ok(None) => panic!("dropped without a close; frames {texts:?}"),
            Ok(Some(Outbound::Text(text))) => texts.push(text),
            Ok(Some(Outbound::Ping)) => {}
            Ok(Some(Outbound::Close { code, .. })) => break code,
        }
    };
    assert_eq!(close, 1013, "{texts:?}");
    assert!(
        texts.last().unwrap().contains(r#""code":"unavailable""#),
        "{texts:?}"
    );
    task.await.unwrap();
}

#[tokio::test]
async fn an_aborted_socket_task_still_counts_its_user_out_of_presence() {
    let world = World::new(fast());
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    let client = world.connect(&me).await;
    assert_eq!(
        world.gateway.presence_of(me.user_id),
        PresenceStatus::Online
    );
    client.task.abort();
    let _ = client.task.await;
    // The 300 ms offline grace, plus slack.
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        world.gateway.presence_of(me.user_id),
        PresenceStatus::Offline
    );
}

/// A transport whose every write takes 2 ms, so a busy publisher keeps the outbound queue non-empty.
struct SlowChan {
    rx: mpsc::UnboundedReceiver<Inbound>,
    tx: mpsc::UnboundedSender<Outbound>,
}

impl Transport for SlowChan {
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
        Box::pin(async move { self.rx.recv().await })
    }
    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            tokio::time::sleep(Duration::from_millis(2)).await;
            self.tx.send(frame).map_err(|_| TransportClosed)
        })
    }
}

#[tokio::test]
async fn a_silent_peer_under_a_steady_event_stream_still_gets_pings_and_the_idle_close() {
    let world = World::new(GatewaySettings {
        ping_interval: Duration::from_millis(40),
        idle_timeout: Duration::from_millis(120),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let ticket = world.ticket(&me);
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let admission = world.gateway.admit(ip).unwrap();
    let (in_tx, in_rx) = mpsc::unbounded_channel();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel();
    let task = tokio::spawn(world.gateway.clone().run(
        admission,
        SlowChan {
            rx: in_rx,
            tx: out_tx,
        },
        SocketContext {
            ip,
            origin: support::WEB.to_owned(),
            request_id: "req-test".to_owned(),
        },
    ));
    in_tx
        .send(Inbound::Text(
            json!({"type": "auth", "ticket": ticket}).to_string(),
        ))
        .unwrap();

    let gateway = world.gateway.clone();
    let user_id = me.user_id;
    let publisher = tokio::spawn(async move {
        for n in 0u64.. {
            gateway.publish_to_user(
                org,
                user_id,
                Event {
                    id: Uuid::now_v7(),
                    event_type: "message.created".to_owned(),
                    occurred_at: SystemTime::now(),
                    tenant_id: org,
                    data: json!({"n": n}),
                },
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    });

    // The peer never answers, so the idle close is due at 120 ms; allow generous slack.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(1);
    let mut pings = 0usize;
    let mut texts = 0usize;
    let mut last_text = String::new();
    let close = loop {
        match tokio::time::timeout_at(deadline, out_rx.recv()).await {
            Err(_) => panic!("no idle close within 1 s; {pings} pings, {texts} texts"),
            Ok(None) => panic!("dropped without a close; {pings} pings, {texts} texts"),
            Ok(Some(Outbound::Text(text))) => {
                texts += 1;
                last_text = text;
            }
            Ok(Some(Outbound::Ping)) => pings += 1,
            Ok(Some(Outbound::Close { code, .. })) => break code,
        }
    };
    publisher.abort();
    assert!(pings >= 1, "no ping was sent; {texts} texts");
    assert_eq!(close, 4408, "{last_text}");
    assert!(last_text.contains(r#""code":"timeout""#), "{last_text}");
    task.await.unwrap();
}
