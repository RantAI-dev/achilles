//! Which tokens let somebody in, and what the fresh ones are worth.

use std::time::Duration;

use achilles_media_token::{Grants, Key, LEEWAY_SECS, Validity, VideoGrant};
use base64ct::{Base64UrlUnpadded, Encoding};
use crabkit_proto as pb;
use pb::signal_response::Message as Resp;
use serde_json::json;

use super::socket::Client;
use super::{Server, admin, change_rights, creates, grants, join_request, key, read_token, v0, v1};
use crate::tests::{ROOM, log, quiet_config};

/// Both forms of the join and of the check, with their answers. The client makes the address of the
/// check from that of the join and keeps every parameter, `join_request` among them.
async fn statuses(server: &Server, token: &str) -> Vec<(u16, String)> {
    let mut answers = Vec::new();
    for path in [v0(token), v1(token, &join_request())] {
        let refused = server.open(&path).await.refused();
        answers.push((refused.status, refused.body));
        let checked = server.get(&path.replacen('?', "/validate?", 1)).await;
        answers.push((checked.status, checked.body));
    }
    answers
}

async fn is_refused(server: &Server, what: &str, token: &str) {
    for (status, body) in statuses(server, token).await {
        assert_eq!(status, 401, "{what}: {body}");
        assert!(token.is_empty() || !body.contains(token), "{what}");
    }
}

