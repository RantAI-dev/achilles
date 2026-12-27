//! Who gets a place on a full server, and who keeps the one they have.

use std::time::Duration;

use crabkit_proto as pb;
use crabkit_rtc::JoinParams;
use pb::signal_response::Message as Resp;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use super::socket::{self, Client};
use super::{Server, ShellStats, admin, creates, ping, v0};
use crate::fault::Fault;
use crate::shell::ShellConfig;
use crate::tests::{ROOM, join_params, quiet_config};
use crate::{HostError, JoinCheck, JoinError};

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

/// Every step finds each connection taken by one that has not joined. Behind a proxy that is trusted
/// no address has a limit until a request names it.
#[tokio::test]
async fn a_joined_person_gets_a_place_before_a_connection_that_has_not_joined() {
    for proxied in [false, true] {
        let server = Server::start(|config| {
            small(config);
            config.limits.connections = 2;
            config.limits.spare_connections = 1;
            if proxied {
                let proxy = achilles_core::ip_cidr::IpCidr::host([127, 0, 0, 1].into());
                config.trusted_proxies = vec![proxy];
            }
        })
        .await;
        let client = [("X-Forwarded-For", "192.0.2.1")];
        let mut silent = Vec::new();
        // They are accepted in this order, and before whatever is asked next.
        let mut fill = async || {
            for _ in 0..3 {
                silent.push(connected(&server).await);
            }
        };
        fill().await;
        server.stats_until("every place is taken", full).await;

        let path = v0(&server.token("rina"));
        let validate = path.replacen('?', "/validate?", 1);
        let answer = socket::get(server.address, &validate, &client).await;
        assert_eq!(answer.status, 200, "{answer:?}");

        fill().await;
        let opened = Client::open(server.address, &path, &client).await;
        let mut rina = opened.client();
        let Resp::Join(join) = rina.message().await else {
            panic!("the answer to the join comes first")
        };

        fill().await;
        let resume = format!("{path}&reconnect=1&sid={}", join.participant.unwrap().sid);
        let opened = Client::open(server.address, &resume, &client).await;
        let mut again = opened.client();
        assert!(matches!(again.message().await, Resp::Reconnect(_)));

        fill().await;
        removes_rina(&server).await;
        assert_eq!(server.serving.stats().refused, 0);
        drop((rina, again, silent));
        server.finish().await;
    }
}

/// The engine is not asked, so the second join does not end the first one of the same person.
#[tokio::test]
async fn with_every_place_joined_the_next_join_changes_nothing_and_a_call_works() {
    let server = Server::start(small).await;
    let (mut rina, _) = server.join("rina").await;
    for identity in ["bayu", "rina"] {
        let path = v0(&server.token(identity));
        assert_eq!(server.open(&path).await.refused().status, 503);
        let validate = path.replacen('?', "/validate?", 1);
        assert_eq!(server.get(&validate).await.status, 503);
        is_served(&mut rina).await;
    }
    let room = json!({ "room": ROOM });
    let list = server.call("ListParticipants", admin(ROOM), &room).await;
    assert_eq!(list.status, 200, "{list:?}");
    assert_eq!(list.json()["participants"].as_array().unwrap().len(), 1);
    drop(rina);
    server.finish().await;
}

/// The connection of the first is still open, for the client to read why it was closed.
#[tokio::test]
async fn somebody_who_has_left_counts_for_nobody() {
    let server = Server::start(small).await;
    let (mut rina, _) = server.join("rina").await;
    removes_rina(&server).await;
    rina.end().await;
    let (mut bayu, _) = server.join("bayu").await;
    is_served(&mut bayu).await;
    drop((rina, bayu));
    server.finish().await;
}

/// A client that does not read its answer keeps the connection, and that is all it keeps. The first
/// is refused with a status, because the room is full, and the second over the WebSocket.
#[tokio::test]
async fn a_refused_join_gives_its_place_back() {
    let server = Server::start(small).await;
    let shell = &server.serving.shell;
    let check = || JoinCheck {
        issued_at: server.now(),
        participant_sid: None,
    };
    let taken = pb::CreateRoomRequest {
        name: "standup".into(),
        max_participants: 1,
        ..Default::default()
    };
    server.engine.create_room(taken).await.unwrap();
    let guest = join_params("standup", "guest");
    let _guest = server.engine.join(guest).await.unwrap();

    let place = server.serving.doors.enter([192, 0, 2, 1].into()).unwrap();
    let resumes = JoinParams {
        reconnect: true,
        ..join_params(ROOM, "bayu")
    };
    let full_room = join_params("standup", "bayu");
    for (refused, next) in [(full_room, "rina"), (resumes, "sari")] {
        let resumes = refused.reconnect;
        // Each one is a further try on the same connection.
        place.join().unwrap();
        let path = v0(&server.token(next));
        assert_eq!(server.open(&path).await.refused().status, 503);
        let answer = shell.join(&place, refused, check()).await;
        match answer {
            Err(HostError::Join(JoinError::MaxParticipants)) => assert!(!resumes),
            Err(HostError::Join(JoinError::StateMismatch(_))) => assert!(resumes),
            other => panic!("{other:?}"),
        }
        let (mut client, _) = server.join(next).await;
        is_served(&mut client).await;
        drop(client);
        server
            .stats_until("there is a place again", |stats| stats.joined == 0)
            .await;
    }
    // Whoever gets in after all counts again.
    place.join().unwrap();
    let joined = shell.join(&place, join_params(ROOM, "bayu"), check()).await;
    assert!(joined.is_ok(), "{joined:?}");
    let path = v0(&server.token("rina"));
    assert_eq!(server.open(&path).await.refused().status, 503);
    drop(place);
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
