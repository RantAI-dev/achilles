//! Who gets in, and how: the two forms of the join, the checks, a resume.

use std::collections::HashMap;
use std::time::Duration;

use achilles_media_token::{Keys, Validity};
use axum::http::HeaderMap;
use base64ct::{Base64UrlUnpadded, Encoding};
use crabkit_proto as pb;
use pb::signal_response::Message as Resp;

use super::socket::{self, Client};
use super::{Server, grants, join_request, key, ping, v0, v1};
use crate::HostError;
use crate::shell::limits::ShellLimits;
use crate::shell::request::{Request, Version};
use crate::tests::{ROOM, listener, ufrag_of};

#[tokio::test]
async fn both_forms_of_the_join_get_the_answer_first_and_then_a_fresh_token() {
    let server = Server::start(|_| {}).await;
    let paths = [
        ("rina", v0(&server.token("rina"))),
        ("bayu", v1(&server.token("bayu"), &join_request())),
    ];
    let mut clients = Vec::new();
    for (identity, path) in paths {
        let mut client = server.open(&path).await.client();
        let Resp::Join(join) = client.message().await else {
            panic!("the answer to the join comes first")
        };
        let me = join.participant.unwrap();
        assert_eq!(
            (me.identity.as_str(), me.name.as_str()),
            (identity, "Rina Hartono")
        );
        assert_eq!(join.room.unwrap().name, ROOM);
        client.fresh_token().await;
        // Both ways to ask whether the server is there.
        client.send(ping()).await;
        while !matches!(client.message().await, Resp::PongResp(pong) if pong.last_ping_timestamp == 7)
        {
        }
        client.send_frame(socket::PING, b"there?").await;
        while client.frame().await != socket::Frame::Pong(b"there?".to_vec()) {}
        clients.push(client);
    }
    assert_eq!(server.serving.stats().joined, 2);
    drop(clients);
    server.finish().await;
}

#[tokio::test]
async fn an_offer_in_the_join_request_is_answered() {
    let server = Server::start(|_| {}).await;
    let (_rtc, _pending, offer) = listener(std::time::Instant::now());
    let pb::signal_request::Message::Offer(offer) = offer else {
        panic!("an offer")
    };
    let request = pb::JoinRequest {
        publisher_offer: Some(offer),
        ..join_request()
    };
    let path = v1(&server.token("rina"), &request);
    let mut client = server.open(&path).await.client();
    assert!(matches!(client.message().await, Resp::Join(_)));
    let answer = loop {
        if let Resp::Answer(answer) = client.message().await {
            break answer;
        }
    };
    assert!(!ufrag_of(&answer.sdp).is_empty());
    server.finish().await;
}

#[tokio::test]
async fn the_token_may_come_in_the_header() {
    let server = Server::start(|_| {}).await;
    let bearer = format!("Bearer {}", server.token("rina"));
    let headers = [("Authorization", bearer.as_str())];
    let answer = socket::get(server.address, "/rtc/validate", &headers).await;
    assert_eq!((answer.status, answer.body.as_str()), (200, "success"));
    let opened = Client::open(server.address, "/rtc?protocol=16", &headers).await;
    assert!(matches!(opened.client().message().await, Resp::Join(_)));
    server.finish().await;
}

#[tokio::test]
async fn validate_answers_without_joining() {
    let server = Server::start(|_| {}).await;
    let old = v0(&server.token("rina")).replace("/rtc?", "/rtc/validate?");
    let new = v1(&server.token("rina"), &join_request()).replace("/v1?", "/v1/validate?");
    for path in [old, new] {
        let answer = server.get(&path).await;
        assert_eq!((answer.status, answer.body.as_str()), (200, "success"));
        assert!(answer.head.contains("cache-control: no-store"));
    }
    let engine = server.engine.stats().await.unwrap().engine;
    assert_eq!((engine.participants, engine.rooms), (0, 0));
    server.finish().await;
}

