#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Regression tests for review findings: a hung dependency must not stall the socket's timers
//! (behaviours 21, 27), an aborted socket task must not leave its user online (behaviour 26), and
//! the ready loop's ping, inbound, idle and queue branches must not starve one another
//! (behaviour 21). Written by the lead.

mod support;

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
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
use tokio::task::JoinHandle;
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

/// A transport whose writes take a set time: `text_ms` for text frames (changeable while the
/// socket runs) and `ping_ms` for pings.
struct SlowChan {
    rx: mpsc::UnboundedReceiver<Inbound>,
    tx: mpsc::UnboundedSender<Outbound>,
    text_ms: Arc<AtomicU64>,
    ping_ms: u64,
}

impl Transport for SlowChan {
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
        Box::pin(async move { self.rx.recv().await })
    }
    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            let ms = match frame {
                Outbound::Text(_) => self.text_ms.load(Ordering::SeqCst),
                Outbound::Ping => self.ping_ms,
                Outbound::Close { .. } => 0,
            };
            if ms > 0 {
                tokio::time::sleep(Duration::from_millis(ms)).await;
            }
            self.tx.send(frame).map_err(|_| TransportClosed)
        })
    }
}

struct Slow {
    me: SessionContext,
    input: mpsc::UnboundedSender<Inbound>,
    output: mpsc::UnboundedReceiver<Outbound>,
    task: JoinHandle<()>,
}

/// Starts an authenticated socket for a new member of `org` over a `SlowChan` and sends the
/// auth frame.
fn start_slow(world: &World, org: Uuid, text_ms: Arc<AtomicU64>, ping_ms: u64) -> Slow {
    let me = world.user(org, OrgRole::Member);
    let ticket = world.ticket(&me);
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let admission = world.gateway.admit(ip).unwrap();
    let (input, in_rx) = mpsc::unbounded_channel();
    let (out_tx, output) = mpsc::unbounded_channel();
    let task = tokio::spawn(world.gateway.clone().run(
        admission,
        SlowChan {
            rx: in_rx,
            tx: out_tx,
            text_ms,
            ping_ms,
        },
        SocketContext {
            ip,
            origin: support::WEB.to_owned(),
            request_id: "req-test".to_owned(),
        },
    ));
    input
        .send(Inbound::Text(
            json!({"type": "auth", "ticket": ticket}).to_string(),
        ))
        .unwrap();
    Slow {
        me,
        input,
        output,
        task,
    }
}

fn event(org: Uuid, n: u64) -> Event {
    Event {
        id: Uuid::now_v7(),
        event_type: "message.created".to_owned(),
        occurred_at: SystemTime::now(),
        tenant_id: org,
        data: json!({"n": n}),
    }
}

/// Reads frames until a close or `within`, returning the texts, the ping count and the close code.
async fn drain(
    output: &mut mpsc::UnboundedReceiver<Outbound>,
    within: Duration,
) -> (Vec<String>, usize, Option<u16>) {
    let deadline = tokio::time::Instant::now() + within;
    let mut texts = Vec::new();
    let mut pings = 0usize;
    loop {
        match tokio::time::timeout_at(deadline, output.recv()).await {
            Err(_) | Ok(None) => return (texts, pings, None),
            Ok(Some(Outbound::Text(text))) => texts.push(text),
            Ok(Some(Outbound::Ping)) => pings += 1,
            Ok(Some(Outbound::Close { code, .. })) => return (texts, pings, Some(code)),
        }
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
    let mut slow = start_slow(&world, org, Arc::new(AtomicU64::new(2)), 2);

    let gateway = world.gateway.clone();
    let user_id = slow.me.user_id;
    let publisher = tokio::spawn(async move {
        for n in 0u64.. {
            gateway.publish_to_user(org, user_id, event(org, n));
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    });

    // The peer never answers, so the idle close is due at 120 ms; allow generous slack.
    let (texts, pings, close) = drain(&mut slow.output, Duration::from_secs(1)).await;
    publisher.abort();
    let streamed = texts
        .iter()
        .filter(|t| t.contains(r#""type":"event""#) || t.contains(r#""type":"resync""#))
        .count();
    assert!(streamed >= 1, "no event reached the socket; {texts:?}");
    assert!(pings >= 1, "no ping was sent; {} texts", texts.len());
    assert_eq!(close, Some(4408), "{pings} pings, {} texts", texts.len());
    assert!(
        texts.last().unwrap().contains(r#""code":"timeout""#),
        "{:?}",
        texts.last()
    );
    slow.task.await.unwrap();
}

#[tokio::test]
async fn a_frame_that_arrives_during_a_slow_write_counts_before_the_idle_deadline() {
    let world = World::new(GatewaySettings {
        ping_interval: Duration::from_secs(10),
        revalidate_interval: Duration::from_secs(10),
        idle_timeout: Duration::from_millis(150),
        ..fast()
    });
    let org = Uuid::now_v7();
    let text_ms = Arc::new(AtomicU64::new(0));
    let mut slow = start_slow(&world, org, text_ms.clone(), 0);
    match tokio::time::timeout(support::WAIT, slow.output.recv()).await {
        Ok(Some(Outbound::Text(text))) => assert!(text.contains(r#""type":"ready""#), "{text}"),
        other => panic!("expected ready, got {other:?}"),
    }

    // The next write takes 250 ms, past the idle deadline 150 ms after the auth frame. The
    // peer's ping arrives 50 ms into that write, so the socket is not idle.
    text_ms.store(250, Ordering::SeqCst);
    world
        .gateway
        .publish_to_user(org, slow.me.user_id, event(org, 0));
    tokio::time::sleep(Duration::from_millis(50)).await;
    slow.input
        .send(Inbound::Text(json!({"type": "ping"}).to_string()))
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    text_ms.store(0, Ordering::SeqCst);

    let (texts, _, _) = drain(&mut slow.output, Duration::from_millis(400)).await;
    assert!(texts.len() >= 2, "{texts:?}");
    assert!(texts[0].contains(r#""type":"event""#), "{texts:?}");
    assert!(
        texts[1].contains(r#""type":"pong""#),
        "the buffered ping must be read before the idle close; {texts:?}"
    );
    drop(slow.input);
    slow.task.await.unwrap();
}

#[tokio::test]
async fn a_ping_write_slower_than_the_ping_interval_does_not_starve_the_idle_close() {
    let world = World::new(GatewaySettings {
        ping_interval: Duration::from_millis(40),
        idle_timeout: Duration::from_millis(300),
        ..fast()
    });
    let org = Uuid::now_v7();
    // Every ping write takes 60 ms, longer than the 40 ms ping interval.
    let mut slow = start_slow(&world, org, Arc::new(AtomicU64::new(0)), 60);

    let (texts, pings, close) = drain(&mut slow.output, Duration::from_secs(1)).await;
    assert_eq!(close, Some(4408), "{pings} pings, {texts:?}");
    assert!(
        texts.last().unwrap().contains(r#""code":"timeout""#),
        "{texts:?}"
    );
    slow.task.await.unwrap();
}