#[tokio::test]
async fn every_token_that_lets_nobody_in_is_refused_with_the_same_status() {
    let server = Server::start(|_| {}).await;
    let now = server.now();
    let minute = |not_before: i64| Validity {
        not_before,
        expires_at: not_before + 60,
    };
    let signed = |key: &Key, grants: Grants, start: i64| key.sign(grants, minute(start)).unwrap();
    let with_video = |change: fn(&mut VideoGrant)| {
        let mut grants = grants("rina");
        change(grants.video.as_mut().unwrap());
        signed(&key(), grants, now)
    };

    let good = server.token("rina");
    let parts: Vec<&str> = good.split('.').collect();
    let encode = |json: &str| Base64UrlUnpadded::encode_string(json.as_bytes());
    let claims = String::from_utf8(Base64UrlUnpadded::decode_vec(parts[1]).unwrap()).unwrap();
    let more = encode(&claims.replace("\"roomJoin\":true", "\"roomJoin\":true,\"hidden\":true"));
    assert_ne!(more, parts[1]);
    let none = encode(r#"{"alg":"none","typ":"JWT"}"#);
    let other_key = Key::new("design-key", "another-secret-with-more-than-32-bytes").unwrap();
    let no_grant = Grants {
        video: None,
        ..grants("rina")
    };

    for (what, token) in [
        ("no token", String::new()),
        ("no token at all", "nonsense".into()),
        ("expired", signed(&key(), grants("rina"), now - 80)),
        ("not yet valid", signed(&key(), grants("rina"), now + 30)),
        ("another key", signed(&other_key, grants("rina"), now)),
        ("a changed grant", [parts[0], &more, parts[2]].join(".")),
        ("no algorithm", [none.as_str(), parts[1], ""].join(".")),
        (
            "no algorithm, signed",
            [none.as_str(), parts[1], parts[2]].join("."),
        ),
        ("no rights at all", signed(&key(), no_grant, now)),
        (
            "no right to join",
            with_video(|video| video.room_join = false),
        ),
        (
            "a right for the server API",
            with_video(|video| {
                video.room_join = false;
                video.room_admin = true;
            }),
        ),
        ("no room", with_video(|video| video.room = String::new())),
        (
            "a room with a long name",
            with_video(|video| video.room = "r".repeat(257)),
        ),
        ("no identity", signed(&key(), grants(""), now)),
        (
            "a long identity",
            signed(&key(), grants(&"r".repeat(257)), now),
        ),
    ] {
        is_refused(&server, what, &token).await;
    }
    let other_room = format!("{}&room=standup", v0(&good));
    assert_eq!(server.open(&other_room).await.refused().status, 401);

    let stats = server.engine.stats().await.unwrap();
    assert_eq!((stats.engine.participants, stats.engine.rooms), (0, 0));
    // The same clients, with a token that is good.
    server.join("rina").await;
    server.finish().await;
}

/// Its whole life counts, also when little of it is left.
#[tokio::test]
async fn a_token_is_good_for_no_longer_than_decisions_are_remembered() {
    let server = Server::start(|_| {}).await;
    let kept = crate::HostLimits::default().decisions_kept.as_secs();
    let longest = i64::try_from(kept).unwrap() - LEEWAY_SECS;
    let hours = 60 * 60;
    let token = |start: i64, life: i64| {
        let validity = Validity {
            not_before: server.now() + start,
            expires_at: server.now() + start + life,
        };
        key().sign(grants("rina"), validity).unwrap()
    };
    for (start, life) in [
        (0, longest + 1),
        (30 - longest, longest + 1),
        (0, 24 * hours),
    ] {
        is_refused(&server, "a token for too long", &token(start, life)).await;
    }
    // What the libraries of LiveKit give a token when nobody says otherwise is six hours.
    for (start, life) in [(0, longest), (-3 * hours, 6 * hours)] {
        let path = v0(&token(start, life)).replace("/rtc?", "/rtc/validate?");
        assert_eq!(server.get(&path).await.status, 200);
    }
    // It is about people in rooms. A call of the server API names nobody who could be removed.
    let validity = Validity {
        not_before: server.now(),
        expires_at: server.now() + 24 * hours,
    };
    let grants = Grants {
        video: Some(creates()),
        ..Default::default()
    };
    let bearer = format!("Bearer {}", key().sign(grants, validity).unwrap());
    let room = r#"{"name":"standup"}"#;
    let call = server.post("CreateRoom", Some(&bearer), "application/json", room);
    assert_eq!(call.await.status, 200);
    server.finish().await;
}

/// The engine alone says how long it remembers. Nothing else is set here.
#[tokio::test]
async fn an_engine_that_remembers_for_less_takes_shorter_tokens() {
    let mut engine = quiet_config();
    engine.limits.command_wait = Duration::from_secs(20);
    engine.limits.decisions_kept = Duration::from_secs(600);
    let server = Server::with_engine(engine, |_| {}).await;
    let token = |life: i64| {
        let validity = Validity {
            not_before: server.now(),
            expires_at: server.now() + life,
        };
        key().sign(grants("rina"), validity).unwrap()
    };
    let longest = 600 - LEEWAY_SECS;
    is_refused(&server, "a token for too long", &token(longest + 1)).await;
    let path = v0(&token(longest)).replace("/rtc?", "/rtc/validate?");
    assert_eq!(server.get(&path).await.status, 200);
    server.finish().await;
}

#[tokio::test]
async fn a_fresh_token_works_after_the_first_one_has_expired() {
    let server = Server::start(|_| {}).await;
    let first = server.token("rina");
    let mut client = server.open(&v0(&first)).await.client();
    let fresh = client.fresh_token().await;

    server.put_forward(100);
    is_refused(&server, "the first token", &first).await;
    let mut again = server.open(&v0(&fresh)).await.client();
    let next = again.fresh_token().await;
    assert!(read_token(&next, server.now()).validity.expires_at >= server.now() + 295);
    server.finish().await;
}

#[tokio::test]
async fn fresh_tokens_keep_coming_and_say_what_the_first_one_said() {
    let server = Server::start(|config| {
        config.fresh_interval = Duration::from_millis(50);
        config.fresh_lifetime = Duration::from_secs(120);
    })
    .await;
    let (mut client, _) = server.join("rina").await;
    for _ in 0..4 {
        let token = client.fresh_token().await;
        let fresh = read_token(&token, server.now());
        let left = fresh.validity.expires_at - server.now();
        assert!((118..=120).contains(&left), "{left}");
        let first = grants("rina");
        assert_eq!(fresh.grants.identity, first.identity);
        assert_eq!(fresh.grants.name, first.name);
        assert_eq!(fresh.grants.metadata, first.metadata);
        let video = fresh.grants.video.unwrap();
        assert!(video.room_join && !video.room_admin && !video.room_create);
        assert_eq!(video.room, ROOM);
        assert_eq!(video.can_publish, Some(true));
    }
    server.finish().await;
}

/// Rights for the server API stay with the token they came in.
#[tokio::test]
async fn a_fresh_token_has_only_the_rights_of_a_participant() {
    let server = Server::start(|_| {}).await;
    let mut more = grants("rina");
    let video = more.video.as_mut().unwrap();
    video.room_admin = true;
    video.room_create = true;
    video.can_publish_sources = vec!["microphone".into()];
    let validity = Validity {
        not_before: server.now(),
        expires_at: server.now() + 60,
    };
    let token = key().sign(more, validity).unwrap();
    let mut client = server.open(&v0(&token)).await.client();
    let fresh = read_token(&client.fresh_token().await, server.now());
    let video = fresh.grants.video.unwrap();
    assert!(!video.room_admin && !video.room_create);
    assert_eq!(video.can_publish_sources, ["microphone"]);
    server.finish().await;
}

#[tokio::test]
async fn a_change_of_rights_makes_a_fresh_token_at_once_and_counts_for_older_ones() {
    let server = Server::start(|_| {}).await;
    let (mut client, _) = server.join("rina").await;
    let before = client.fresh_token().await;
    let rights = pb::ParticipantPermission {
        can_subscribe: true,
        ..Default::default()
    };
    change_rights(&server, "rina", rights).await;
    let after = client.fresh_token().await;
    let video = read_token(&after, server.now()).grants.video.unwrap();
    assert_eq!(video.can_publish, Some(false));
    assert_eq!(video.can_publish_data, Some(false));
    assert_eq!(video.can_subscribe, Some(true));

    // The older one still lets its bearer in, with the rights of now.
    let mut again = server.open(&v0(&before)).await.client();
    let fresh = read_token(&again.fresh_token().await, server.now());
    assert_eq!(fresh.grants.video.unwrap().can_publish, Some(false));
    server.finish().await;
}

#[tokio::test]
async fn a_removed_person_comes_back_with_none_of_the_tokens_they_had() {
    let server = Server::start(|_| {}).await;
    let first = server.token("rina");
    let mut client = server.open(&v0(&first)).await.client();
    let fresh = client.fresh_token().await;
    let removed = server.engine.remove_participant(ROOM.into(), "rina".into());
    removed.await.unwrap();
    let (leave, _) = client.end().await;
    let leave = leave.expect("a leave");
    assert_eq!(leave.reason(), pb::DisconnectReason::ParticipantRemoved);
    assert_eq!(leave.action(), pb::leave_request::Action::Disconnect);

    is_refused(&server, "the token of the join", &first).await;
    is_refused(&server, "the fresh token", &fresh).await;
    for sid in ["", "&sid=PA_1"] {
        let resume = format!("{}&reconnect=1{sid}", v0(&fresh));
        assert_eq!(server.open(&resume).await.refused().status, 401);
    }
    // Somebody who invites them again gives them a new token.
    server.put_forward(2);
    server.join("rina").await;
    server.finish().await;
}

/// The clock of the API server is some seconds ahead of ours, and it signs the tokens and the call.
/// Rina has joined with hers, Bayu has not shown his yet.
#[tokio::test]
async fn a_decision_counts_for_the_tokens_of_an_api_server_that_is_ahead() {
    const AHEAD: i64 = 9;
    let rights = json!({ "canSubscribe": true });
    let calls = [
        ("RemoveParticipant", admin(ROOM), json!({})),
        ("DeleteRoom", creates(), json!({})),
        (
            "UpdateParticipant",
            admin(ROOM),
            json!({ "permission": rights }),
        ),
    ];
    for (method, grant, body) in calls {
        let server = Server::start(|_| {}).await;
        let now = server.now() + AHEAD;
        let signed = |grants: Grants, not_before: i64| {
            let validity = Validity {
                not_before,
                expires_at: not_before + 60,
            };
            key().sign(grants, validity).unwrap()
        };
        let shown = v0(&signed(grants("rina"), now));
        let mut rina = server.open(&shown).await.client();
        let _first = rina.fresh_token().await;
        let unseen = v0(&signed(grants("bayu"), now));

        let api = Grants {
            video: Some(grant),
            ..Default::default()
        };
        let bearer = format!("Bearer {}", signed(api, now));
        for identity in ["rina", "bayu"] {
            let mut body = body.clone();
            body["room"] = ROOM.into();
            body["identity"] = identity.into();
            let call = server.post(method, Some(&bearer), "application/json", body.to_string());
            // Bayu is not there, and what is decided about him counts all the same.
            assert!(matches!(call.await.status, 200 | 404), "{method}");
        }
        if method == "UpdateParticipant" {
            // Rights change for somebody who is there.
            let mut again = server.open(&shown).await.client();
            let fresh = read_token(&again.fresh_token().await, server.now());
            assert_eq!(fresh.grants.video.unwrap().can_publish, Some(false));
        } else {
            for path in [&shown, &unseen] {
                assert_eq!(server.open(path).await.refused().status, 401, "{method}");
            }
        }
        let later = v0(&signed(grants("rina"), now + 1));
        let mut invited = server.open(&later).await.client();
        let fresh = read_token(&invited.fresh_token().await, server.now());
        let video = fresh.grants.video.unwrap();
        assert_eq!(video.can_publish, Some(true), "{method}");
        server.finish().await;
    }
}

/// Signs as our API server does, with its clock at `at`.
fn signed(grants: Grants, at: i64) -> String {
    let validity = Validity {
        not_before: at,
        expires_at: at + 60,
    };
    key().sign(grants, validity).unwrap()
}

/// A call of the server API about Rina that was signed at `at`.
async fn decides(server: &Server, method: &str, at: i64, more: serde_json::Value) {
    decides_for(server, method, at, 60, more).await;
}

/// The same with a token that is good for `life` seconds.
async fn decides_for(server: &Server, method: &str, at: i64, life: i64, more: serde_json::Value) {
    let api = Grants {
        video: Some(VideoGrant {
            room_create: true,
            ..admin(ROOM)
        }),
        ..Default::default()
    };
    let validity = Validity {
        not_before: at,
        expires_at: at + life,
    };
    let bearer = format!("Bearer {}", key().sign(api, validity).unwrap());
    let mut body = json!({ "room": ROOM, "identity": "rina" });
    body.as_object_mut()
        .unwrap()
        .extend(more.as_object().unwrap().clone());
    let call = server.post(method, Some(&bearer), "application/json", body.to_string());
    assert_eq!(call.await.status, 200, "{method}");
}

/// Joins or resumes with `token`, and returns the client with the fresh token it gets and its `sid`.
async fn enters(server: &Server, token: &str, resumes: Option<&str>) -> (Client, String, String) {
    let path = match resumes {
        Some(sid) => format!("{}&reconnect=1&sid={sid}", v0(token)),
        None => v0(token),
    };
    let mut client = server.open(&path).await.client();
    let sid = match client.message().await {
        Resp::Join(join) => join.participant.unwrap().sid,
        Resp::Reconnect(_) => resumes.unwrap().to_owned(),
        other => panic!("{other:?}"),
    };
    let fresh = client.fresh_token().await;
    (client, fresh, sid)
}

/// The clock of the API server is 9 s ahead. Her connection is cut twice after that.
#[tokio::test]
async fn somebody_invited_again_resumes_with_the_tokens_of_this_server() {
    let server = Server::start(|_| {}).await;
    let ahead = server.now() + 9;
    let (_old, _, _) = enters(&server, &signed(grants("rina"), ahead), None).await;
    decides(&server, "RemoveParticipant", ahead, json!({})).await;
    let invited = signed(grants("rina"), ahead + 1);
    let (cut, fresh, sid) = enters(&server, &invited, None).await;
    let (cut_again, second, _) = enters(&server, &fresh, Some(&sid)).await;
    let (_client, third, _) = enters(&server, &second, Some(&sid)).await;
    for token in [&fresh, &second, &third] {
        let validity = read_token(token, server.now()).validity;
        assert_eq!(validity.not_before, ahead + 1, "that of the invitation");
    }
    drop((cut, cut_again));
    server.finish().await;
}

/// The call took 15 s, and she has a token of this server from less than 5 s ago.
#[tokio::test]
async fn a_late_removal_counts_for_the_tokens_of_this_server_and_for_no_later_invitation() {
    let server = Server::start(|_| {}).await;
    let now = server.now();
    let (_client, fresh, _) = enters(&server, &signed(grants("rina"), now - 30), None).await;
    decides(&server, "RemoveParticipant", now - 15, json!({})).await;
    is_refused(&server, "the fresh token", &fresh).await;
    enters(&server, &signed(grants("rina"), now - 4), None).await;
    server.finish().await;
}

/// The clock that signs is 9 s ahead of ours, and the call takes 29 s. Tokens signed after it are
/// good, and it still ends the session it finds.
#[tokio::test]
async fn a_late_call_leaves_tokens_signed_after_it_good() {
    for method in ["RemoveParticipant", "DeleteRoom"] {
        let server = Server::start(|_| {}).await;
        let now = server.now();
        let (called_at, invited) = (now - 20, signed(grants("rina"), now + 9));
        let (_client, fresh, _) = enters(&server, &invited, None).await;
        decides(&server, method, called_at, json!({})).await;
        let of_the_call = signed(grants("rina"), called_at);
        is_refused(&server, "a token of the second of the call", &of_the_call).await;
        for token in [&fresh, &invited] {
            let _client = enters(&server, token, None).await;
        }
        server.finish().await;
    }
}

/// Such a token may have been signed long before the call, so our clock says when that was.
#[tokio::test]
async fn a_call_with_a_token_for_more_than_a_minute_counts_when_it_comes() {
    for (life, is_out) in [(60, false), (61, true), (3600, true)] {
        let server = Server::start(|_| {}).await;
        let now = server.now();
        let between = signed(grants("rina"), now - 10);
        let _client = enters(&server, &between, None).await;
        decides_for(&server, "RemoveParticipant", now - 30, life, json!({})).await;
        if is_out {
            is_refused(&server, "a token from before the call", &between).await;
        } else {
            let _client = enters(&server, &between, None).await;
        }
        let _client = enters(&server, &signed(grants("rina"), now + 9), None).await;
        server.finish().await;
    }
}

#[tokio::test]
async fn rights_changed_in_a_session_count_for_every_token_of_this_server() {
    let server = Server::start(|_| {}).await;
    let ahead = server.now() + 9;
    let (mut cut, before, sid) = enters(&server, &signed(grants("rina"), ahead), None).await;
    let rights = json!({ "permission": { "canSubscribe": true } });
    decides(&server, "UpdateParticipant", ahead, rights).await;
    let after = cut.fresh_token().await;
    let may_publish = |token: &str| {
        let video = read_token(token, server.now()).grants.video;
        video.unwrap().can_publish
    };
    assert_eq!(may_publish(&before), Some(true));
    assert_eq!(may_publish(&after), Some(false));
    let (_first, resumed, _) = enters(&server, &before, Some(&sid)).await;
    assert_eq!(may_publish(&resumed), Some(false));
    // Without the session it is the decision that says so.
    let (_second, joined, _) = enters(&server, &before, None).await;
    assert_eq!(may_publish(&joined), Some(false));
    server.finish().await;
}

/// The start of a token of this server lies as far back as a token may be good for, and no further.
#[tokio::test]
async fn a_session_of_many_hours_still_gets_a_token_that_works() {
    let server = Server::start(|config| {
        config.fresh_interval = Duration::from_millis(50);
    })
    .await;
    let (mut client, first, _) = enters(&server, &server.token("rina"), None).await;
    let hours = 7 * 60 * 60;
    server.put_forward(hours);
    let fresh = loop {
        let token = client.fresh_token().await;
        if server.now() + 200 < ends_at(&token) {
            break token;
        }
    };
    let validity = read_token(&fresh, server.now()).validity;
    assert!(validity.not_before > read_token(&first, server.now() - hours).validity.not_before);
    let path = v0(&fresh).replace("/rtc?", "/rtc/validate?");
    assert_eq!(server.get(&path).await.status, 200);
    server.finish().await;
}

/// When a token ends, whatever the clock says.
fn ends_at(token: &str) -> i64 {
    let claims = token.split('.').nth(1).unwrap();
    let claims = Base64UrlUnpadded::decode_vec(claims).unwrap();
    let claims: serde_json::Value = serde_json::from_slice(&claims).unwrap();
    claims["exp"].as_i64().unwrap()
}

/// No call asked for this, so nothing says when. The clock that signed her token is ahead of ours.
#[tokio::test]
async fn a_decision_counts_for_a_token_somebody_has_joined_with() {
    for deletes in [false, true] {
        let server = Server::start(|_| {}).await;
        let validity = Validity {
            not_before: server.now() + 5,
            expires_at: server.now() + 65,
        };
        let path = v0(&key().sign(grants("rina"), validity).unwrap());
        let mut client = server.open(&path).await.client();
        let _first = client.fresh_token().await;
        let engine = &server.engine;
        if deletes {
            engine.delete_room(ROOM.into()).await.unwrap();
        } else {
            let removed = engine.remove_participant(ROOM.into(), "rina".into());
            removed.await.unwrap();
        }
        assert_eq!(server.open(&path).await.refused().status, 401);
        server.finish().await;
    }
}

/// The shell runs on the thread of this test, so everything it logs is seen here.
#[tokio::test]
async fn the_log_names_no_person_token_or_address() {
    let (log, _guards) = log();

    let server = Server::start(|_| {}).await;
    let good = server.token("rina");
    server.open("/rtc?access_token=nonsense").await.refused();
    let mut client = server.open(&v0(&good)).await.client();
    let fresh = client.fresh_token().await;
    client.send_text("Rina Hartono").await;
    client.closed().await;
    server.finish().await;

    let log = log.take();
    assert!(log.contains("joined") && log.contains("PA_"), "{log}");
    assert!(log.contains("join refused"), "{log}");
    for private in [
        good.as_str(),
        &fresh,
        "nonsense",
        "rina",
        "Rina",
        "m-7",
        "127.0.0.1",
    ] {
        assert!(!log.contains(private), "{private} in {log}");
    }
}
