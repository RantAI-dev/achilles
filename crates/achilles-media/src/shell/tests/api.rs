//! The server API: what each call does, and what its answer looks like.
//!
//! The bodies are those our API server sends (`achilles-meetings`, `src/livekit/`).

use std::time::{Duration, Instant};

use achilles_media_token::Validity;
use crabkit_proto as pb;
use crabkit_proto::Message as _;
use pb::signal_request::Message as Req;
use pb::signal_response::Message as Resp;
use serde_json::{Value, json};

use super::socket::Answer;
use super::{Server, admin, creates, grants, key, read_token, v0};
use crate::tests::client::{Client as Caller, Wire};
use crate::tests::{ROOM, listening_config};

const PROTOBUF: &str = "application/protobuf";

/// The answer when a call did what it was asked.
#[track_caller]
fn done(answer: &Answer) -> Value {
    assert_eq!(answer.status, 200, "{answer:?}");
    assert!(
        answer.head.contains("content-type: application/json\r\n"),
        "{answer:?}"
    );
    answer.json()
}

#[track_caller]
pub(super) fn failed(answer: &Answer, status: u16, code: &str) {
    assert_eq!(answer.status, status, "{answer:?}");
    let body = answer.json();
    assert_eq!(body["code"], code, "{answer:?}");
    assert!(
        body["msg"].as_str().is_some_and(|msg| !msg.is_empty()),
        "{answer:?}"
    );
}

fn the_room() -> Value {
    json!({
        "name": ROOM,
        "emptyTimeout": 60,
        "departureTimeout": 20,
        "maxParticipants": 100,
    })
}

#[tokio::test]
async fn a_room_is_opened_once_and_closed_once() {
    let server = Server::start(|_| {}).await;
    let room = done(&server.call("CreateRoom", creates(), &the_room()).await);
    assert_eq!(room["name"], ROOM);
    assert_eq!(room["empty_timeout"], 60);
    assert_eq!(room["departure_timeout"], 20);
    assert_eq!(room["max_participants"], 100);
    assert_eq!(room["num_participants"], 0, "empty fields are written");
    assert_eq!(room["turn_password"], "", "and nobody gets a password");
    let created: i64 = room["creation_time"].as_str().unwrap().parse().unwrap();
    assert!((server.now() - created).abs() < 60);

    // Asked twice, there is still one room, and what is named again changes.
    let bigger = json!({ "name": ROOM, "max_participants": "200" });
    let again = done(&server.call("CreateRoom", creates(), &bigger).await);
    assert_eq!(again["sid"], room["sid"]);
    assert_eq!(again["max_participants"], 200);
    assert_eq!(again["empty_timeout"], 60);

    let lists = || achilles_media_token::VideoGrant {
        room_list: true,
        ..Default::default()
    };
    done(
        &server
            .call("CreateRoom", creates(), &json!({ "name": "standup" }))
            .await,
    );
    let all = done(&server.call("ListRooms", lists(), &json!({})).await);
    assert_eq!(all["rooms"].as_array().unwrap().len(), 2);
    let one = json!({ "names": ["standup", "nowhere"] });
    let one = done(&server.call("ListRooms", lists(), &one).await);
    assert_eq!(one["rooms"].as_array().unwrap().len(), 1);
    assert_eq!(one["rooms"][0]["name"], "standup");

    let room = json!({ "room": ROOM });
    let closed = server.call("DeleteRoom", creates(), &room).await;
    assert_eq!(done(&closed), json!({}));
    let closed = server.call("DeleteRoom", creates(), &room).await;
    failed(&closed, 404, "not_found");
    server.finish().await;
}

