#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Regression tests for review findings: a hung dependency must not stall the socket's timers
//! (behaviours 21, 27), an aborted socket task must not leave its user online (behaviour 26), and
//! a busy queue, a slow ping write or a slow revalidation must not starve the ping and idle
//! timers, and a frame buffered during a slow write must count before the idle close
//! (behaviour 21). Written by the lead.

mod support;

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, SocketContext,
    VisibilityError,
};
use achilles_realtime::protocol::{Event, PresenceStatus};
use achilles_realtime::socket::{Inbound, Outbound, Transport, TransportClosed};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use serde_json::json;
use support::{FakeSessions, World, fast};
use tokio::sync::{Notify, mpsc, watch};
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

/// Holds text writes while set: a held write signals `entered`, then waits until it is cleared.
#[derive(Clone)]
struct Gate {
    held: watch::Receiver<bool>,
    entered: Arc<Notify>,
}

/// A transport whose writes take a set time (`text_ms` for text frames, `ping_ms` for pings) and
/// whose text writes can also be held by a `Gate`.
struct SlowChan {
    rx: mpsc::UnboundedReceiver<Inbound>,
    tx: mpsc::UnboundedSender<Outbound>,
    text_ms: u64,
    ping_ms: u64,
    gate: Option<Gate>,
}

