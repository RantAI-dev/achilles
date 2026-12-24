//! The server API: who may call it, how much it takes, and that it answers when it is needed most.

use std::time::Duration;

use achilles_media_token::{Validity, VideoGrant};
use serde_json::{Value, json};

use super::api::failed;
use super::socket::{self, answered};
use super::{Server, admin, creates, grants, key, v0};
use crate::fault::Fault;
use crate::tests::{ROOM, quiet_config};

const JSON: &str = "application/json";

fn path(method: &str) -> String {
    format!("/twirp/livekit.RoomService/{method}")
}

/// The right to record, which opens no method here.
fn records() -> VideoGrant {
    VideoGrant {
        room_record: true,
        ..Default::default()
    }
}

fn lists() -> VideoGrant {
    VideoGrant {
        room_list: true,
        ..Default::default()
    }
}

/// Every method with the one right that opens it.
fn methods() -> [(&'static str, VideoGrant); 9] {
    [
        ("CreateRoom", creates()),
        ("DeleteRoom", creates()),
        ("ListRooms", lists()),
        ("ListParticipants", admin(ROOM)),
        ("GetParticipant", admin(ROOM)),
        ("RemoveParticipant", admin(ROOM)),
        ("MutePublishedTrack", admin(ROOM)),
        ("UpdateParticipant", admin(ROOM)),
        ("SendData", admin(ROOM)),
    ]
}

/// The request never arrives here. The answer comes all the same, so nobody waited for it.
#[tokio::test]
async fn a_caller_without_the_right_is_refused_before_the_request_is_read() {
    let server = Server::start(|_| {}).await;
    let ask = async |path: &str, headers: &[(&str, &str)]| {
        answered(socket::post_a_part(server.address, path, headers, 100, b"{").await).await
    };
    let every_right = VideoGrant {
        room_create: true,
        room_list: true,
        room_record: true,
        ..admin(ROOM)
    };
    let joins = VideoGrant {
        room_join: true,
        ..every_right.clone()
    };
    let nameless = VideoGrant {
        room: String::new(),
        ..every_right.clone()
    };
    for (method, right) in methods() {
        let path = path(method);
        let mut others = vec![VideoGrant::default(), records(), joins.clone()];
        others.extend(
            [creates(), lists(), admin(ROOM)]
                .into_iter()
                .filter(|other| *other != right),
        );
        if right.room_admin {
            others.push(nameless.clone());
        }
        for other in others {
            let bearer = format!("Bearer {}", server.api_token(other));
            let headers = [("Content-Type", JSON), ("Authorization", bearer.as_str())];
            failed(&ask(&path, &headers).await, 401, "unauthenticated");
        }

        let token = server.api_token(every_right.clone());
        let expired = Validity {
            not_before: server.now() - 100,
            expires_at: server.now() - 40,
        };
        let expired = key().sign(grants("rina"), expired).unwrap();
        let mut changed = token.clone();
        changed.pop();
        for authorization in [
            None,
            Some(token.clone()),
            Some(format!("Basic {token}")),
            Some(format!("Bearer {expired}")),
            Some(format!("Bearer {changed}")),
        ] {
            let mut headers = vec![("Content-Type", JSON)];
            headers.extend(authorization.iter().map(|v| ("Authorization", v.as_str())));
            failed(&ask(&path, &headers).await, 401, "unauthenticated");
        }
        // The address of a request ends up in logs, so a token in it does not count.
        let path = format!("{path}?access_token={token}");
        failed(
            &ask(&path, &[("Content-Type", JSON)]).await,
            401,
            "unauthenticated",
        );
    }
    server.finish().await;
}

#[tokio::test]
async fn the_right_for_a_method_opens_it_for_the_room_of_the_token_only() {
    let server = Server::start(|_| {}).await;
    let (_rina, _) = server.join("rina").await;
    for (method, right) in methods() {
        let body = json!({ "room": ROOM, "name": "standup", "identity": "nobody" });
        let answer = server.call(method, right.clone(), &body).await;
        assert_ne!(answer.status, 401, "{method}: {answer:?}");
        if right.room_admin {
            let body = json!({ "room": "standup", "identity": "nobody" });
            let answer = server.call(method, right, &body).await;
            failed(&answer, 401, "unauthenticated");
            let none = server.call(method, admin(ROOM), &json!({})).await;
            failed(&none, 401, "unauthenticated");
            // Neither names a room, and that is no match.
            for body in [json!({}), json!({ "room": "", "identity": "nobody" })] {
                let nameless = server.call(method, admin(""), &body).await;
                failed(&nameless, 401, "unauthenticated");
            }
        }
        // `DeleteRoom` has closed it.
        server.put_forward(2);
        server.join("rina").await;
    }
    server.finish().await;
}

#[tokio::test]
async fn a_token_for_the_api_does_not_let_anybody_join() {
    let server = Server::start(|_| {}).await;
    for grant in [creates(), lists(), admin(ROOM)] {
        let token = server.api_token(grant);
        let answer = server.open(&v0(&token)).await.refused();
        assert_eq!(answer.status, 401, "{answer:?}");
    }
    server.finish().await;
}

/// Our API server takes a 404 for a recording that has ended, so an unknown method is no 404.
#[tokio::test]
async fn a_method_that_is_not_here_is_unimplemented() {
    let server = Server::start(|_| {}).await;
    let bearer = format!("Bearer {}", server.api_token(records()));
    let headers = [("Content-Type", JSON), ("Authorization", bearer.as_str())];
    for path in [
        "/twirp/livekit.Egress/StartRoomCompositeEgress",
        "/twirp/livekit.Egress/ListEgress",
        "/twirp/livekit.Egress/StopEgress",
        "/twirp/livekit.RoomService/UpdateRoomMetadata",
        "/twirp/livekit.RoomService/createroom",
        "/twirp/livekit.RoomService/CreateRoom/",
        "/twirp/other",
        "/twirp/",
        "/twirp",
        "/livekit.RoomService/CreateRoom",
        "/",
        "/rtc",
        "/healthz",
    ] {
        let answer = socket::post(server.address, path, &headers, b"{}").await;
        failed(&answer, 501, "unimplemented");
        let nobody = socket::post(server.address, path, &headers[..1], b"{}").await;
        failed(&nobody, 401, "unauthenticated");
    }
    // Only a POST is a call, and nothing under this path is a 404.
    for path in ["/twirp", "/twirp/", "/twirp/other", &path("CreateRoom")] {
        let answer = socket::get(server.address, path, &headers).await;
        failed(&answer, 501, "unimplemented");
    }
    assert_eq!(server.get("/elsewhere").await.status, 404);
    let joins = VideoGrant {
        room_join: true,
        ..admin(ROOM)
    };
    let answer = server.call("UpdateRoomMetadata", joins, &json!({})).await;
    failed(&answer, 401, "unauthenticated");
    // What is missing here comes before what is wrong with the rest, such as the empty name.
    for (name, part) in [
        (ROOM, json!({ "egress": {} })),
        (ROOM, json!({ "agents": [{}] })),
        ("", json!({ "egress": {} })),
    ] {
        let mut request = json!({ "name": name });
        request
            .as_object_mut()
            .unwrap()
            .extend(part.as_object().unwrap().clone());
        let answer = server.call("CreateRoom", creates(), &request).await;
        failed(&answer, 501, "unimplemented");
    }
    let rooms = server.engine.list_rooms(Vec::new()).await.unwrap();
    assert!(rooms.is_empty(), "nothing was opened without it");
    server.finish().await;
}

#[tokio::test]
async fn every_part_of_a_request_has_its_limit() {
    let server = Server::start(|_| {}).await;
    let (_rina, _) = server.join("rina").await;
    let limits = server.serving.shell.config.limits.clone();
    let long = |length: usize| "a".repeat(length);
    let person = |part: &str, value: Value| {
        let mut request = json!({ "room": ROOM, "identity": "rina" });
        request[part] = value;
        request
    };
    // 4 letters of base64 are 3 bytes.
    let data = |bytes: usize| json!(long(bytes.div_ceil(3) * 4));
    let many: Vec<String> = (0..1025).map(|number| number.to_string()).collect();
    for (method, grant, body) in [
        ("CreateRoom", creates(), json!({ "name": "" })),
        ("CreateRoom", creates(), json!({ "name": long(257) })),
        (
            "CreateRoom",
            creates(),
            json!({ "name": "standup", "metadata": long(limits.metadata + 1) }),
        ),
        ("DeleteRoom", creates(), json!({})),
        ("DeleteRoom", creates(), json!({ "room": long(257) })),
        ("ListRooms", lists(), json!({ "names": many })),
        (
            "GetParticipant",
            admin(ROOM),
            person("identity", json!(long(257))),
        ),
        (
            "RemoveParticipant",
            admin(ROOM),
            person("identity", json!("")),
        ),
        (
            "MutePublishedTrack",
            admin(ROOM),
            person("identity", json!(long(257))),
        ),
        (
            "UpdateParticipant",
            admin(ROOM),
            person("name", json!(long(limits.name + 1))),
        ),
        (
            "UpdateParticipant",
            admin(ROOM),
            person("metadata", json!(long(limits.metadata + 1))),
        ),
        (
            "UpdateParticipant",
            admin(ROOM),
            person("attributes", json!({ "role": long(limits.attributes) })),
        ),
        (
            "SendData",
            admin(ROOM),
            person("data", data(limits.send_data + 1)),
        ),
        (
            "SendData",
            admin(ROOM),
            person("destinationIdentities", json!(many)),
        ),
        (
            "SendData",
            admin(ROOM),
            person("destinationSids", json!(many)),
        ),
        ("SendData", admin(ROOM), person("topic", json!(long(257)))),
        ("SendData", admin(ROOM), person("nonce", json!("aGVsbG8="))),
    ] {
        let answer = server.call(method, grant, &body).await;
        failed(&answer, 400, "invalid_argument");
    }
    let most = person("data", data(limits.send_data - 2));
    let answer = server.call("SendData", admin(ROOM), &most).await;
    assert_eq!(answer.status, 200, "{answer:?}");
    for form in ["text/plain", "application/jsonp"] {
        let bearer = format!("Bearer {}", server.api_token(creates()));
        let answer = server.post("CreateRoom", Some(&bearer), form, "{}").await;
        failed(&answer, 400, "malformed");
    }
    let broken = server.call("CreateRoom", creates(), &json!([])).await;
    failed(&broken, 400, "malformed");
    server.finish().await;
}

/// More is promised than is sent. The answer comes when the limit is passed, not at the end.
#[tokio::test]
async fn reading_a_request_stops_at_the_limit() {
    let server = Server::start(|config| config.limits.api_request = 1000).await;
    let bearer = format!("Bearer {}", server.api_token(creates()));
    let headers = [("Content-Type", JSON), ("Authorization", bearer.as_str())];
    let path = path("CreateRoom");
    let length = 10 << 20;
    let stream = socket::post_a_part(server.address, &path, &headers, length, &[b' '; 1001]).await;
    failed(&answered(stream).await, 400, "invalid_argument");
    server.finish().await;
}

#[tokio::test]
async fn a_request_has_to_arrive_in_time() {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let server = Server::start(|config| {
        config.limits.accept_to_join = Duration::from_millis(500);
    })
    .await;
    let bearer = format!("Bearer {}", server.api_token(creates()));
    let headers = [("Content-Type", JSON), ("Authorization", bearer.as_str())];
    let (path, body) = (path("CreateRoom"), br#"{"name":"standup"}"#);
    let (first, last) = body.split_at(body.len() - 1);
    let mut stream = socket::post_a_part(server.address, &path, &headers, body.len(), first).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let _ = stream.write_all(last).await;
    let mut rest = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut rest));
    let _ = read.await.expect("the server ends it");
    assert!(!rest.starts_with(b"HTTP/1.1 200"));
    let rooms = server.engine.list_rooms(Vec::new()).await.unwrap();
    assert!(rooms.is_empty(), "a request that came too late did nothing");
    server.finish().await;
}