#[tokio::test]
async fn a_host_sees_who_is_there_and_removes_somebody() {
    let server = Server::start(|_| {}).await;
    let room = json!({ "room": ROOM });
    // nobody is in a room that is not there, but a person in it is asked for in vain
    let nobody = done(&server.call("ListParticipants", admin(ROOM), &room).await);
    assert_eq!(nobody, json!({ "participants": [] }));
    let rina = json!({ "room": ROOM, "identity": "rina" });
    let gone = server.call("GetParticipant", admin(ROOM), &rina).await;
    failed(&gone, 404, "not_found");

    let (mut rina, _) = server.join("rina").await;
    let (_bayu, _) = server.join("bayu").await;
    let list = done(&server.call("ListParticipants", admin(ROOM), &room).await);
    assert_eq!(list["participants"].as_array().unwrap().len(), 2);

    let somebody = json!({ "room": ROOM, "identity": "rina" });
    let info = done(&server.call("GetParticipant", admin(ROOM), &somebody).await);
    assert_eq!(info["identity"], "rina");
    assert_eq!(info["name"], "Rina Hartono");
    assert_eq!(info["kind"], "STANDARD");
    assert_eq!(info["permission"]["hidden"], false);
    assert_eq!(info["permission"]["can_publish"], true);
    assert_eq!(info["tracks"], json!([]));

    let removed = server.call("RemoveParticipant", admin(ROOM), &somebody);
    assert_eq!(done(&removed.await), json!({}));
    let (leave, _) = rina.end().await;
    let reason = leave.expect("told why").reason;
    assert_eq!(reason, pb::DisconnectReason::ParticipantRemoved as i32);
    for method in ["RemoveParticipant", "GetParticipant"] {
        let gone = server.call(method, admin(ROOM), &somebody).await;
        failed(&gone, 404, "not_found");
    }
    server.finish().await;
}

