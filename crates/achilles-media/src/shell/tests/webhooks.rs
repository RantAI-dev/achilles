//! Webhooks over real sockets: a running engine on one side, an API server that takes, refuses
//! or ignores them on the other.
//!
//! Pauses, limits and what is dropped are tested next to the code, with a clock that jumps.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use achilles_media_token::Keys;
use achilles_meetings::livekit::{WebhookAuthError, WebhookVerifier};
use axum::Router;
use axum::body::Bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
use axum::response::IntoResponse;
use crabkit_proto as pb;
use pb::participant_info::State;
use serde_json::Value;
use tokio::net::TcpListener;

use super::product::keys;
use super::{Server, key};
use crate::shell::reports::Reports;
use crate::shell::webhook::{WebhookConfig, WebhookLimits};
use crate::tests::client::{Client as Caller, Wire};
use crate::tests::{ROOM, ended, listening_config, quiet_config, started};
use crate::{EngineHandle, EventReceiver, HostEvent, Started, budget};

const PATH: &str = "/internal/webhooks/livekit";

/// What the API server does with a request.
#[derive(Clone, Copy)]
pub(super) enum Reply {
    Status(u16),
    After(Duration, u16),
    Redirect,
    Never,
}

pub(super) const TAKEN: Reply = Reply::Status(204);

#[derive(Clone)]
pub(super) struct Got {
    method: Method,
    path: String,
    headers: HeaderMap,
    body: Bytes,
}

impl Got {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }

    fn event(&self) -> String {
        self.json()["event"].as_str().unwrap().to_owned()
    }

    fn room(&self) -> String {
        self.json()["room"]["name"].as_str().unwrap().to_owned()
    }

    /// Checks the request as the endpoint of our API server does, and with its own code.
    #[track_caller]
    fn is_signed(&self, now: i64) {
        assert_eq!(self.method, Method::POST);
        assert_eq!(self.path, PATH);
        let headers = &self.headers;
        assert_eq!(headers[header::CONTENT_TYPE], "application/webhook+json");
        let token = headers[header::AUTHORIZATION].to_str().unwrap();
        let verified = Keys::from(key()).verify(token, now).unwrap();
        assert!(verified.grants.video.is_none(), "it opens nothing");
        assert!(verified.validity.expires_at - verified.validity.not_before <= 300);
        let endpoint = WebhookVerifier::new(keys());
        assert_eq!(endpoint.verify(token, &self.body, now), Ok(()));
        let other = [&self.body[..], b" "].concat();
        let refused = Err(WebhookAuthError::BodyHashMismatch);
        assert_eq!(endpoint.verify(token, &other, now), refused);
    }
}

/// The API server.
pub(super) struct Product {
    url: String,
    got: Arc<Mutex<Vec<Got>>>,
}

