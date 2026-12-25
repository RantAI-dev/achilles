//! What clients talk to: the signalling WebSocket of LiveKit, its check of a token, and the
//! health routes.
//!
//! - `GET /rtc` and `GET /rtc/v1` check the token, join the engine and only then become a
//!   WebSocket. So a client that cannot join reads an HTTP status, and nothing has to be undone.
//! - `GET /rtc/validate` and `/rtc/v1/validate` run the same checks without joining. A browser
//!   cannot see the status of a refused WebSocket, so the client asks here for the reason.
//! - `POST /twirp/livekit.RoomService/<method>` is LiveKit's server API, for the product and not for
//!   clients (module `api`). A `POST` to any other path is answered there as well.
//! - `GET /healthz` and `/readyz`, also as `/health` and `/ready`.
//!
//! The other way round, it tells the API server what happens in the rooms ([`webhook`]).
//!
//! The routes for clients speak LiveKit's protocol, so their errors are plain text, as LiveKit's are.
//!
//! No log line has a name, a token, a session description, a candidate or an address.

mod api;
mod connection;
mod doors;
mod ending;
mod fresh;
mod health;
mod json;
pub mod limits;
mod message;
mod pace;
mod reports;
mod request;
pub mod settings;
mod talk;
#[cfg(test)]
mod tests;
mod unpack;
pub mod webhook;

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use achilles_core::ip_cidr::IpCidr;
use achilles_media_token::Keys;
use axum::Router;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{Message, WebSocketUpgrade, close_code};
use axum::extract::{ConnectInfo, Request as HttpRequest, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{MethodRouter, any, get};
use crabkit_rtc::JoinParams;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use self::connection::{Door, Peer};
use self::doors::{Doors, Full, Place};
pub use self::ending::{CUT_OFF_EXIT_CODE, Ending, end};
use self::fresh::Changes;
use self::limits::ShellLimits;
use self::message::Unacceptable;
pub use self::reports::Outgoing;
use self::reports::Reports;
use self::request::{Arrival, Refusal, Request, Version};
use self::talk::Talk;
use self::webhook::{Deliverer, WebhookConfig};
use crate::{EngineHandle, EventReceiver, HostError, JoinCheck, JoinError, Session};

/// The clock tokens are checked and signed with, in seconds since 1970.
pub type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// What a WebSocket reads at a time. Most messages have some hundred bytes.
const READ_BUFFER: usize = 8 << 10;

/// Everything the shell needs besides the engine.
#[derive(Clone)]
pub struct ShellConfig {
    /// The keys whose tokens let somebody in.
    pub keys: Keys,
    pub limits: ShellLimits,
    /// Proxies whose `X-Forwarded-For` says who the client is. Empty means that every client
    /// comes directly.
    pub trusted_proxies: Vec<IpCidr>,
    /// How long a fresh token is valid, and how often one is sent.
    pub fresh_lifetime: Duration,
    pub fresh_interval: Duration,
    /// How often the server pings each WebSocket.
    pub ping_interval: Duration,
    /// Where the API server hears what happens in the rooms. `None` tells nobody.
    pub webhooks: Option<WebhookConfig>,
    /// Lets clients ask for the faults that the test suites of the client libraries use. For
    /// tests only: no setting of the server turns it on.
    pub simulate: bool,
    pub clock: Clock,
}

impl ShellConfig {
    pub fn new(keys: Keys) -> Self {
        Self {
            keys,
            limits: ShellLimits::default(),
            trusted_proxies: Vec::new(),
            fresh_lifetime: fresh::LIFETIME,
            fresh_interval: fresh::INTERVAL,
            ping_interval: talk::PING_INTERVAL,
            webhooks: None,
            simulate: false,
            clock: Arc::new(|| {
                let since = SystemTime::now().duration_since(UNIX_EPOCH);
                since.map_or(0, |since| {
                    i64::try_from(since.as_secs()).unwrap_or(i64::MAX)
                })
            }),
        }
    }
}

/// What the request handlers share.
pub(crate) struct Shell {
    pub(crate) config: ShellConfig,
    pub(crate) engine: EngineHandle,
    pub(crate) changes: Arc<Changes>,
    /// `true` once the server is going away.
    pub(crate) stopping: watch::Sender<bool>,
}

/// What the shell holds right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShellStats {
    /// Open TCP connections, those included that are only waiting for the client to read why
    /// they were closed.
    pub connections: usize,
    /// Joined clients.
    pub joined: usize,
    /// Connections ever closed at once because there was no place.
    pub refused: u64,
    /// Events that wait for the API server.
    pub events_waiting: usize,
    /// Events the API server never took: dropped at a limit, refused or given up.
    pub events_lost: u64,
}

