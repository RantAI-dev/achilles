//! Every limit, from the outside.

use std::time::{Duration, Instant};

use crabkit_proto as pb;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::socket::{self, Client, frame_head};
use super::{Server, ping, v0};
use crate::shell::limits::ShellLimits;
use crate::tests::{ROOM, quiet_config, stats_until};

const BINARY: u8 = 2;

fn offer(size: usize) -> Req {
    Req::Offer(pb::SessionDescription {
        r#type: "offer".into(),
        sdp: "v".repeat(size),
        ..Default::default()
    })
}

#[tokio::test]
async fn a_message_over_a_limit_closes_its_connection_with_a_reason() {
    let limits = ShellLimits::default();
    let server = Server::start(|_| {}).await;
    let candidate = Req::Trickle(pb::TrickleRequest {
        candidate_init: "c".repeat(limits.candidate + 1),
        ..Default::default()
    });
    let ids = Req::Subscription(pb::UpdateSubscription {
        track_sids: vec!["TR_0123456789".into(); 5000],
        ..Default::default()
    });
    let update = |name: usize, metadata: usize, attribute: usize| {
        Req::UpdateMetadata(pb::UpdateParticipantMetadata {
            name: "n".repeat(name),
            metadata: "m".repeat(metadata),
            attributes: [("role".to_owned(), "v".repeat(attribute))].into(),
            ..Default::default()
        })
    };
    for (message, reason) in [
        (
            offer(limits.description + 1),
            "session description too large",
        ),
        (candidate, "ICE candidate too large"),
        (ids, "message too large"),
        (update(limits.name + 1, 0, 0), "name too long"),
        (update(0, limits.metadata + 1, 0), "metadata too large"),
        (update(0, 0, limits.attributes), "attributes too large"),
    ] {
        let (mut client, _) = server.join("rina").await;
        client.send(message).await;
        assert_eq!(client.closed().await, (1009, reason.to_owned()));
    }
    let (mut client, _) = server.join("rina").await;
    client.send_frame(BINARY, &[0xff, 0xff]).await;
    assert_eq!(client.closed().await, (1002, "malformed message".into()));
    server.finish().await;
}

/// The size in the header is enough: the client sends no more than that, and nobody waits for it.
#[tokio::test]
async fn a_frame_over_the_limit_is_refused_by_its_header() {
    let server = Server::start(|_| {}).await;
    let (mut client, _) = server.join("rina").await;
    let head = frame_head(BINARY, ShellLimits::default().frame() + 1);
    client.stream.write_all(&head).await.unwrap();
    let (code, reason) = client.closed().await;
    assert_eq!(
        (code, reason.as_str()),
        (1009, "message too large or malformed")
    );
    server.finish().await;
}

#[tokio::test]
async fn text_is_not_part_of_the_protocol() {
    let server = Server::start(|_| {}).await;
    let (mut client, _) = server.join("rina").await;
    client.send_text(r#"{"ping":1}"#).await;
    let (code, reason) = client.closed().await;
    assert_eq!(
        (code, reason.as_str()),
        (1003, "only binary messages are supported")
    );
    server.finish().await;
}

#[tokio::test]
async fn a_client_that_sends_too_many_messages_is_closed() {
    let server = Server::start(|config| {
        config.limits.messages_per_second = 1;
        config.limits.message_burst = 20;
    })
    .await;
    let (mut client, _) = server.join("rina").await;
    for _ in 0..15 {
        client.send(ping()).await;
    }
    for _ in 0..15 {
        while !matches!(client.message().await, Resp::PongResp(_)) {}
    }
    // Pings of the WebSocket count as well.
    for _ in 0..15 {
        client.send_frame(socket::PING, b"").await;
    }
    assert_eq!(client.closed().await, (1008, "too many messages".into()));
    server.finish().await;
}

/// The next message is answered, so the one before it was read, and passed over.
#[tokio::test]
async fn a_scenario_for_tests_is_not_played() {
    use pb::simulate_scenario::Scenario;
    let server = Server::start(|_| {}).await;
    let (mut client, _) = server.join("rina").await;
    client
        .send(Req::Simulate(pb::SimulateScenario {
            scenario: Some(Scenario::ServerLeave(true)),
        }))
        .await;
    client.send(ping()).await;
    loop {
        match client.message().await {
            Resp::PongResp(_) => break,
            Resp::Leave(_) => panic!("the scenario was played"),
            _ => {}
        }
    }
    server.finish().await;
}

#[tokio::test]
async fn a_connection_has_to_join_in_time() {
    let server = Server::start(|config| {
        // Longer than a loaded machine needs for a join.
        config.limits.accept_to_join = Duration::from_secs(4);
    })
    .await;
    // One says nothing, and one never comes to the end of its request.
    let mut silent = TcpStream::connect(server.address).await.unwrap();
    let mut slow = TcpStream::connect(server.address).await.unwrap();
    slow.write_all(b"GET /rtc HTTP/1.1\r\nHost: ")
        .await
        .unwrap();
    let (mut joined, _) = server.join("rina").await;
    for stream in [&mut silent, &mut slow] {
        let mut rest = Vec::new();
        let read = tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut rest));
        // Closed or reset: either way it is over.
        let _ = read.await.expect("the server ends it");
    }
    server
        .stats_until("only the joined one is left", |stats| {
            stats.connections == 1
        })
        .await;
    // Whoever has joined is no longer concerned.
    joined.send(ping()).await;
    while !matches!(joined.message().await, Resp::PongResp(_)) {}
    server.finish().await;
}