impl Product {
    /// `reply` gets the request and how many came before it.
    pub(super) async fn start(
        reply: impl Fn(&Got, usize) -> Reply + Clone + Send + Sync + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}{PATH}", listener.local_addr().unwrap());
        let got: Arc<Mutex<Vec<Got>>> = Arc::default();
        let seen = got.clone();
        let take = move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
            let new = Got {
                method,
                path: uri.path().to_owned(),
                headers,
                body,
            };
            let reply = {
                let mut seen = seen.lock().unwrap();
                let reply = reply(&new, seen.len());
                seen.push(new);
                reply
            };
            async move {
                match reply {
                    Reply::Status(status) => StatusCode::from_u16(status).unwrap().into_response(),
                    Reply::After(time, status) => {
                        tokio::time::sleep(time).await;
                        StatusCode::from_u16(status).unwrap().into_response()
                    }
                    Reply::Redirect => {
                        let elsewhere = [(header::LOCATION, "/elsewhere")];
                        (StatusCode::TEMPORARY_REDIRECT, elsewhere).into_response()
                    }
                    Reply::Never => std::future::pending().await,
                }
            }
        };
        let app = Router::new().fallback(take);
        tokio::spawn(async move { axum::serve(listener, app).await });
        Self { url, got }
    }

    /// The settings of a media server that tells this API server.
    pub(super) fn hooks(&self, change: impl FnOnce(&mut WebhookLimits)) -> Option<WebhookConfig> {
        hooks(&self.url, change)
    }

    fn got(&self) -> Vec<Got> {
        self.got.lock().unwrap().clone()
    }

    /// The events so far without those about tracks, in the order they came.
    pub(super) fn events(&self) -> Vec<String> {
        let events = self.got().into_iter().map(|got| got.event());
        events.filter(|event| !event.starts_with("track")).collect()
    }

    async fn until(&self, what: &str, done: impl Fn(&[Got]) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !done(&self.got()) {
            let events = self.events();
            assert!(Instant::now() < deadline, "timed out: {what}: {events:?}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

fn hooks(url: &str, change: impl FnOnce(&mut WebhookLimits)) -> Option<WebhookConfig> {
    let mut hooks = WebhookConfig::new(url, key()).unwrap();
    change(&mut hooks.limits);
    Some(hooks)
}

async fn open_room(engine: &EngineHandle, name: &str) {
    let request = pb::CreateRoomRequest {
        name: name.into(),
        ..Default::default()
    };
    engine.create_room(request).await.unwrap();
}

/// Somebody in [`ROOM`] with a connection that is up.
async fn somebody(engine: &EngineHandle, identity: &str) -> Caller {
    let mut caller = Caller::join(engine, identity, Wire::Udp).await;
    caller.publish().await;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        caller.step().await;
        let people = engine.list_participants(ROOM.into()).await.unwrap();
        let active = State::Active as i32;
        if people
            .iter()
            .any(|p| p.identity == identity && p.state == active)
        {
            return caller;
        }
        assert!(Instant::now() < deadline, "never connected");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn the_api_server_hears_who_comes_and_goes_and_when_a_room_ends() {
    let product = Product::start(|_, _| TAKEN).await;
    let hooks = product.hooks(|_| {});
    let server = Server::with_engine(listening_config(), |config| config.webhooks = hooks).await;
    let maya = somebody(&server.engine, "maya").await;
    let removed = server.engine.remove_participant(ROOM.into(), "maya".into());
    removed.await.unwrap();
    server.engine.delete_room(ROOM.into()).await.unwrap();
    let last = |got: &[Got]| got.last().is_some_and(|got| got.event() == "room_finished");
    product.until("the end of the room", last).await;

    let all = [
        "room_started",
        "participant_joined",
        "participant_left",
        "room_finished",
    ];
    assert_eq!(product.events(), all);
    let mut ids = Vec::new();
    for got in product.got() {
        got.is_signed(server.now());
        let body = got.json();
        assert_eq!(body["room"]["name"], ROOM);
        assert!(body["room"]["sid"].as_str().unwrap().starts_with("RM_"));
        if got.event().starts_with("participant") {
            assert_eq!(body["participant"]["identity"], "maya");
            assert_eq!(body["participant"]["sid"], maya.session.participant_sid);
        }
        let created: i64 = body["createdAt"].as_str().unwrap().parse().unwrap();
        assert!((server.now() - created).abs() < 60);
        ids.push(body["id"].as_str().unwrap().to_owned());
    }
    let count = ids.len();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), count, "each event has an id of its own");
    assert_eq!(server.serving.stats().events_lost, 0);
    server.finish().await;
}

#[tokio::test]
async fn an_event_keeps_its_id_over_all_tries_and_each_try_is_signed_anew() {
    let refused_twice = |_: &Got, before: usize| {
        if before < 2 {
            Reply::Status(503)
        } else {
            TAKEN
        }
    };
    let product = Product::start(refused_twice).await;
    let hooks = product.hooks(|limits| limits.first_pause = Duration::from_millis(20));
    let server = Server::start(|config| {
        config.webhooks = hooks;
        // A second passes each time somebody looks at the clock.
        let (real, looks) = (config.clock.clone(), std::sync::atomic::AtomicI64::new(0));
        config.clock =
            Arc::new(move || real() + looks.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    })
    .await;
    open_room(&server.engine, "standup").await;
    product.until("the third try", |got| got.len() == 3).await;
    server
        .stats_until("it is taken", |stats| stats.events_waiting == 0)
        .await;
    let got = product.got();
    assert_eq!(got.len(), 3);
    let mut signatures: Vec<_> = got
        .iter()
        .map(|got| &got.headers["authorization"])
        .collect();
    signatures.dedup();
    assert_eq!(signatures.len(), 3);
    for got in &got {
        got.is_signed(server.now());
        assert_eq!(got.body, product.got()[0].body);
    }
    server.finish().await;
}

#[tokio::test]
async fn a_redirect_is_not_followed_and_the_next_event_still_comes() {
    let product = Product::start(|got, _| match got.event().as_str() {
        "room_started" => Reply::Redirect,
        _ => TAKEN,
    })
    .await;
    let hooks = product.hooks(|_| {});
    let server = Server::start(|config| config.webhooks = hooks).await;
    open_room(&server.engine, "standup").await;
    server.engine.delete_room("standup".into()).await.unwrap();
    product.until("both events", |got| got.len() == 2).await;
    server
        .stats_until("nothing waits", |stats| stats.events_waiting == 0)
        .await;
    assert_eq!(product.events(), ["room_started", "room_finished"]);
    for got in product.got() {
        got.is_signed(server.now());
    }
    assert_eq!(server.serving.stats().events_lost, 1);
    server.finish().await;
}

/// One room gets no answer, one gets a refusal, and one gets through meanwhile.
#[tokio::test]
async fn a_room_that_does_not_get_through_holds_up_no_other_one() {
    let product = Product::start(|got, _| match got.room().as_str() {
        "standup" => Reply::Never,
        "planning" => Reply::Status(503),
        _ => TAKEN,
    })
    .await;
    let hooks = product.hooks(|limits| {
        limits.try_time = Duration::from_millis(200);
        limits.first_pause = Duration::from_millis(50);
        limits.shutdown = Duration::from_millis(100);
    });
    let server = Server::start(|config| config.webhooks = hooks).await;
    for name in ["standup", "planning", "retro"] {
        open_room(&server.engine, name).await;
        server.engine.delete_room(name.into()).await.unwrap();
    }
    let of = |got: &[Got], room: &str| -> Vec<String> {
        let of_room = got.iter().filter(|got| got.room() == room);
        of_room.map(Got::event).collect()
    };
    product
        .until("the others are tried again", |got| {
            of(got, "standup").len() >= 3 && of(got, "planning").len() >= 3
        })
        .await;
    let got = product.got();
    assert_eq!(of(&got, "retro"), ["room_started", "room_finished"]);
    for stuck in ["standup", "planning"] {
        let events = of(&got, stuck);
        assert!(events.iter().all(|event| event == "room_started"));
    }
    server
        .stats_until("two rooms wait", |stats| stats.events_waiting == 4)
        .await;
    server.finish().await;
}

/// The channel out of the engine holds eight events here, and the engine pauses its commands
/// when four wait. Nobody listens at the address, and still every call is done.
#[tokio::test]
async fn the_engine_goes_on_while_the_api_server_is_away() {
    let nobody = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}{PATH}", nobody.local_addr().unwrap());
    drop(nobody);
    let mut engine = quiet_config();
    engine.limits.events = 8;
    let hooks = hooks(&url, |limits| limits.shutdown = Duration::from_millis(300));
    let server = Server::with_engine(engine, |config| config.webhooks = hooks).await;
    for number in 0..100 {
        let name = format!("room-{number}");
        open_room(&server.engine, &name).await;
        server.engine.delete_room(name).await.unwrap();
    }
    server
        .stats_until("all of them wait", |stats| stats.events_waiting == 200)
        .await;
    assert_eq!(server.serving.stats().events_lost, 0);
    assert_eq!(server.engine.stats().await.unwrap().events_lost, 0);
    // And it does not keep the process from ending.
    let start = Instant::now();
    server.finish().await;
    assert!(start.elapsed() < Duration::from_secs(5));
}

/// The API server is slow, so most of this is delivered after the engine has ended.
#[tokio::test]
async fn at_shutdown_the_last_who_left_and_the_ends_of_the_rooms_still_go_out() {
    let slow = Reply::After(Duration::from_millis(100), 204);
    let product = Product::start(move |_, _| slow).await;
    let hooks = product.hooks(|_| {});
    let server = Server::with_engine(listening_config(), |config| config.webhooks = hooks).await;
    let _maya = somebody(&server.engine, "maya").await;
    open_room(&server.engine, "retro").await;
    server.finish().await;
    let mut events = Vec::new();
    for got in product.got() {
        if got.room() == ROOM && !got.event().starts_with("track") {
            events.push(got.event());
        }
    }
    let all = [
        "room_started",
        "participant_joined",
        "participant_left",
        "room_finished",
    ];
    assert_eq!(events, all);
    let got = product.got();
    let retro = got.iter().filter(|got| got.room() == "retro");
    assert_eq!(retro.last().unwrap().event(), "room_finished");
}

#[tokio::test]
async fn a_shutdown_waits_only_so_long_for_an_api_server_that_does_not_answer() {
    let product = Product::start(|_, _| Reply::Never).await;
    let hooks = product.hooks(|limits| limits.shutdown = Duration::from_millis(500));
    let server = Server::start(|config| config.webhooks = hooks).await;
    open_room(&server.engine, "standup").await;
    product.until("the first try", |got| got.len() == 1).await;
    let start = Instant::now();
    server.finish().await;
    let took = start.elapsed();
    let limits = Duration::from_millis(500)..Duration::from_secs(5);
    assert!(limits.contains(&took), "{took:?}");
}

/// The engine says that events are missing. It knows a room and somebody in it that nobody told
/// of, and does not know the room the API server was told of.
#[tokio::test]
async fn what_got_lost_on_the_way_out_of_the_engine_is_made_good() {
    let Started {
        handle,
        events,
        thread,
    } = started(listening_config());
    // Its own reports are not read here, so that none of them helps.
    drop(events);
    let _maya = somebody(&handle, "maya").await;

    let product = Product::start(|_, _| TAKEN).await;
    let (reports, inbox) = budget::channel(8, 1 << 20);
    let clock: crate::shell::Clock = Arc::new(|| 1_766_570_400);
    let webhooks = product.hooks(|_| {}).unwrap().start(clock.clone());
    let follow = Reports {
        changes: Arc::default(),
        engine: handle.clone(),
        webhooks: Some(webhooks.clone()),
        clock,
    };
    let follow = tokio::spawn(follow.follow(EventReceiver::new(inbox)));
    let started = pb::WebhookEvent {
        event: "room_started".into(),
        id: "EV_1".into(),
        room: Some(pb::Room {
            name: "standup".into(),
            sid: "RM_1".into(),
            ..Default::default()
        }),
        ..Default::default()
    };
    reports
        .try_send(1, || HostEvent::Webhook(Box::new(started)))
        .unwrap();
    reports
        .try_send(1, || HostEvent::Lost { count: 3 })
        .unwrap();
    product
        .until("what was missing", |got| got.len() == 3)
        .await;
    let told = |got: &[Got]| -> Vec<(String, String)> {
        let mut told: Vec<_> = got.iter().map(|got| (got.room(), got.event())).collect();
        told.sort();
        told
    };
    let expected = [
        (ROOM, "participant_joined"),
        ("standup", "room_finished"),
        ("standup", "room_started"),
    ]
    .map(|(room, event)| (room.to_owned(), event.to_owned()));
    assert_eq!(told(&product.got()), expected);

    // The engine ends without another word, so the room it had is over.
    drop(reports);
    follow.await.unwrap();
    webhooks.emptied().await;
    let last = product.got().pop().unwrap();
    assert_eq!(
        (last.room(), last.event()),
        (ROOM.into(), "room_finished".into())
    );
    handle.shutdown().await;
    ended(thread);
}
