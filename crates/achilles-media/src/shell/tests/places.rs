//! Who gets a place on a full server, and who keeps the one they have.

use std::time::Duration;

use crabkit_proto as pb;
use pb::signal_response::Message as Resp;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::socket::{self, Client};
use super::{Server, ShellStats, admin, creates, ping, v0};
use crate::fault::Fault;
use crate::shell::ShellConfig;
use crate::tests::{ROOM, quiet_config};

/// Longer than anything here takes, so that only a hang runs into it.
const PATIENCE: Duration = Duration::from_secs(20);

/// One place for a client and two to spare. No other limit ends a connection meanwhile.
fn small(config: &mut ShellConfig) {
    config.limits.connections = 1;
    config.limits.spare_connections = 2;
    config.limits.accept_to_join = PATIENCE * 10;
    config.limits.linger = PATIENCE * 10;
}

fn full(stats: ShellStats) -> bool {
    stats.connections == 3
}

/// Waits until the server has closed the connection. It says nothing more on it.
async fn over(mut stream: TcpStream) {
    let mut rest = Vec::new();
    let read = tokio::time::timeout(PATIENCE, stream.read_to_end(&mut rest));
    // Closed or reset: either way it is over.
    let _ = read.await.expect("the server ends it");
    assert!(rest.is_empty());
}

async fn connected(server: &Server) -> TcpStream {
    TcpStream::connect(server.address).await.unwrap()
}

/// Still there and served: the message before it was read, and it is answered.
async fn is_served(client: &mut Client) {
    client.send(ping()).await;
    while !matches!(client.message().await, Resp::PongResp(_)) {}
}

async fn removes_rina(server: &Server) {
    let somebody = json!({ "room": ROOM, "identity": "rina" });
    let answer = server
        .call("RemoveParticipant", admin(ROOM), &somebody)
        .await;
    assert_eq!(answer.status, 200, "{answer:?}");
}

#[tokio::test]
async fn a_call_of_the_server_api_gets_a_place_on_a_full_server() {
    let server = Server::start(small).await;
    let (mut rina, _) = server.join("rina").await;
    // Neither has joined.
    let first = connected(&server).await;
    server
        .stats_until("the first is there", |stats| stats.connections == 2)
        .await;
    let second = connected(&server).await;
    server.stats_until("every place is taken", full).await;

    removes_rina(&server).await;
    over(first).await;
    rina.end().await;
    assert_eq!(server.serving.stats().refused, 0);
    drop((rina, second));
    server.finish().await;
}

#[tokio::test]
async fn a_call_gets_the_place_of_a_connection_that_is_ending() {
    let server = Server::start(small).await;
    let (mut rina, _) = server.join("rina").await;
    // The second one has a good token, but not for this.
    let bearer = format!("Bearer {}", server.api_token(creates()));
    let mut ending = Vec::new();
    for headers in [vec![], vec![("Authorization", bearer.as_str())]] {
        // Both have their answer.
        let path = "/twirp/livekit.RoomService/ListRooms";
        let mut stream = socket::post_a_part(server.address, path, &headers, 100, b"{").await;
        let mut status = [0; 12];
        stream.read_exact(&mut status).await.unwrap();
        assert_eq!(&status, b"HTTP/1.1 401");
        ending.push(stream);
    }
    server.stats_until("every place is taken", full).await;
    assert_eq!(server.serving.doors.kept(), 1, "that of the one who joined");
    removes_rina(&server).await;
    rina.end().await;
    drop((rina, ending));
    server.finish().await;
}

#[tokio::test]
async fn somebody_who_joined_never_makes_way() {
    let server = Server::start(small).await;
    let (mut rina, _) = server.join("rina").await;
    let mut waiting = std::collections::VecDeque::new();
    for number in 1..=10 {
        waiting.push_back(connected(&server).await);
        if number > 2 {
            // The oldest of those that have not joined.
            over(waiting.pop_front().unwrap()).await;
        }
        let taken = |stats: ShellStats| stats.connections == 1 + waiting.len();
        server.stats_until("it has a place", taken).await;
        is_served(&mut rina).await;
    }
    // A join is still refused, and it says so.
    let path = v0(&server.token("bayu"));
    assert_eq!(server.open(&path).await.refused().status, 503);
    is_served(&mut rina).await;
    let stats = server.serving.stats();
    assert_eq!((stats.joined, stats.refused), (1, 0));
    drop((rina, waiting));
    server.finish().await;
}

/// With every place kept there is none to be had, and the newcomer is the one who goes.
#[tokio::test]
async fn a_call_under_way_never_makes_way() {
    let server = Server::start(small).await;
    let (mut rina, _) = server.join("rina").await;
    let bearer = format!("Bearer {}", server.api_token(creates()));
    let headers = [
        ("Content-Type", "application/json"),
        ("Authorization", bearer.as_str()),
    ];
    let path = "/twirp/livekit.RoomService/CreateRoom";
    let bodies = [br#"{"name":"standup"}"#, br#"{"name":"retro--"}"#];
    let mut calls = Vec::new();
    for body in bodies {
        let (_, most) = body.split_last().unwrap();
        calls.push(socket::post_a_part(server.address, path, &headers, body.len(), most).await);
    }
    let kept = async {
        while server.serving.doors.kept() < 3 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let kept = tokio::time::timeout(PATIENCE, kept).await;
    kept.expect("their tokens pass");

    over(connected(&server).await).await;
    assert_eq!(server.serving.stats().refused, 1);
    is_served(&mut rina).await;
    for mut call in calls {
        call.write_all(b"}").await.unwrap();
        assert_eq!(socket::answered(call).await.status, 200);
    }
    drop(rina);
    server.finish().await;
}

/// It has sent more than its request, so the server does not read from it while it asks the
/// engine, and the engine does not answer.
#[tokio::test]
async fn a_request_that_waits_for_the_engine_makes_way_at_once() {
    let mut engine = quiet_config();
    engine.limits.command_wait = PATIENCE * 10;
    let server = Server::with_engine(engine, |config| {
        small(config);
        config.limits.connections = 0;
        config.limits.spare_connections = 1;
    })
    .await;
    let engine = server.engine.clone();
    let hangs = async move { engine.fault(Fault::Stall(Duration::from_secs(5))).await };
    let hangs = tokio::spawn(hangs);
    let mut asks = connected(&server).await;
    asks.write_all(b"GET /readyz HTTP/1.1\r\nHost: localhost\r\n\r\nGET")
        .await
        .unwrap();
    server
        .stats_until("it has the place", |stats| stats.connections == 1)
        .await;
    // Nothing shows that its question has reached the engine. If it has not, this says less.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let (answer, ()) = tokio::join!(server.get("/healthz"), over(asks));
    assert_eq!(answer.status, 200);
    assert!(!hangs.is_finished(), "the engine has not answered yet");
    hangs.await.unwrap().unwrap();
    server.finish().await;
}
