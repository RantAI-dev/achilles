//! The end of a gateway socket on a real TCP connection: the close code reaches a client that is
//! still sending, and the wait for that client's own close has its limits.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use achilles_auth::{OrgRole, SessionContext};
use achilles_realtime::BoxFuture;
use achilles_realtime::bus::BroadcastBus;
use achilles_realtime::clock::SystemClock;
use achilles_realtime::gateway::{
    Gateway, GatewaySettings, PresenceVisibility, SessionCheck, SessionCheckError, SocketContext,
    VisibilityError,
};
use achilles_realtime::protocol::PresenceStatus;
use achilles_realtime::socket::{Outbound, Transport};
use achilles_realtime::ticket::{TicketSettings, TicketStore};
use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::Instant;
use uuid::Uuid;

use crate::ws::handlers::MAX_WS_BYTES;
use crate::ws::linger::{LINGER_MAX_BYTES, LINGER_MIN_CHARGE, LINGER_TIMEOUT};
use crate::ws::transport::AxumTransport;

const TEXT: u8 = 0x81;
const CLOSE: u8 = 0x88;
const PING: u8 = 0x89;

const ORIGIN: &str = "http://web.test";
const IP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
/// Longer than any step that waits for nothing, and far shorter than [`LINGER_TIMEOUT`].
const SOON: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Sessions(Mutex<HashMap<Uuid, SessionContext>>);

impl SessionCheck for Sessions {
    fn session_by_id(
        &self,
        session_id: Uuid,
    ) -> BoxFuture<'_, Result<SessionContext, SessionCheckError>> {
        Box::pin(async move {
            let found = self.0.lock().unwrap().get(&session_id).cloned();
            found.ok_or(SessionCheckError::Inactive)
        })
    }
}

struct NoneVisible;

impl PresenceVisibility for NoneVisible {
    fn visible<'a>(
        &'a self,
        _viewer: &'a SessionContext,
        _targets: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashSet<Uuid>, VisibilityError>> {
        Box::pin(async { Ok(HashSet::new()) })
    }
}

/// A gateway behind a real listener. `ended` names each socket that is over, in the order of the
/// upgrades, counted from 0.
struct Server {
    addr: SocketAddr,
    gateway: Arc<Gateway>,
    tickets: Arc<TicketStore>,
    sessions: Arc<Sessions>,
    ended: mpsc::UnboundedReceiver<usize>,
}

async fn server(settings: GatewaySettings) -> Server {
    let tickets = Arc::new(TicketStore::new(
        Arc::new(SystemClock),
        TicketSettings::default(),
    ));
    let sessions = Arc::new(Sessions::default());
    let gateway = Gateway::new(
        // The tests send far more frames than a browser does.
        GatewaySettings {
            rate_max_frames: 100_000,
            ..settings
        },
        Arc::clone(&tickets),
        Arc::clone(&sessions) as Arc<dyn SessionCheck>,
        Arc::new(NoneVisible),
        Arc::new(BroadcastBus::new(16)),
    );
    let (done, ended) = mpsc::unbounded_channel();
    let upgrades = Arc::new(Mutex::new(0..));
    let route = get({
        let gateway = Arc::clone(&gateway);
        move |upgrade: WebSocketUpgrade| {
            let (gateway, done) = (Arc::clone(&gateway), done.clone());
            let number = upgrades.lock().unwrap().next().unwrap();
            async move {
                let Ok(admission) = gateway.admit(IP) else {
                    return StatusCode::TOO_MANY_REQUESTS.into_response();
                };
                let ctx = SocketContext {
                    ip: IP,
                    origin: ORIGIN.to_owned(),
                    request_id: "r1".to_owned(),
                };
                upgrade
                    .max_message_size(MAX_WS_BYTES)
                    .max_frame_size(MAX_WS_BYTES)
                    .on_upgrade(move |socket| async move {
                        gateway
                            .run(admission, AxumTransport::new(socket), ctx)
                            .await;
                        let _ = done.send(number);
                    })
            }
        }
    });
    Server {
        addr: listen(Router::new().route("/", route)).await,
        gateway,
        tickets,
        sessions,
        ended,
    }
}

async fn listen(router: Router) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await });
    addr
}

impl Server {
    /// The next socket that is over, or `None` when none is within `within`.
    async fn ended_within(&mut self, within: Duration) -> Option<usize> {
        tokio::time::timeout(within, self.ended.recv())
            .await
            .ok()
            .flatten()
    }

    fn member(&self) -> SessionContext {
        let session = SessionContext {
            session_id: Uuid::now_v7(),
            user_id: Uuid::now_v7(),
            org_id: Uuid::now_v7(),
            org_role: OrgRole::Member,
        };
        let mut all = self.sessions.0.lock().unwrap();
        all.insert(session.session_id, session.clone());
        session
    }