/// Fresh tokens of 10 KiB each are what the server writes here.
#[tokio::test]
async fn a_client_that_stops_reading_is_let_go() {
    let server = Server::start(|config| {
        config.limits.write_stall = Duration::from_millis(300);
    })
    .await;
    let path = v0(&server.token("rina"));
    let client = Client::open_narrow(server.address, &path).await.client();
    let mut round = 0_u64;
    while server.serving.stats().joined > 0 {
        round += 1;
        assert!(round < 20_000, "the server still writes");
        let request = pb::UpdateParticipantRequest {
            room: ROOM.into(),
            identity: "rina".into(),
            metadata: format!("{round:08000}"),
            ..Default::default()
        };
        // Once it is let go, the engine may know nobody by that name.
        let _ = server.engine.update_participant(request).await;
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    server
        .stats_until("its place is free", |stats| stats.connections == 0)
        .await;
    let nobody = |stats: &crate::HostStats| stats.sessions == 0;
    stats_until(&server.engine, "the engine has nobody left", nobody).await;
    drop(client);
    server.finish().await;
}

#[tokio::test]
async fn a_full_server_says_so_and_still_answers_health_checks() {
    let server = Server::start(|config| {
        config.limits.connections = 2;
        config.limits.spare_connections = 1;
    })
    .await;
    let (_first, _) = server.join("rina").await;
    let (second, _) = server.join("bayu").await;
    let path = v0(&server.token("sari"));
    let answer = server.open(&path).await.refused();
    assert_eq!(answer.status, 503);
    assert!(answer.head.contains("retry-after:"), "{answer:?}");
    let settled = |stats: super::ShellStats| stats.connections == 2;
    server.stats_until("the spare place is free", settled).await;
    assert_eq!(server.get("/healthz").await.status, 200);
    server.stats_until("the spare place is free", settled).await;

    // One in the spare place, and the next gets it.
    let mut spare = TcpStream::connect(server.address).await.unwrap();
    server
        .stats_until("the spare place is taken", |stats| stats.connections == 3)
        .await;
    assert_eq!(server.get("/healthz").await.status, 200);
    let mut rest = Vec::new();
    let _ = spare.read_to_end(&mut rest).await;
    assert!(rest.is_empty());
    server.stats_until("the spare place is free", settled).await;
    assert_eq!(server.serving.stats().refused, 0);

    drop(second);
    server
        .stats_until("there is a place again", |stats| stats.connections == 1)
        .await;
    server.join("sari").await;
    server.finish().await;
}

#[tokio::test]
async fn one_address_does_not_take_every_place() {
    let server = Server::start(|config| {
        config.limits.connections_per_address = 1;
        config.trusted_proxies = vec![achilles_core::ip_cidr::IpCidr::host([127, 0, 0, 1].into())];
    })
    .await;
    let open = |identity: &str, address: &'static str| {
        let path = v0(&server.token(identity));
        let server = &server;
        async move { Client::open(server.address, &path, &[("X-Forwarded-For", address)]).await }
    };
    let first = open("rina", "192.0.2.1").await.client();
    let answer = open("bayu", "192.0.2.1").await.refused();
    assert_eq!(answer.status, 429);
    let _other = open("sari", "192.0.2.2").await.client();
    drop(first);
    server
        .stats_until("the first is gone", |stats| stats.connections == 1)
        .await;
    let _again = open("bayu", "192.0.2.1").await.client();
    server.finish().await;
}

#[tokio::test]
async fn a_busy_engine_is_a_reason_to_come_back() {
    use crate::fault::Fault;
    let mut engine = quiet_config();
    // Longer than a loaded machine needs for the first join.
    engine.limits.command_wait = Duration::from_secs(3);
    let server = Server::with_engine(engine, |_| {}).await;
    let (mut client, _) = server.join("rina").await;
    client.fresh_token().await;
    let path = v0(&server.token("bayu"));

    // The call itself is given up as well, and the engine does nothing from now on.
    let _ = server
        .engine
        .fault(Fault::Stall(Duration::from_secs(10)))
        .await;
    client.send(ping()).await;
    let (answer, ready, closed) =
        tokio::join!(server.open(&path), server.get("/readyz"), client.closed());
    let answer = answer.refused();
    assert_eq!(
        (answer.status, answer.body.as_str()),
        (503, "the server is busy")
    );
    assert_eq!(ready.status, 503);
    assert_eq!(closed, (1013, "the server is busy".into()));

    let deadline = Instant::now() + Duration::from_secs(20);
    while server.get("/readyz").await.status != 200 {
        assert!(Instant::now() < deadline, "the engine never came back");
    }
    // Neither the join nor the session it closed is left.
    let nobody = |stats: &crate::HostStats| stats.sessions == 0;
    stats_until(&server.engine, "the engine has nobody left", nobody).await;
    server.finish().await;
}
