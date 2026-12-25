//! A client over TCP that speaks just enough HTTP and WebSocket (RFC 6455) for the tests.

use std::net::SocketAddr;
use std::time::Duration;

use crabkit_proto as pb;
use crabkit_proto::Message as _;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpSocket, TcpStream};

/// Longer than anything here takes, so that only a hang runs into it.
const PATIENCE: Duration = Duration::from_secs(20);

const TEXT: u8 = 1;
const BINARY: u8 = 2;
const CLOSE: u8 = 8;
pub(super) const PING: u8 = 9;
const PONG: u8 = 10;

/// An HTTP answer that is not an upgrade.
#[derive(Debug)]
pub(crate) struct Answer {
    pub(super) status: u16,
    pub(super) head: String,
    pub(super) body: String,
    pub(super) bytes: Vec<u8>,
}

impl Answer {
    pub(super) fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.bytes).unwrap()
    }
}

pub(crate) enum Opened {
    Client(Client),
    Refused(Answer),
}

impl Opened {
    pub(super) fn client(self) -> Client {
        match self {
            Self::Client(client) => client,
            Self::Refused(answer) => panic!("refused: {answer:?}"),
        }
    }

    pub(super) fn refused(self) -> Answer {
        match self {
            Self::Refused(answer) => answer,
            Self::Client(_) => panic!("let in"),
        }
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Frame {
    Binary(Vec<u8>),
    Close(u16, String),
    Ping,
    Pong(Vec<u8>),
    /// The server ended the connection.
    End,
}

pub(crate) struct Client {
    pub(super) stream: TcpStream,
    /// What was read and not used yet.
    buffer: Vec<u8>,
}

/// Reads the head of an answer. What came after it stays in `buffer`.
async fn head(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> String {
    loop {
        if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buffer.split_off(end + 4);
            let head = std::mem::replace(buffer, rest);
            return String::from_utf8(head).unwrap().to_ascii_lowercase();
        }
        let read = stream.read_buf(buffer).await.unwrap();
        assert!(read > 0, "closed before an answer");
    }
}

async fn answer(mut stream: TcpStream) -> (String, u16, TcpStream, Vec<u8>) {
    let mut buffer = Vec::new();
    let head = tokio::time::timeout(PATIENCE, head(&mut stream, &mut buffer));
    let head = head.await.expect("an answer in time");
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (head, status, stream, buffer)
}

/// Reads until the server closes, which it does after every answer.
async fn refused(head: String, status: u16, mut stream: TcpStream, mut body: Vec<u8>) -> Answer {
    let rest = tokio::time::timeout(PATIENCE, stream.read_to_end(&mut body));
    rest.await.expect("the server closes").unwrap();
    Answer {
        status,
        head,
        body: String::from_utf8_lossy(&body).into_owned(),
        bytes: body,
    }
}

fn request(method: &str, path: &str, headers: &[(&str, &str)]) -> String {
    let mut request = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\n");
    for (name, value) in headers {
        request.push_str(&format!("{name}: {value}\r\n"));
    }
    request
}

/// A plain request.
pub(super) async fn get(address: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Answer {
    ask(address, "GET", path, headers).await
}

/// A request without a body.
pub(super) async fn ask(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
) -> Answer {
    let mut stream = TcpStream::connect(address).await.unwrap();
    let request = request(method, path, headers) + "\r\n";
    stream.write_all(request.as_bytes()).await.unwrap();
    let (head, status, stream, buffer) = answer(stream).await;
    refused(head, status, stream, buffer).await
}

/// A request with a body.
pub(super) async fn post(
    address: SocketAddr,
    path: &str,
    headers: &[(&str, &str)],
    body: &[u8],
) -> Answer {
    let mut stream = TcpStream::connect(address).await.unwrap();
    let length = body.len();
    let head = request("POST", path, headers) + &format!("Content-Length: {length}\r\n\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    // The server may answer before it has read everything.
    let _ = stream.write_all(body).await;
    let (head, status, stream, buffer) = answer(stream).await;
    refused(head, status, stream, buffer).await
}

/// The head of a request that promises a body of `length` bytes, and the first of them. Whoever
/// calls it has the answer when the server does not wait for the rest.
pub(super) async fn post_a_part(
    address: SocketAddr,
    path: &str,
    headers: &[(&str, &str)],
    length: usize,
    part: &[u8],
) -> TcpStream {
    let mut stream = TcpStream::connect(address).await.unwrap();
    let head = request("POST", path, headers) + &format!("Content-Length: {length}\r\n\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    stream.write_all(part).await.unwrap();
    stream
}

/// Reads the answer on a connection that has sent its request.
pub(super) async fn answered(stream: TcpStream) -> Answer {
    let (head, status, stream, buffer) = answer(stream).await;
    refused(head, status, stream, buffer).await
}

impl Client {
    /// Asks for a WebSocket.
    pub(super) async fn open(address: SocketAddr, path: &str, headers: &[(&str, &str)]) -> Opened {
        let stream = TcpStream::connect(address).await.unwrap();
        Self::open_on(stream, path, headers).await
    }

    /// The same with room for little in the socket, for a client that does not read.
    pub(super) async fn open_narrow(address: SocketAddr, path: &str) -> Opened {
        let socket = TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(4096).unwrap();
        let stream = socket.connect(address).await.unwrap();
        Self::open_on(stream, path, &[]).await
    }

    async fn open_on(mut stream: TcpStream, path: &str, headers: &[(&str, &str)]) -> Opened {
        let upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
                       Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
        let request = request("GET", path, headers) + upgrade;
        stream.write_all(request.as_bytes()).await.unwrap();
        let (head, status, stream, buffer) = answer(stream).await;
        if status == 101 {
            Opened::Client(Self { stream, buffer })
        } else {
            Opened::Refused(refused(head, status, stream, buffer).await)
        }
    }

    pub(super) async fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
        // Everything in one write. The mask is four zeros, which leaves the payload as it is.
        let mut frame = frame_head(opcode, payload.len());
        frame.extend_from_slice(payload);
        self.stream.write_all(&frame).await.unwrap();
    }

    pub(super) async fn send(&mut self, message: Req) {
        let request = pb::SignalRequest {
            message: Some(message),
        };
        self.send_frame(BINARY, &request.encode_to_vec()).await;
    }

    pub(super) async fn send_text(&mut self, text: &str) {
        self.send_frame(TEXT, text.as_bytes()).await;
    }

    pub(super) async fn send_close(&mut self) {
        self.send_frame(CLOSE, &1000_u16.to_be_bytes()).await;
    }

    /// The next frame that is not a ping. A ping gets no answer.
    pub(super) async fn frame(&mut self) -> Frame {
        loop {
            match self.frame_or_ping().await {
                Frame::Ping => {}
                frame => return frame,
            }
        }
    }

    pub(super) async fn frame_or_ping(&mut self) -> Frame {
        tokio::time::timeout(PATIENCE, self.next_frame())
            .await
            .expect("a frame in time")
    }

    async fn next_frame(&mut self) -> Frame {
        let Some(head) = self.take(2).await else {
            return Frame::End;
        };
        assert_eq!(head[0] & 0xf0, 0x80, "whole frames without extensions");
        let length = match head[1] {
            126 => {
                let length = self.take(2).await.unwrap();
                usize::from(u16::from_be_bytes([length[0], length[1]]))
            }
            127 => {
                let length = self.take(8).await.unwrap();
                usize::try_from(u64::from_be_bytes(length.try_into().unwrap())).unwrap()
            }
            length => usize::from(length),
        };
        let payload = self.take(length).await.unwrap();
        match head[0] & 0x0f {
            BINARY => Frame::Binary(payload),
            PING => Frame::Ping,
            PONG => Frame::Pong(payload),
            CLOSE if payload.len() < 2 => Frame::Close(0, String::new()),
            CLOSE => {
                let code = u16::from_be_bytes([payload[0], payload[1]]);
                Frame::Close(code, String::from_utf8(payload[2..].to_vec()).unwrap())
            }
            other => panic!("opcode {other}"),
        }
    }

    /// The next `count` bytes, or `None` when the connection ended before the first of them.
    async fn take(&mut self, count: usize) -> Option<Vec<u8>> {
        while self.buffer.len() < count {
            match self.stream.read_buf(&mut self.buffer).await {
                Ok(read) if read > 0 => {}
                _ => return None,
            }
        }
        let rest = self.buffer.split_off(count);
        Some(std::mem::replace(&mut self.buffer, rest))
    }

    /// The next signal message.
    pub(super) async fn message(&mut self) -> Resp {
        match self.frame().await {
            Frame::Binary(bytes) => {
                let response = pb::SignalResponse::decode(bytes.as_slice()).unwrap();
                response.message.expect("a message")
            }
            other => panic!("no message: {other:?}"),
        }
    }

    /// The next fresh token. Other messages before it are skipped.
    pub(super) async fn fresh_token(&mut self) -> String {
        loop {
            if let Resp::RefreshToken(token) = self.message().await {
                return token;
            }
        }
    }

    /// Reads to the end. Returns the last `leave`, and the code and the reason of the close.
    pub(super) async fn end(&mut self) -> (Option<pb::LeaveRequest>, Option<(u16, String)>) {
        let (mut leave, mut close) = (None, None);
        loop {
            match self.frame().await {
                Frame::Binary(bytes) => {
                    let response = pb::SignalResponse::decode(bytes.as_slice()).unwrap();
                    if let Some(Resp::Leave(last)) = response.message {
                        leave = Some(last);
                    }
                }
                Frame::Close(code, reason) => close = Some((code, reason)),
                Frame::Ping | Frame::Pong(_) => {}
                Frame::End => return (leave, close),
            }
        }
    }

    /// Reads to the end and returns the code and the reason the server gave.
    pub(super) async fn closed(&mut self) -> (u16, String) {
        self.end().await.1.expect("a reason")
    }
}

/// The first bytes of a masked frame with a payload of `length` bytes.
pub(super) fn frame_head(opcode: u8, length: usize) -> Vec<u8> {
    let mut head = vec![0x80 | opcode];
    match (u8::try_from(length), u16::try_from(length)) {
        (Ok(short), _) if short < 126 => head.push(0x80 | short),
        (_, Ok(length)) => {
            head.push(0x80 | 126);
            head.extend_from_slice(&length.to_be_bytes());
        }
        _ => {
            head.push(0x80 | 127);
            head.extend_from_slice(&(length as u64).to_be_bytes());
        }
    }
    head.extend_from_slice(&[0; 4]);
    head
}