    /// A client that has authenticated as `session` and read its `ready` frame.
    async fn signed_in(&self, session: &SessionContext) -> TcpStream {
        let ticket = achilles_auth::new_token();
        self.tickets
            .issue(&ticket, session.clone(), ORIGIN)
            .unwrap();
        let mut client = upgraded(self.addr).await;
        client.write_all(&auth(&ticket)).await.unwrap();
        let (opcode, body) = server_frame(&mut client).await;
        assert_eq!(opcode, TEXT);
        assert!(String::from_utf8(body).unwrap().contains(r#""ready""#));
        client
    }

    /// A client whose ticket the server does not know, which closes it with 4401 before login.
    async fn refused(&self) -> TcpStream {
        let mut client = upgraded(self.addr).await;
        client.write_all(&auth("no such ticket")).await.unwrap();
        client
    }
}

/// One client frame. Its mask is all zeros, so the payload goes out as it is.
fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut bytes = vec![opcode, 0x80 | 127];
    bytes.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    bytes.extend_from_slice(&[0; 4]);
    bytes.extend_from_slice(payload);
    bytes
}

/// A client whose upgrade on `/` the server accepted.
async fn upgraded(addr: SocketAddr) -> TcpStream {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let request = format!(
        "GET / HTTP/1.1\r\nHost: {addr}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
         Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(stream.read_u8().await.unwrap());
    }
    assert!(head.starts_with(b"HTTP/1.1 101 "));
    stream
}

fn auth(ticket: &str) -> Vec<u8> {
    let text = format!(r#"{{"type":"auth","ticket":"{ticket}"}}"#);
    frame(TEXT, text.as_bytes())
}

/// The next frame of the server that is not a ping.
async fn server_frame(client: &mut TcpStream) -> (u8, Vec<u8>) {
    loop {
        let opcode = client.read_u8().await.unwrap();
        let length = match client.read_u8().await.unwrap() {
            126 => usize::from(client.read_u16().await.unwrap()),
            short => usize::from(short),
        };
        let mut body = vec![0; length];
        client.read_exact(&mut body).await.unwrap();
        if opcode != PING {
            return (opcode, body);
        }
    }
}

/// Reads up to the close and returns its code.
async fn close_code(client: &mut TcpStream) -> u16 {
    loop {
        let (opcode, body) = server_frame(client).await;
        if opcode == CLOSE {
            return u16::from_be_bytes([body[0], body[1]]);
        }
    }
}

/// 3 MiB of frames, more than the socket buffers hold, so some are unread when the server closes.
async fn keep_sending(client: &mut TcpStream) {
    let busy = frame(TEXT, &[b'x'; 16 * 1024]);
    for _ in 0..192 {
        client
            .write_all(&busy)
            .await
            .expect("the connection stays while the client writes");
    }
}

/// The client reads the code, answers with its own close, and sees the connection end without a
/// reset, at once.
async fn expect_clean_close(server: &mut Server, client: &mut TcpStream, code: u16) {
    assert_eq!(close_code(client).await, code);
    client
        .write_all(&frame(CLOSE, &code.to_be_bytes()))
        .await
        .unwrap();
    assert_eq!(client.read(&mut [0; 16]).await.unwrap(), 0);
    assert!(server.ended_within(SOON).await.is_some());
}

#[tokio::test]
async fn a_revoked_session_gets_its_code_while_the_client_keeps_sending() {
    let mut server = server(GatewaySettings::default()).await;
    for _ in 0..20 {
        let session = server.member();
        let mut client = server.signed_in(&session).await;
        server.gateway.disconnect_session(session.session_id);
        keep_sending(&mut client).await;
        expect_clean_close(&mut server, &mut client, 4401).await;
    }
}

#[tokio::test]
async fn a_refused_ticket_gets_its_code_while_the_client_keeps_sending() {
    let mut server = server(GatewaySettings::default()).await;
    for _ in 0..20 {
        let mut client = server.refused().await;
        keep_sending(&mut client).await;
        expect_clean_close(&mut server, &mut client, 4401).await;
    }
}

#[tokio::test]
async fn a_client_that_never_closes_is_let_go_after_the_time_limit() {
    let mut server = server(GatewaySettings::default()).await;
    let started = Instant::now();
    let mut client = server.refused().await;
    assert_eq!(close_code(&mut client).await, 4401);
    assert!(server.ended_within(LINGER_TIMEOUT * 4).await.is_some());
    let time = started.elapsed();
    assert!(
        time >= LINGER_TIMEOUT && time < LINGER_TIMEOUT + Duration::from_secs(10),
        "{time:?}"
    );
    assert_eq!(client.read(&mut [0; 16]).await.unwrap(), 0);
}

#[tokio::test]
async fn a_client_that_never_stops_sending_is_let_go_after_the_byte_limit() {
    let mut server = server(GatewaySettings::default()).await;
    let started = Instant::now();
    let mut client = server.refused().await;
    let busy = frame(TEXT, &[b'x'; 16 * 1024]);
    let mut written = 0;
    while client.write_all(&busy).await.is_ok() {
        written += busy.len();
    }
    assert!(written >= LINGER_MAX_BYTES, "{written} bytes");
    assert!(server.ended_within(SOON).await.is_some());
    assert!(started.elapsed() < LINGER_TIMEOUT);
}

#[tokio::test]
async fn a_client_that_floods_empty_pings_is_let_go_before_the_time_limit() {
    let mut server = server(GatewaySettings::default()).await;
    let started = Instant::now();
    let mut client = server.refused().await;
    let empty = frame(PING, &[]);
    let mut written = 0;
    while client.write_all(&empty).await.is_ok() {
        written += 1;
    }
    assert!(
        written >= LINGER_MAX_BYTES / LINGER_MIN_CHARGE,
        "{written} pings"
    );
    assert!(server.ended_within(SOON).await.is_some());
    assert!(started.elapsed() < LINGER_TIMEOUT);
}

#[tokio::test]
async fn a_text_frame_sent_during_the_wait_gets_no_answer() {
    let mut server = server(GatewaySettings::default()).await;
    let session = server.member();
    let mut client = server.signed_in(&session).await;
    server.gateway.disconnect_session(session.session_id);
    assert_eq!(close_code(&mut client).await, 4401);
    // A live socket answers this with a pong.
    client
        .write_all(&frame(TEXT, br#"{"type":"ping"}"#))
        .await
        .unwrap();
    assert_eq!(server.ended_within(Duration::from_millis(200)).await, None);
    client
        .write_all(&frame(CLOSE, &4401_u16.to_be_bytes()))
        .await
        .unwrap();
    assert_eq!(client.read(&mut [0; 16]).await.unwrap(), 0);
    assert!(server.ended_within(SOON).await.is_some());
}

#[tokio::test]
async fn a_socket_whose_close_was_never_sent_does_not_wait() {
    let (done, mut ended) = mpsc::unbounded_channel();
    let route = get(move |upgrade: WebSocketUpgrade| {
        let done = done.clone();
        async move {
            upgrade.on_upgrade(move |socket| async move {
                let mut transport = AxumTransport::new(socket);
                transport.recv().await.unwrap();
                let frame = Outbound::Text("not a close".to_owned());
                transport.send(frame).await.unwrap();
                transport.linger().await;
                let _ = done.send(());
            })
        }
    });
    let mut client = upgraded(listen(Router::new().route("/", route)).await).await;
    client.write_all(&frame(TEXT, b"hello")).await.unwrap();
    let ran_out = tokio::time::timeout(SOON, ended.recv()).await;
    assert!(ran_out.is_ok(), "the transport waited");
}

#[tokio::test]
async fn only_so_many_sockets_wait_at_once() {
    let mut server = server(GatewaySettings {
        max_lingering: 1,
        ..GatewaySettings::default()
    })
    .await;
    let mut first = server.refused().await;
    assert_eq!(close_code(&mut first).await, 4401);
    let mut second = server.refused().await;
    assert_eq!(close_code(&mut second).await, 4401);
    // The second finds no place and ends at once; the first still waits.
    assert_eq!(server.ended_within(SOON).await, Some(1));
    assert_eq!(server.ended_within(Duration::from_millis(200)).await, None);
}

#[tokio::test]
async fn a_socket_that_waits_has_freed_its_persons_place_and_presence() {
    let server = server(GatewaySettings {
        max_sockets_per_user: 1,
        max_pending_per_ip: 1,
        offline_grace: Duration::from_millis(20),
        ..GatewaySettings::default()
    })
    .await;
    let session = server.member();
    let mut first = server.signed_in(&session).await;
    server.gateway.disconnect_session(session.session_id);
    assert_eq!(close_code(&mut first).await, 4401);
    // `first` never answers, so its socket is still waiting here.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        server.gateway.presence_of(session.user_id),
        PresenceStatus::Offline
    );
    // Its lease and its waiting slot are free, or this sign-in would be refused.
    let _second = server.signed_in(&session).await;
}

#[tokio::test]
async fn a_socket_refused_before_login_keeps_its_waiting_slot_while_it_waits() {
    let mut server = server(GatewaySettings {
        max_pending_per_ip: 1,
        ..GatewaySettings::default()
    })
    .await;
    let mut client = server.refused().await;
    assert_eq!(close_code(&mut client).await, 4401);
    assert!(server.gateway.admit(IP).is_err(), "the slot is still taken");
    client
        .write_all(&frame(CLOSE, &4401_u16.to_be_bytes()))
        .await
        .unwrap();
    assert!(server.ended_within(SOON).await.is_some());
    assert!(server.gateway.admit(IP).is_ok());
}

#[tokio::test]
async fn a_shutdown_does_not_wait_for_a_socket_that_lingers() {
    let mut server = server(GatewaySettings::default()).await;
    let mut client = server.refused().await;
    assert_eq!(close_code(&mut client).await, 4401);
    let started = Instant::now();
    server.gateway.shutdown(Duration::from_secs(30)).await;
    assert!(started.elapsed() < SOON, "{:?}", started.elapsed());
    assert!(server.ended_within(SOON).await.is_some());
}
