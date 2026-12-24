//! How connections end, and that nothing is left of them.

use std::time::Duration;

use crabkit_proto as pb;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use tokio::io::AsyncWriteExt;

use super::api::failed;
use super::{Server, ping, socket, v0};
use crate::fault::Fault;
use crate::shell::{Ending, end};
use crate::tests::{ROOM, quiet_config, stats_until};

fn leave() -> Req {
    Req::Leave(pb::LeaveRequest {
        reason: pb::DisconnectReason::ClientInitiated as i32,
        ..Default::default()
    })
}

#[tokio::test]
async fn a_close_of_the_client_is_answered() {
    let server = Server::start(|_| {}).await;
    let (mut client, _) = server.join("rina").await;
    client.send_close().await;
    let (_, close) = client.end().await;
    assert_eq!(close, Some((1000, String::new())));
    server.finish().await;
}

/// Five ways to go, and at the end neither side has anything left.
#[tokio::test]
async fn a_hundred_connections_leave_nothing_behind() {
    let server = Server::start(|_| {}).await;
    for number in 0..100 {
        let identity = format!("guest-{number}");
        let (mut client, _) = server.join(&identity).await;
        match number % 5 {
            0 => client.send(leave()).await,
            1 => client.send_close().await,
            2 => client.send_text("bye").await,
            3 => server
                .engine
                .remove_participant(ROOM.into(), identity)
                .await
                .unwrap(),
            // Half a frame, and then nothing.
            _ => client.stream.write_all(&[0x82, 0xfe, 0x01]).await.unwrap(),
        }
        drop(client);
    }
    server
        .stats_until("no connection is left", |stats| {
            stats.connections == 0 && stats.joined == 0
        })
        .await;
    let nobody = |stats: &crate::HostStats| {
        (
            stats.sessions,
            stats.signal_tasks,
            stats.engine.participants,
        ) == (0, 0, 0)
    };
    let stats = stats_until(&server.engine, "the engine has nobody left", nobody).await;
    assert_eq!(stats.engine.peer_connections, 0);
    assert_eq!(server.serving.stats().refused, 0);
    server.finish().await;
}

#[tokio::test]
async fn at_shutdown_clients_are_told_to_come_back_and_then_closed() {
    let server = Server::start(|config| config.limits.linger = Duration::from_secs(3)).await;
    let mut clients = Vec::new();
    for identity in ["rina", "bayu"] {
        clients.push(server.join(identity).await.0);
    }
    let Server {
        address,
        serving,
        engine,
        ..
    } = server;
    let stop = tokio::spawn(serving.stop());
    for client in &mut clients {
        let (leave, close) = client.end().await;
        let leave = leave.expect("a leave");
        assert_eq!(leave.reason(), pb::DisconnectReason::ServerShutdown);
        assert_eq!(leave.action(), pb::leave_request::Action::Reconnect);
        assert_eq!(close, Some((1001, "the server is going away".into())));
    }
    // The clients still hold their end, so the server still listens, and sends others away.
    for (path, status) in [
        ("/healthz", 200),
        ("/readyz", 503),
        ("/ready", 503),
        ("/rtc/validate?access_token=x", 503),
    ] {
        assert_eq!(
            socket::get(address, path, &[]).await.status,
            status,
            "{path}"
        );
    }
    let path = "/twirp/livekit.RoomService/ListRooms";
    let call = socket::post(address, path, &[], b"{}").await;
    failed(&call, 503, "unavailable");
    drop(clients);
    stop.await.unwrap();
    assert!(tokio::net::TcpStream::connect(address).await.is_err());
    engine.shutdown().await;
}

#[tokio::test]
async fn a_shutdown_that_comes_to_its_end_is_complete() {
    let server = Server::start(|_| {}).await;
    let (client, _) = server.join("rina").await;
    drop(client);
    let never = std::future::pending();
    let ending = end(server.serving, server.engine.clone(), server.thread, never).await;
    assert_eq!(ending, Ending::Complete);
    let stats = server.engine.stats().await;
    assert!(matches!(stats, Err(crate::HostError::Stopped)));
}

/// The client holds its end open, so the server still waits for it when it is asked again.
#[tokio::test]
async fn a_second_request_to_end_is_not_kept_waiting() {
    let server = Server::start(|config| {
        config.limits.linger = Duration::from_secs(600);
        config.limits.shutdown = Duration::from_secs(600);
    })
    .await;
    let (mut client, _) = server.join("rina").await;
    let again = async {
        client.end().await;
    };
    let ending = end(server.serving, server.engine, server.thread, again).await;
    assert_eq!(ending, Ending::AskedAgain);
}

/// The engine thread hangs in a call, and the clock jumps from one thing to the next meanwhile.
#[tokio::test]
async fn an_engine_that_hangs_does_not_hold_the_process() {
    let mut engine = quiet_config();
    // Longer than a loaded machine needs to take the command.
    engine.limits.command_wait = Duration::from_secs(3);
    let server = Server::with_engine(engine, |_| {}).await;
    let _ = server
        .engine
        .fault(Fault::Stall(Duration::from_secs(10)))
        .await;
    tokio::time::pause();
    let start = tokio::time::Instant::now();
    let never = std::future::pending();
    let ending = end(server.serving, server.engine, server.thread, never).await;
    assert_eq!(ending, Ending::TimeUp);
    assert_eq!(start.elapsed().as_secs(), 15);
}

#[tokio::test]
async fn an_engine_that_stopped_lets_nobody_in() {
    let server = Server::start(|_| {}).await;
    let (mut client, _) = server.join("rina").await;
    assert_eq!(server.get("/readyz").await.status, 200);
    server.engine.shutdown().await;
    let (leave, close) = client.end().await;
    let leave = leave.expect("a leave");
    assert_eq!(leave.reason(), pb::DisconnectReason::ServerShutdown);
    assert!(close.is_some());
    let path = v0(&server.token("bayu"));
    let answer = server.open(&path).await.refused();
    assert_eq!(
        (answer.status, answer.body.as_str()),
        (503, "the server is going away")
    );
    assert_eq!(server.get("/health").await.status, 200);
    let ready = server.get("/readyz").await;
    assert_eq!(ready.status, 503);
    assert_eq!(
        ready.body,
        r#"{"status":"degraded","checks":{"engine":"failed"}}"#
    );
    server.finish().await;
}

/// Somebody who joins again takes the place of the connection they had.
#[tokio::test]
async fn a_second_join_ends_the_first_connection() {
    let server = Server::start(|_| {}).await;
    let (mut first, _) = server.join("rina").await;
    let (mut second, _) = server.join("rina").await;
    let (leave, close) = first.end().await;
    let leave = leave.expect("a leave");
    assert_eq!(leave.reason(), pb::DisconnectReason::DuplicateIdentity);
    assert_eq!(close, Some((1000, "the session has ended".into())));
    second.send(ping()).await;
    while !matches!(second.message().await, Resp::PongResp(_)) {}
    server.finish().await;
}