/// A running shell. Dropping it leaves it running: [`Serving::stop`] ends it.
pub struct Serving {
    shell: Arc<Shell>,
    doors: Arc<Doors>,
    refused: Arc<AtomicU64>,
    server: JoinHandle<()>,
    reports: JoinHandle<()>,
    webhooks: Option<Arc<Deliverer>>,
}

/// Serves clients on `listener` with the running engine.
pub fn serve(
    listener: TcpListener,
    engine: EngineHandle,
    events: EventReceiver,
    mut config: ShellConfig,
) -> Serving {
    let doors = Doors::new(&config.limits, config.trusted_proxies.clone());
    let door = Door::new(listener, doors.clone(), &config.limits);
    let refused = door.refused();
    let clock = config.clock.clone();
    let webhooks = config.webhooks.take();
    let webhooks = webhooks.map(|webhooks| webhooks.start(clock.clone()));
    let shell = Arc::new(Shell {
        config,
        engine,
        changes: Arc::default(),
        stopping: watch::Sender::new(false),
    });
    let reports = Reports {
        changes: shell.changes.clone(),
        engine: shell.engine.clone(),
        webhooks: webhooks.clone(),
        clock,
    };
    let reports = tokio::spawn(reports.follow(events));
    let app = router(shell.clone()).into_make_service_with_connect_info::<Peer>();
    let server = tokio::spawn(async move {
        // It only ends when it is aborted: the listener retries every error itself.
        let _ = axum::serve(door, app).await;
    });
    Serving {
        shell,
        doors,
        refused,
        server,
        reports,
        webhooks,
    }
}

impl Serving {
    pub fn stats(&self) -> ShellStats {
        ShellStats {
            connections: self.doors.open(),
            joined: self.shell.changes.len(),
            refused: self.refused.load(Ordering::Relaxed),
            events_waiting: self.webhooks.as_ref().map_or(0, |hooks| hooks.waiting()),
            events_lost: self.webhooks.as_ref().map_or(0, |hooks| hooks.lost()),
        }
    }

