//! The end of a document socket on a real TCP connection: a close must reach a client that is still
//! sending, and a client that never closes must not keep the connection. Written before the build.

use std::net::SocketAddr;
use std::time::Duration;

use achilles_collab::transport::{DocOutbound, DocTransport};
use axum::Router;
use axum::extract::ws::WebSocketUpgrade;
use axum::routing::get;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::time::Instant;

use crate::crdt::transport::AxumDocTransport;
use crate::ws::linger::{LINGER_MAX_BYTES, LINGER_TIMEOUT};

const BINARY: u8 = 0x82;
const CLOSE: u8 = 0x88;

/// A server that refuses every client after its first frame, as a stale HELLO is refused. It reports
/// how long each socket stayed after its close. A client that hung up may already be gone.
async fn refusing_server() -> (SocketAddr, mpsc::UnboundedReceiver<Duration>) {
    server(true).await
}

/// The same server, which leaves the close out when `with_close` is false.
async fn server(with_close: bool) -> (SocketAddr, mpsc::UnboundedReceiver<Duration>) {
    let (ended, times) = mpsc::unbounded_channel();
    let route = get(move |upgrade: WebSocketUpgrade| {
        let ended = ended.clone();
        async move {
            upgrade.on_upgrade(move |socket| async move {
                let mut transport = AxumDocTransport::new(socket);
                transport.recv().await.unwrap();
                let error = DocOutbound::Binary(vec![5, 1].into());
                let _ = transport.send(error).await;
                let close = DocOutbound::Close {
                    code: 4409,
                    reason: "stale_generation".to_owned(),
                };
                if with_close {
                    let _ = transport.send(close).await;
                }
                let closed = Instant::now();
                transport.linger().await;
                drop(transport);
                let _ = ended.send(closed.elapsed());
            })
        }
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, Router::new().route("/", route)).await });
    (addr, times)
}

async fn stayed(times: &mut mpsc::UnboundedReceiver<Duration>) -> Duration {
    let time = tokio::time::timeout(LINGER_TIMEOUT * 4, times.recv()).await;
    time.expect("the socket ended").unwrap()
}

/// One client frame. Its mask is all zeros, so the payload goes out as it is.
pub(crate) fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut bytes = vec![opcode, 0x80 | 127];
    bytes.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    bytes.extend_from_slice(&[0; 4]);
    bytes.extend_from_slice(payload);
    bytes
}

/// A connected client that has sent the frame the server refuses.
async fn refused_client(addr: SocketAddr) -> TcpStream {
    let mut stream = upgraded(addr).await;
    stream.write_all(&frame(BINARY, b"hello")).await.unwrap();
    stream
}

/// A client whose upgrade on `/` the server accepted.
pub(crate) async fn upgraded(addr: SocketAddr) -> TcpStream {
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

/// Reads the ERROR frame and the close, and returns the close code.
async fn close_code(stream: &mut TcpStream) -> u16 {
    let mut error = [0; 4];
    stream.read_exact(&mut error).await.unwrap();
    assert_eq!(error, [BINARY, 2, 5, 1]);
    assert_eq!(stream.read_u8().await.unwrap(), CLOSE);
    let mut body = vec![0; usize::from(stream.read_u8().await.unwrap())];
    stream.read_exact(&mut body).await.unwrap();
    u16::from_be_bytes([body[0], body[1]])
}

#[tokio::test]
async fn a_close_reaches_a_client_whose_edits_are_still_on_their_way() {
    let (addr, mut times) = refusing_server().await;
    for _ in 0..20 {
        let mut client = refused_client(addr).await;
        let edit = frame(BINARY, &[7; 64 * 1024]);
        for _ in 0..48 {
            client
                .write_all(&edit)
                .await
                .expect("the connection stays while the client writes");
        }
        assert_eq!(close_code(&mut client).await, 4409);
        // The client answers with its own close, and the server ends the connection without a reset.
        client
            .write_all(&frame(CLOSE, &4409_u16.to_be_bytes()))
            .await
            .unwrap();
        assert_eq!(client.read(&mut [0; 16]).await.unwrap(), 0);
        assert!(stayed(&mut times).await < LINGER_TIMEOUT);
    }
}

#[tokio::test]
async fn a_client_that_never_closes_is_let_go_after_the_time_limit() {
    let (addr, mut times) = refusing_server().await;
    let mut client = refused_client(addr).await;
    assert_eq!(close_code(&mut client).await, 4409);
    let time = stayed(&mut times).await;
    assert!(
        time >= LINGER_TIMEOUT && time < LINGER_TIMEOUT + Duration::from_secs(1),
        "{time:?}"
    );
    assert_eq!(client.read(&mut [0; 16]).await.unwrap(), 0);
}

#[tokio::test]
async fn a_client_that_never_stops_sending_is_let_go_after_the_byte_limit() {
    let (addr, mut times) = refusing_server().await;
    let mut client = refused_client(addr).await;
    let edit = frame(BINARY, &[7; 64 * 1024]);
    let mut written = 0;
    while client.write_all(&edit).await.is_ok() {
        written += edit.len();
    }
    assert!(written >= LINGER_MAX_BYTES, "{written} bytes");
    assert!(stayed(&mut times).await < LINGER_TIMEOUT);
}

#[tokio::test]
async fn a_client_that_hangs_up_is_let_go_at_once() {
    let (addr, mut times) = refusing_server().await;
    drop(refused_client(addr).await);
    assert!(stayed(&mut times).await < LINGER_TIMEOUT);
}

#[tokio::test]
async fn a_client_that_trickles_is_let_go_after_the_same_time_limit() {
    let (addr, mut times) = refusing_server().await;
    let mut client = refused_client(addr).await;
    let trickle = async {
        // A write may fail just before the server reports the end, so the report alone decides.
        loop {
            let _ = client.write_all(&frame(BINARY, b"x")).await;
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    };
    let time = tokio::select! {
        time = stayed(&mut times) => time,
        () = trickle => unreachable!(),
    };
    assert!(
        time >= LINGER_TIMEOUT && time < LINGER_TIMEOUT + Duration::from_secs(1),
        "{time:?}"
    );
}

#[tokio::test]
async fn a_socket_whose_close_was_never_sent_does_not_wait() {
    let (addr, mut times) = server(false).await;
    let _client = refused_client(addr).await;
    assert!(stayed(&mut times).await < LINGER_TIMEOUT);
}