impl Transport for SlowChan {
    fn recv(&mut self) -> BoxFuture<'_, Option<Inbound>> {
        Box::pin(async move { self.rx.recv().await })
    }
    fn send(&mut self, frame: Outbound) -> BoxFuture<'_, Result<(), TransportClosed>> {
        Box::pin(async move {
            let ms = match frame {
                Outbound::Text(_) => {
                    if let Some(gate) = &self.gate
                        && *gate.held.borrow()
                    {
                        gate.entered.notify_one();
                        let mut held = gate.held.clone();
                        let _ = held.wait_for(|held| !held).await;
                    }
                    self.text_ms
                }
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
    input: mpsc::UnboundedSender<Inbound>,
    output: mpsc::UnboundedReceiver<Outbound>,
    task: JoinHandle<()>,
}

/// Starts a socket over a `SlowChan` on `gateway` and sends the auth frame with `ticket`.
fn start_slow(
    gateway: &Arc<Gateway>,
    ticket: &str,
    text_ms: u64,
    ping_ms: u64,
    gate: Option<Gate>,
) -> Slow {
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let admission = gateway.admit(ip).unwrap();
    let (input, in_rx) = mpsc::unbounded_channel();
    let (out_tx, output) = mpsc::unbounded_channel();
    let task = tokio::spawn(gateway.clone().run(
        admission,
        SlowChan {
            rx: in_rx,
            tx: out_tx,
            text_ms,
            ping_ms,
            gate,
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

async fn expect_ready(output: &mut mpsc::UnboundedReceiver<Outbound>) {
    match tokio::time::timeout(support::WAIT, output.recv()).await {
        Ok(Some(Outbound::Text(text))) => assert!(text.contains(r#""type":"ready""#), "{text}"),
        other => panic!("expected ready, got {other:?}"),
    }
}

fn assert_idle_close(texts: &[String], pings: usize, close: Option<u16>) {
    assert_eq!(close, Some(4408), "{pings} pings, {} texts", texts.len());
    assert!(
        texts.last().unwrap().contains(r#""code":"timeout""#),
        "{:?}",
        texts.last()
    );
}

#[tokio::test]
async fn a_silent_peer_under_a_steady_event_stream_still_gets_pings_and_the_idle_close() {
    let world = World::new(GatewaySettings {
        ping_interval: Duration::from_millis(40),
        idle_timeout: Duration::from_millis(300),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let mut slow = start_slow(&world.gateway, &world.ticket(&me), 2, 2, None);

    let gateway = world.gateway.clone();
    let publisher = tokio::spawn(async move {
        for n in 0u64.. {
            gateway.publish_to_user(org, me.user_id, event(org, n));
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    });

    // The peer never answers, so the idle close is due at 300 ms; allow generous slack.
    let (texts, pings, close) = drain(&mut slow.output, Duration::from_secs(2)).await;
    publisher.abort();
    let streamed = texts
        .iter()
        .filter(|t| t.contains(r#""type":"event""#) || t.contains(r#""type":"resync""#))
        .count();
    assert!(streamed >= 1, "no event reached the socket; {texts:?}");
    assert!(pings >= 1, "no ping was sent; {} texts", texts.len());
    assert_idle_close(&texts, pings, close);
    slow.task.await.unwrap();
}

#[tokio::test]
async fn a_frame_that_arrives_during_a_slow_write_counts_before_the_idle_deadline() {
    let idle = Duration::from_millis(500);
    let world = World::new(GatewaySettings {
        ping_interval: Duration::from_secs(10),
        revalidate_interval: Duration::from_secs(10),
        idle_timeout: idle,
        write_timeout: Duration::from_secs(5),
        ..fast()
    });
    let org = Uuid::now_v7();
    let me = world.user(org, OrgRole::Member);
    let (hold, held) = watch::channel(false);
    let entered = Arc::new(Notify::new());
    let gate = Gate {
        held,
        entered: entered.clone(),
    };
    let mut slow = start_slow(&world.gateway, &world.ticket(&me), 0, 0, Some(gate));
    expect_ready(&mut slow.output).await;
    // The idle deadline is at most `idle` after this point: the auth frame arrived before `ready`.
    let ready_seen = tokio::time::Instant::now();

    // Hold the event's write, send a ping while it is held, and release it only after the idle
    // deadline has passed. The ping is then buffered, and it must count before the idle close.
    hold.send(true).unwrap();
    world
        .gateway
        .publish_to_user(org, me.user_id, event(org, 0));
    tokio::time::timeout(support::WAIT, entered.notified())
        .await
        .expect("the event write never started");
    slow.input
        .send(Inbound::Text(json!({"type": "ping"}).to_string()))
        .unwrap();
    tokio::time::sleep_until(ready_seen + idle + Duration::from_millis(100)).await;
    hold.send(false).unwrap();

    let (texts, _, _) = drain(&mut slow.output, Duration::from_millis(300)).await;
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
    let me = world.user(Uuid::now_v7(), OrgRole::Member);
    // Every ping write takes 60 ms, longer than the 40 ms ping interval.
    let mut slow = start_slow(&world.gateway, &world.ticket(&me), 0, 60, None);

    let (texts, pings, close) = drain(&mut slow.output, Duration::from_secs(2)).await;
    assert!(pings >= 1, "no ping was sent; {texts:?}");
    assert_idle_close(&texts, pings, close);
    slow.task.await.unwrap();
}

/// A session check that answers from `FakeSessions` until `stalled` is set, then waits forever.
struct Stalling {
    sessions: FakeSessions,
    stalled: AtomicBool,
}

impl SessionCheck for Stalling {
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        if self.stalled.load(Ordering::SeqCst) {
            return Box::pin(std::future::pending());
        }
        self.sessions.session_by_id(session_id)
    }
}

#[tokio::test]
async fn a_revalidation_slower_than_its_interval_does_not_starve_the_idle_close() {
    let me = SessionContext {
        session_id: Uuid::now_v7(),
        user_id: Uuid::now_v7(),
        org_id: Uuid::now_v7(),
        org_role: OrgRole::Member,
    };
    let sessions = Arc::new(Stalling {
        sessions: FakeSessions::default(),
        stalled: AtomicBool::new(false),
    });
    sessions.sessions.add(&me);
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings {
            ttl: Duration::from_secs(30),
            per_session: 8,
            capacity: 100,
        },
    ));
    // Each revalidation waits out the 80 ms dependency timeout, longer than its 40 ms interval.
    let gateway = Gateway::new(
        GatewaySettings {
            ping_interval: Duration::from_secs(10),
            revalidate_interval: Duration::from_millis(40),
            dependency_timeout: Duration::from_millis(80),
            idle_timeout: Duration::from_millis(300),
            ..fast()
        },
        tickets.clone(),
        sessions.clone(),
        Arc::new(support::FakeVisibility::default()),
        Arc::new(BroadcastBus::new(64)),
    );
    let ticket = achilles_auth::new_token();
    tickets.issue(&ticket, me.clone(), support::WEB).unwrap();
    let mut slow = start_slow(&gateway, &ticket, 0, 0, None);
    expect_ready(&mut slow.output).await;
    sessions.stalled.store(true, Ordering::SeqCst);

    let (texts, pings, close) = drain(&mut slow.output, Duration::from_secs(2)).await;
    assert_idle_close(&texts, pings, close);
    slow.task.await.unwrap();
}