    /// Tells every client to come back with a new connection, closes the connections, and stops
    /// to listen. Waits for the clients at most the configured time.
    ///
    /// New connections are still accepted meanwhile, to be told that the server is going away.
    ///
    /// Webhooks still go out. The engine ends its rooms when it shuts down, so what it returns
    /// is for after that.
    pub async fn stop(self) -> Outgoing {
        self.shell.stopping.send_replace(true);
        let closed = async {
            while self.doors.open() > 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let limit = self.shell.config.limits.shutdown;
        if tokio::time::timeout(limit, closed).await.is_err() {
            tracing::warn!(
                open = self.doors.open(),
                "clients still connected at shutdown"
            );
        }
        self.server.abort();
        let _ = self.server.await;
        Outgoing {
            reports: self.reports,
            webhooks: self.webhooks,
        }
    }
}

fn router(shell: Arc<Shell>) -> Router {
    Router::new()
        .route("/rtc", get(open))
        .route("/rtc/v1", get(open))
        .route("/rtc/validate", for_any_origin(get(validate)))
        .route("/rtc/v1/validate", for_any_origin(get(validate)))
        .route("/twirp/{*method}", any(api::call))
        .route("/healthz", get(health::health))
        .route("/health", get(health::health))
        .route("/readyz", get(health::ready))
        .route("/ready", get(health::ready))
        .fallback(no_route)
        .method_not_allowed_fallback(wrong_method)
        .layer(axum::middleware::map_response(one_request))
        .with_state(shell)
}

/// Lets a page of any origin read the answer, a refusal included, as LiveKit does. The web app and
/// this server can have different addresses, and the browser would hide the reason from the client.
/// There are no cookies here: whoever asks has to show a token.
///
/// The server API has none of this, because no browser ever calls it.
fn for_any_origin(route: MethodRouter<Arc<Shell>>) -> MethodRouter<Arc<Shell>> {
    route
        .options(preflight)
        .layer(axum::middleware::map_response(readable))
}

async fn readable(mut response: Response) -> Response {
    let headers = response.headers_mut();
    for name in [
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
    ] {
        headers.insert(name, HeaderValue::from_static("*"));
    }
    response
}

/// The client asks with nothing but an address, and then the browser sends no such question first.
/// It does for a token in the header, whose name the star does not cover.
async fn preflight() -> Response {
    let headers = [
        (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD"),
        (header::ACCESS_CONTROL_ALLOW_HEADERS, "*, Authorization"),
        (header::ACCESS_CONTROL_MAX_AGE, "86400"),
    ];
    (StatusCode::NO_CONTENT, headers).into_response()
}

/// A path that is not here. Our API server takes every 404 for something that is gone already, so
/// it gets none for a call that arrived at the wrong address.
async fn no_route(
    shell: State<Arc<Shell>>,
    peer: ConnectInfo<Peer>,
    call: HttpRequest,
) -> Response {
    let path = call.uri().path();
    if call.method() == Method::POST || path == "/twirp" || path == "/twirp/" {
        return api::call(shell, peer, call).await;
    }
    StatusCode::NOT_FOUND.into_response()
}

/// A path that is here, with another method.
async fn wrong_method(
    shell: State<Arc<Shell>>,
    peer: ConnectInfo<Peer>,
    call: HttpRequest,
) -> Response {
    if call.method() == Method::POST {
        return api::call(shell, peer, call).await;
    }
    StatusCode::METHOD_NOT_ALLOWED.into_response()
}

/// One connection carries one request, so its place and its time limit belong to that request.
async fn one_request(mut response: Response) -> Response {
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        let close = HeaderValue::from_static("close");
        response.headers_mut().insert(header::CONNECTION, close);
    }
    response
}

impl Shell {
    pub(crate) fn is_stopping(&self) -> bool {
        *self.stopping.borrow()
    }

    /// The checks that a join and `validate` have in common.
    fn check(&self, peer: &Peer, uri: &Uri, headers: &HeaderMap) -> Result<Arrival, Refusal> {
        if self.is_stopping() {
            return Err(Refusal::STOPPING);
        }
        let forwarded = headers.get_all("x-forwarded-for");
        let forwarded: Vec<&str> = forwarded.iter().filter_map(|v| v.to_str().ok()).collect();
        peer.place().claim(&forwarded.join(","))?;
        let version = if uri.path().starts_with("/rtc/v1") {
            Version::RtcV1
        } else {
            Version::Rtc
        };
        let request = Request {
            version,
            headers,
            query: uri.query().unwrap_or_default(),
        };
        let config = &self.config;
        let longest = self.engine.decisions_kept();
        request.read(&config.keys, &config.limits, longest, (config.clock)())
    }