/// The web app and the server may have different addresses.
#[tokio::test]
async fn a_page_of_any_origin_reads_the_answer_of_validate() {
    let server = Server::start(|_| {}).await;
    let origin = ("Origin", "https://meet.example.com");
    let old = v0(&server.token("rina"));
    let new = v1(&server.token("rina"), &join_request());
    for (path, status) in [
        (old.as_str(), 200),
        (new.as_str(), 200),
        ("/rtc?access_token=nonsense", 401),
        ("/rtc/v1?access_token=nonsense", 401),
    ] {
        let path = path.replacen('?', "/validate?", 1);
        let answer = socket::get(server.address, &path, &[origin]).await;
        assert_eq!(answer.status, status, "{answer:?}");
        let head = answer.head;
        assert!(
            head.contains("access-control-allow-origin: *\r\n"),
            "{head}"
        );
        assert!(
            head.contains("access-control-expose-headers: *\r\n"),
            "{head}"
        );
        assert!(!head.contains("access-control-allow-credentials"), "{head}");

        let asks = [
            origin,
            ("Access-Control-Request-Method", "GET"),
            ("Access-Control-Request-Headers", "authorization"),
        ];
        let answer = socket::ask(server.address, "OPTIONS", &path, &asks).await;
        assert_eq!(answer.status, 204, "{answer:?}");
        for allowed in [
            "access-control-allow-origin: *\r\n",
            "access-control-allow-methods: get, head\r\n",
            "access-control-allow-headers: *, authorization\r\n",
            "access-control-max-age: 86400\r\n",
        ] {
            assert!(answer.head.contains(allowed), "{answer:?}");
        }
    }
    // The server API is for servers.
    for method in ["OPTIONS", "POST"] {
        let path = "/twirp/livekit.RoomService/ListRooms";
        let answer = socket::ask(server.address, method, path, &[origin]).await;
        assert!(!answer.head.contains("access-control"), "{answer:?}");
    }
    server.finish().await;
}

/// 400 and never 404: the client takes 404 for a server without this route.
#[tokio::test]
async fn a_request_that_cannot_be_read_is_a_bad_request() {
    let server = Server::start(|_| {}).await;
    let token = server.token("rina");
    for path in [
        format!("/rtc/v1?access_token={token}"),
        format!("/rtc/v1?access_token={token}&join_request=%25%25"),
        format!("/rtc/v1?access_token={token}&join_request=AAAA"),
        // Attributes that are no JSON.
        format!("{}&attributes=AAAA", v0(&token)),
    ] {
        assert_eq!(server.open(&path).await.refused().status, 400, "{path}");
        let validate = path.replacen('?', "/validate?", 1);
        assert_eq!(server.get(&validate).await.status, 400, "{validate}");
    }
    // A good token on a request that is no WebSocket.
    assert_eq!(server.get(&v0(&token)).await.status, 400);
    server.finish().await;
}

/// Metadata of its own needs a right that our tokens do not give.
#[tokio::test]
async fn a_client_brings_its_own_details_only_with_the_right_to() {
    let server = Server::start(|_| {}).await;
    let request = pb::JoinRequest {
        metadata: "mine".into(),
        ..join_request()
    };
    let path = v1(&server.token("rina"), &request);
    assert_eq!(server.open(&path).await.refused().status, 401);

    let mut grants = grants("rina");
    grants.video.as_mut().unwrap().can_update_own_metadata = Some(true);
    let token = key().sign(grants, valid(&server)).unwrap();
    let mut client = server.open(&v1(&token, &request)).await.client();
    let Resp::Join(join) = client.message().await else {
        panic!("the answer to the join comes first")
    };
    assert_eq!(join.participant.unwrap().metadata, "mine");
    server.finish().await;
}

/// What `validate` says to a client that brings these attributes, in both forms of the join.
async fn asked_with(server: &Server, token: &str, attributes: &[(&str, &str)]) -> u16 {
    let own = attributes.iter();
    let own = own.map(|(key, value)| ((*key).to_owned(), (*value).to_owned()));
    let json = serde_json::to_vec(&own.clone().collect::<HashMap<_, _>>()).unwrap();
    let old = format!(
        "{}&attributes={}",
        v0(token),
        Base64UrlUnpadded::encode_string(&json)
    );
    let request = pb::JoinRequest {
        participant_attributes: own.collect(),
        ..join_request()
    };
    let mut statuses = Vec::new();
    for path in [old, v1(token, &request)] {
        let validate = path.replacen('?', "/validate?", 1);
        statuses.push(server.get(&validate).await.status);
    }
    assert_eq!(statuses[0], statuses[1], "both forms of the join");
    statuses[0]
}