#[tokio::test]
async fn a_host_removes_somebody_from_a_full_server() {
    let server = Server::start(|config| {
        config.limits.connections = 2;
        config.limits.spare_connections = 1;
    })
    .await;
    let (mut rina, _) = server.join("rina").await;
    let (_bayu, _) = server.join("bayu").await;
    let sari = v0(&server.token("sari"));
    assert_eq!(server.open(&sari).await.refused().status, 503);
    let settled = |stats: super::ShellStats| stats.connections == 2;
    server.stats_until("the spare place is free", settled).await;

    let somebody = json!({ "room": ROOM, "identity": "rina" });
    let answer = server
        .call("RemoveParticipant", admin(ROOM), &somebody)
        .await;
    assert_eq!(answer.status, 200, "{answer:?}");
    // The place it took is free again as soon as it is answered.
    assert!(answer.head.contains("connection: close"), "{answer:?}");
    rina.end().await;
    let bayu_only = |stats: super::ShellStats| stats.connections <= 1;
    server.stats_until("there is a place", bayu_only).await;
    server.open(&sari).await.client();
    server.finish().await;
}

#[tokio::test]
async fn a_call_the_engine_has_no_time_for_is_unavailable_and_not_done_later() {
    let mut engine = quiet_config();
    // Longer than a loaded machine needs for a command.
    engine.limits.command_wait = Duration::from_secs(3);
    let server = Server::with_engine(engine, |_| {}).await;
    // The call itself is given up as well, and the engine does nothing from now on.
    let _ = server
        .engine
        .fault(Fault::Stall(Duration::from_secs(10)))
        .await;
    let room = json!({ "name": ROOM });
    let answer = server.call("CreateRoom", creates(), &room).await;
    failed(&answer, 503, "unavailable");
    assert!(answer.head.contains("retry-after: "), "{answer:?}");
    let ready = async { while server.get("/readyz").await.status != 200 {} };
    let ready = tokio::time::timeout(Duration::from_secs(20), ready);
    ready.await.expect("the engine comes back");
    let rooms = server.engine.list_rooms(Vec::new()).await.unwrap();
    assert!(rooms.is_empty());
    server.finish().await;
}