    /// Asks the engine for somebody who has `place`. Whoever is refused gives it back here, before
    /// the answer goes out: how long that takes is up to the client.
    async fn join(
        &self,
        place: &Place,
        params: JoinParams,
        check: JoinCheck,
    ) -> Result<Session, HostError> {
        let joined = self.engine.join_with_token(params, check).await;
        if joined.is_err() {
            place.over();
        }
        joined
    }
}

impl From<Full> for Refusal {
    fn from(full: Full) -> Self {
        match full {
            Full::Server => Self::FULL,
            Full::Address => Self::ADDRESS,
        }
    }
}

/// The answer for a join the engine did not take.
fn refusal(error: &HostError) -> Refusal {
    match error {
        HostError::Withdrawn => Refusal::WITHDRAWN,
        HostError::Join(JoinError::MaxParticipants) => Refusal::ROOM_FULL,
        HostError::Join(JoinError::RoomClosed) => Refusal::ROOM_CLOSED,
        HostError::Join(JoinError::RoomNotFound) => Refusal::NO_ROOM,
        HostError::Join(JoinError::AttributesTooLarge) => Unacceptable::Attributes.into(),
        HostError::Stopped => Refusal::STOPPING,
        _ => Refusal::BUSY,
    }
}

async fn validate(
    State(shell): State<Arc<Shell>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    uri: Uri,
    headers: HeaderMap,
) -> Result<Response, Refusal> {
    let arrival = shell.check(&peer, &uri, &headers)?;
    peer.place().may_join()?;
    let (room, identity) = (arrival.params.room, arrival.params.grants.identity);
    let issued_at = arrival.check.issued_at;
    let allowed = shell.engine.may_join(room, identity, issued_at).await;
    allowed.map_err(|error| refusal(&error))?;
    let no_store = [(header::CACHE_CONTROL, "no-store")];
    Ok((no_store, "success").into_response())
}

async fn open(
    State(shell): State<Arc<Shell>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    uri: Uri,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
    headers: HeaderMap,
) -> Result<Response, Refusal> {
    let refused = |refusal: &Refusal| {
        tracing::info!(
            status = refusal.status.as_u16(),
            reason = refusal.text,
            "join refused"
        );
    };
    let arrival = shell.check(&peer, &uri, &headers).inspect_err(refused)?;
    let upgrade = upgrade.map_err(|_| Refusal::NO_WEBSOCKET)?;
    let frame = shell.config.limits.frame();
    let upgrade = upgrade
        .max_frame_size(frame)
        .max_message_size(frame)
        .read_buffer_size(READ_BUFFER);

    let Arrival { params, check, key } = arrival;
    let room = params.room.clone();
    let protocol = params.client.protocol;
    let offer_with_join = params.publisher_offer.is_some();
    let resumed = params.reconnect;
    let let_in = check.issued_at;
    // Before the engine is asked. A person without a place changes nothing in the room, and nobody
    // else gets the place while the engine answers.
    let place = peer.place().join().map_err(Refusal::from);
    place.inspect_err(refused)?;
    // Before the join, so that no change falls between the two.
    let hearing = shell.changes.listen(&room, &params.grants.identity);
    let joined = shell.join(peer.place(), params, check).await;
    match joined {
        Ok(session) => {
            tracing::info!(?room, participant = %session.participant_sid, resumed, "joined");
            let talk = Talk {
                shell,
                peer,
                session,
                hearing,
                key,
                let_in,
                protocol,
                offer_with_join,
            };
            Ok(upgrade.on_upgrade(move |socket| talk.run(socket)))
        }
        // The client reads this answer only from the WebSocket. It then joins anew.
        Err(HostError::Join(JoinError::StateMismatch(leave))) => {
            tracing::info!(?room, "nothing to resume");
            Ok(upgrade.on_upgrade(move |mut socket| async move {
                let leave = talk::leave_message(leave);
                let _ = socket.send(Message::Binary(leave)).await;
                let reason = "the session is gone";
                talk::close(&mut socket, &peer, close_code::NORMAL, reason).await;
            }))
        }
        Err(error) => {
            tracing::info!(?room, %error, "join refused by the engine");
            Err(refusal(&error))
        }
    }
}