/// A token may bring one. The client may not, and it takes none away.
#[tokio::test]
async fn a_client_joins_with_no_attribute_that_is_kept_for_servers() {
    let server = Server::start(|_| {}).await;
    let mut grants = grants("rina");
    grants.video.as_mut().unwrap().can_update_own_metadata = Some(true);
    grants.attributes = [("lk.rtc.one".to_owned(), "a".to_owned())].into();
    let token = key().sign(grants, valid(&server)).unwrap();
    let status = async |own: &[(&str, &str)]| asked_with(&server, &token, own).await;
    assert_eq!(status(&[("two", "b"), ("lk.two", "b")]).await, 200);
    assert_eq!(status(&[("two", "b"), ("lk.rtc.two", "b")]).await, 401);
    assert_eq!(status(&[("lk.rtc.one", "")]).await, 401);
    server.finish().await;
}

/// Those of the token and those of the client are each within the limit.
#[tokio::test]
async fn the_attributes_of_the_token_and_of_the_client_have_one_limit_together() {
    let server = Server::start(|_| {}).await;
    let most = ShellLimits::default().attributes - "one".len();
    let mut grants = grants("rina");
    grants.video.as_mut().unwrap().can_update_own_metadata = Some(true);
    grants.attributes = [("one".to_owned(), "a".repeat(most))].into();
    let token = key().sign(grants, valid(&server)).unwrap();
    let status = async |own: &[(&str, &str)]| asked_with(&server, &token, own).await;
    assert_eq!(status(&[]).await, 200);
    assert_eq!(status(&[("two", "b")]).await, 400);
    // What goes away makes room, and what is replaced counts once.
    assert_eq!(status(&[("one", ""), ("two", "b")]).await, 200);
    assert_eq!(status(&[("one", "b")]).await, 200);
    // Those of the client have to fit alone too, also when nothing is left of them.
    let long = "l".repeat(ShellLimits::default().attributes + 1);
    assert_eq!(status(&[(&long, "")]).await, 400);
    server.finish().await;
}

fn valid(server: &Server) -> Validity {
    Validity {
        not_before: server.now(),
        expires_at: server.now() + 60,
    }
}

#[tokio::test]
async fn a_full_room_is_a_reason_to_come_back_later() {
    let server = Server::start(|_| {}).await;
    let room = pb::CreateRoomRequest {
        name: ROOM.into(),
        max_participants: 1,
        ..Default::default()
    };
    server.engine.create_room(room).await.unwrap();
    let (_client, _) = server.join("rina").await;
    let path = v0(&server.token("bayu"));
    let answer = server.open(&path).await.refused();
    assert_eq!(answer.status, 503);
    assert!(answer.head.contains("retry-after: 2"), "{answer:?}");
    assert_eq!(answer.body, "room has exceeded its max participants");
    server.finish().await;
}

#[tokio::test]
async fn a_resume_goes_on_with_the_same_participant() {
    let server = Server::start(|_| {}).await;
    let (mut old, join) = server.join("rina").await;
    let sid = join.participant.unwrap().sid;
    let path = format!("{}&reconnect=1&sid={sid}", v0(&server.token("rina")));
    let mut new = server.open(&path).await.client();
    assert!(matches!(new.message().await, Resp::Reconnect(_)));
    new.fresh_token().await;
    // The connection it had is over, and its end does not end the new one.
    assert_eq!(old.closed().await.0, 1000);
    new.send(ping()).await;
    while !matches!(new.message().await, Resp::PongResp(_)) {}
    let stats = server.engine.stats().await.unwrap();
    assert_eq!((stats.engine.participants, stats.sessions), (1, 1));

    // The newer form says it in the join request.
    let request = pb::JoinRequest {
        reconnect: true,
        participant_sid: sid,
        ..join_request()
    };
    let path = v1(&server.token("rina"), &request);
    let mut newest = server.open(&path).await.client();
    assert!(matches!(newest.message().await, Resp::Reconnect(_)));
    server.finish().await;
}