/// The request is the one our API server sends for each microphone it finds in the list.
#[tokio::test]
async fn a_host_mutes_a_microphone_and_cannot_switch_it_on_again() {
    let server = Server::with_engine(listening_config(), |_| {}).await;
    let mut maya = Caller::join(&server.engine, "maya", Wire::Udp).await;
    maya.publish().await;
    let somebody = json!({ "room": ROOM, "identity": "maya" });
    let deadline = Instant::now() + Duration::from_secs(20);
    let tracks = loop {
        maya.step().await;
        let info = done(&server.call("GetParticipant", admin(ROOM), &somebody).await);
        let tracks = info["tracks"].as_array().unwrap().clone();
        if tracks.len() == 2 {
            break tracks;
        }
        assert!(Instant::now() < deadline, "never published: {tracks:?}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    let mic = tracks
        .iter()
        .find(|track| track["type"] == "AUDIO")
        .unwrap();
    assert_eq!(mic["source"], "MICROPHONE");
    assert_eq!(mic["muted"], false);
    assert!(tracks.iter().any(|track| track["source"] == "CAMERA"));

    let mute = |sid: &Value, muted: bool| json!({ "room": ROOM, "identity": "maya", "trackSid": sid, "muted": muted });
    let sid = &mic["sid"];
    for _ in 0..2 {
        let request = mute(sid, true);
        let muted = server.call("MutePublishedTrack", admin(ROOM), &request);
        let muted = done(&muted.await);
        assert_eq!(muted["track"]["sid"], *sid);
        assert_eq!(muted["track"]["muted"], true);
    }
    let request = mute(sid, false);
    let on = server.call("MutePublishedTrack", admin(ROOM), &request);
    failed(&on.await, 412, "failed_precondition");
    let unknown = mute(&json!("TR_unknown"), true);
    let unknown = server.call("MutePublishedTrack", admin(ROOM), &unknown);
    failed(&unknown.await, 404, "not_found");
    server.finish().await;
}

#[tokio::test]
async fn a_change_of_somebody_reaches_them_and_the_sum_of_attributes_has_a_limit() {
    let server = Server::start(|_| {}).await;
    let (mut rina, _) = server.join("rina").await;
    rina.fresh_token().await;
    let update = |attributes: Value| {
        let request = json!({
            "room": ROOM,
            "identity": "rina",
            "name": "Rina H.",
            "permission": { "canSubscribe": true, "canPublishSources": ["MICROPHONE"] },
            "attributes": attributes,
        });
        let server = &server;
        async move {
            server
                .call("UpdateParticipant", admin(ROOM), &request)
                .await
        }
    };
    let limit = server.serving.shell.config.limits.attributes;
    let half = "a".repeat(limit / 2);
    let info = done(&update(json!({ "one": half })).await);
    assert_eq!(info["name"], "Rina H.");
    assert_eq!(info["permission"]["can_publish"], false);
    let fresh = read_token(&rina.fresh_token().await, server.now());
    assert_eq!(fresh.grants.name, "Rina H.");
    assert_eq!(fresh.grants.video.unwrap().can_publish, Some(false));

    // Each half is within the limit, and both together are not.
    let both = update(json!({ "two": half })).await;
    failed(&both, 400, "invalid_argument");
    let instead = done(&update(json!({ "one": "", "two": half })).await);
    assert_eq!(instead["attributes"], json!({ "two": half }));
    server.finish().await;
}

/// Whatever its name is, and whoever adds it. Each of the two fits alone.
#[tokio::test]
async fn an_attribute_counts_under_every_name() {
    let server = Server::start(|_| {}).await;
    let mut grants = grants("rina");
    grants.video.as_mut().unwrap().can_update_own_metadata = Some(true);
    let validity = Validity {
        not_before: server.now(),
        expires_at: server.now() + 60,
    };
    let token = key().sign(grants, validity).unwrap();
    let mut rina = server.open(&v0(&token)).await.client();
    let half = "a".repeat(server.serving.shell.config.limits.attributes * 2 / 3);
    for (there, more) in [("lk.one", "two"), ("one", "lk.two"), ("lk.one", "lk.two")] {
        let update = async |attributes: Value| {
            let request = json!({ "room": ROOM, "identity": "rina", "attributes": attributes });
            let call = server.call("UpdateParticipant", admin(ROOM), &request);
            call.await
        };
        done(&update(json!({ there: half })).await);
        failed(
            &update(json!({ more: half })).await,
            400,
            "invalid_argument",
        );
        // The same from the client itself.
        let own = pb::UpdateParticipantMetadata {
            attributes: [(more.to_owned(), half.clone())].into(),
            ..Default::default()
        };
        rina.send(Req::UpdateMetadata(own)).await;
        let answer = loop {
            if let Resp::RequestResponse(answer) = rina.message().await {
                break answer;
            }
        };
        assert_eq!(
            answer.reason(),
            pb::request_response::Reason::LimitExceeded,
            "{there} and {more}"
        );
        done(&update(json!({ there: "" })).await);
    }
    server.finish().await;
}

/// They are asked for at the same moment, and each of them fits alone.
#[tokio::test]
async fn of_two_updates_at_once_only_one_gets_the_room_that_is_left() {
    let server = Server::start(|_| {}).await;
    let (_rina, _) = server.join("rina").await;
    let most = server.serving.shell.config.limits.attributes;
    let update = |key: &str| {
        let more = "a".repeat(most * 2 / 3);
        let request = json!({ "room": ROOM, "identity": "rina", "attributes": { key: more } });
        let server = &server;
        async move {
            let call = server.call("UpdateParticipant", admin(ROOM), &request);
            call.await
        }
    };
    for round in 0..10 {
        let (one, two) = tokio::join!(update("one"), update("two"));
        let (done, refused) = if one.status == 200 {
            (one, two)
        } else {
            (two, one)
        };
        assert_eq!(done.status, 200, "round {round}: {done:?}");
        failed(&refused, 400, "invalid_argument");
        let none = json!({ "one": "", "two": "" });
        let none = json!({ "room": ROOM, "identity": "rina", "attributes": none });
        let empty = server.call("UpdateParticipant", admin(ROOM), &none).await;
        assert_eq!(empty.status, 200, "{empty:?}");
    }
    server.finish().await;
}

/// The list says what may be published, and an empty one means everything.
#[tokio::test]
async fn a_source_that_nobody_knows_is_refused_in_both_forms() {
    let server = Server::start(|_| {}).await;
    let (_rina, _) = server.join("rina").await;
    let request = |sources: Vec<i32>| pb::UpdateParticipantRequest {
        room: ROOM.into(),
        identity: "rina".into(),
        permission: Some(pb::ParticipantPermission {
            can_publish: true,
            can_publish_sources: sources,
            ..Default::default()
        }),
        ..Default::default()
    };
    let bearer = format!("Bearer {}", server.api_token(admin(ROOM)));
    let known = pb::TrackSource::Microphone as i32;
    for (sources, status) in [(vec![known, 999], 400), (vec![-1], 400), (vec![known], 200)] {
        let permission = json!({ "canPublish": true, "canPublishSources": sources });
        let json = json!({ "room": ROOM, "identity": "rina", "permission": permission });
        let answer = server.call("UpdateParticipant", admin(ROOM), &json).await;
        assert_eq!(answer.status, status, "{answer:?}");
        if status == 400 {
            failed(&answer, 400, "invalid_argument");
        }
        let body = request(sources).encode_to_vec();
        let answer = server.post("UpdateParticipant", Some(&bearer), PROTOBUF, body);
        let answer = answer.await;
        assert_eq!(answer.status, status, "{answer:?}");
        if status == 400 {
            failed(&answer, 400, "invalid_argument");
        }
    }
    server.finish().await;
}

#[tokio::test]
async fn data_goes_to_a_room_that_is_there() {
    let server = Server::start(|_| {}).await;
    let data = json!({ "room": ROOM, "data": "aGVsbG8=", "kind": "RELIABLE", "topic": "notice" });
    let nowhere = server.call("SendData", admin(ROOM), &data).await;
    failed(&nowhere, 404, "not_found");
    let _rina = server.join("rina").await;
    let sent = server.call("SendData", admin(ROOM), &data).await;
    assert_eq!(done(&sent), json!({}));
    server.finish().await;
}

/// The libraries of LiveKit for servers send protobuf.
#[tokio::test]
async fn a_request_in_protobuf_is_answered_in_protobuf() {
    let server = Server::start(|_| {}).await;
    let bearer = format!("Bearer {}", server.api_token(creates()));
    let request = pb::CreateRoomRequest {
        name: ROOM.into(),
        empty_timeout: 60,
        ..Default::default()
    };
    let request = request.encode_to_vec();
    let answer = server
        .post("CreateRoom", Some(&bearer), PROTOBUF, request)
        .await;
    assert_eq!(answer.status, 200, "{answer:?}");
    assert!(answer.head.contains("content-type: application/protobuf"));
    let room = pb::Room::decode(answer.bytes.as_slice()).unwrap();
    assert_eq!((room.name.as_str(), room.empty_timeout), (ROOM, 60));
    let broken = server.post("CreateRoom", Some(&bearer), PROTOBUF, [0xff; 3]);
    failed(&broken.await, 400, "malformed");
    server.finish().await;
}

/// Somebody who was in the room holds a token from before. It must not open the new room, and the
/// token they get for the new one must.
#[tokio::test]
async fn a_room_that_is_opened_again_lets_in_new_tokens_only() {
    let server = Server::start(|_| {}).await;
    done(&server.call("CreateRoom", creates(), &the_room()).await);
    let before = v0(&server.token("rina"));
    let room = json!({ "room": ROOM });
    done(&server.call("DeleteRoom", creates(), &room).await);
    done(&server.call("CreateRoom", creates(), &the_room()).await);
    assert_eq!(server.open(&before).await.refused().status, 401);

    // Tokens tell seconds apart, so one from the second of the deletion counts as old.
    server.put_forward(2);
    let after = v0(&server.token("rina"));
    let mut client = server.open(&after).await.client();
    assert!(matches!(client.message().await, Resp::Join(_)));
    server.finish().await;
}