/// Both forms, as for a join.
#[tokio::test]
async fn a_client_resumes_with_no_attribute_that_is_kept_for_servers() {
    let server = Server::start(|_| {}).await;
    let mut grants = grants("rina");
    grants.video.as_mut().unwrap().can_update_own_metadata = Some(true);
    let token = key().sign(grants, valid(&server)).unwrap();
    let mut client = server.open(&v0(&token)).await.client();
    let Resp::Join(join) = client.message().await else {
        panic!("the answer to the join comes first")
    };
    let sid = join.participant.unwrap().sid;
    // Without a connection and without media her session would end.
    let mut clients = vec![client];
    for (name, resumes) in [("lk.rtc.two", false), ("lk.two", true)] {
        let own = HashMap::from([(name.to_owned(), "b".to_owned())]);
        let json = Base64UrlUnpadded::encode_string(&serde_json::to_vec(&own).unwrap());
        let old = format!("{}&reconnect=1&sid={sid}&attributes={json}", v0(&token));
        let request = pb::JoinRequest {
            reconnect: true,
            participant_sid: sid.clone(),
            participant_attributes: own,
            ..join_request()
        };
        for path in [old, v1(&token, &request)] {
            let opened = server.open(&path).await;
            if resumes {
                let mut client = opened.client();
                let answer = client.message().await;
                assert!(matches!(answer, Resp::Reconnect(_)), "{name}: {answer:?}");
                clients.push(client);
            } else {
                assert_eq!(opened.refused().status, 401, "{name}");
            }
        }
    }
    server.finish().await;
}

/// The client reads this from the WebSocket only, and then joins anew.
#[tokio::test]
async fn a_resume_that_is_not_possible_asks_for_a_new_join() {
    let server = Server::start(|_| {}).await;
    let (_client, _) = server.join("rina").await;
    for (identity, sid) in [("bayu", "PA_gone"), ("rina", "PA_somebody")] {
        let path = format!("{}&reconnect=1&sid={sid}", v0(&server.token(identity)));
        let mut client = server.open(&path).await.client();
        let Resp::Leave(leave) = client.message().await else {
            panic!("a leave")
        };
        assert_eq!(leave.action(), pb::leave_request::Action::Reconnect);
        assert_eq!(leave.reason(), pb::DisconnectReason::StateMismatch);
        assert_eq!(client.closed().await.0, 1000);
    }
    let missing = server
        .engine
        .get_participant(ROOM.into(), "bayu".into())
        .await;
    assert!(matches!(missing, Err(HostError::Api(_))));
    server.finish().await;
}

/// The older form subscribes when nothing is said. The newer one takes a missing setting for `false`,
/// as LiveKit does (`pkg/service/rtcservice.go`, `GetConnectionSettings().GetAutoSubscribe()`).
#[test]
fn a_join_without_connection_settings_subscribes_to_nothing_as_in_livekit() {
    let now = 1_766_570_400;
    let validity = Validity {
        not_before: now,
        expires_at: now + 60,
    };
    let token = key().sign(grants("rina"), validity).unwrap();
    let silent = pb::JoinRequest {
        connection_settings: None,
        ..join_request()
    };
    for (version, path, subscribes) in [
        (Version::RtcV1, v1(&token, &silent), false),
        (Version::RtcV1, v1(&token, &join_request()), true),
        (Version::Rtc, format!("/rtc?access_token={token}"), true),
    ] {
        let (_, query) = path.split_once('?').unwrap();
        let request = Request {
            version,
            headers: &HeaderMap::new(),
            query,
        };
        let minutes = Duration::from_secs(300);
        let arrival = request.read(&Keys::from(key()), &ShellLimits::default(), minutes, now);
        assert_eq!(arrival.unwrap().params.auto_subscribe, subscribes);
    }
}

/// The engine reports what it knows of a client to the room and to webhooks.
#[test]
fn the_address_of_a_client_is_not_passed_on() {
    let now = 1_766_570_400;
    let validity = Validity {
        not_before: now,
        expires_at: now + 60,
    };
    let token = key().sign(grants("rina"), validity).unwrap();
    let wanted = pb::JoinRequest {
        client_info: Some(pb::ClientInfo {
            address: "192.0.2.1".into(),
            browser: "Firefox".into(),
            ..Default::default()
        }),
        ..join_request()
    };
    let path = v1(&token, &wanted);
    let (_, query) = path.split_once('?').unwrap();
    let request = Request {
        version: Version::RtcV1,
        headers: &HeaderMap::new(),
        query,
    };
    let keys = Keys::from(key());
    let minutes = Duration::from_secs(300);
    let arrival = request.read(&keys, &ShellLimits::default(), minutes, now);
    let arrival = arrival.unwrap();
    let client = arrival.params.client;
    assert_eq!(
        (client.browser.as_str(), client.address.as_str()),
        ("Firefox", "")
    );
}
