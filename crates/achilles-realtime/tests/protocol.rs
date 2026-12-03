#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Acceptance tests for the W1-6 wire protocol (plan behaviours 16 to 18, 23, 24, 29, 31). The web
//! client (W1-8) builds against these exact shapes. Written by the lead before the build; do not
//! edit to make them pass.

use std::time::{Duration, UNIX_EPOCH};

use achilles_realtime::protocol::{
    ClientFrame, ErrorPayload, Event, PresenceEntry, PresenceStatus, ServerFrame,
};
use serde_json::{Value, json};
use uuid::Uuid;

const A: Uuid = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d90);
const B: Uuid = Uuid::from_u128(0x0193_b2c4_7a1e_7c3f_9d2a_5e8f_1b6c_4d91);

fn text(frame: &ServerFrame) -> Value {
    serde_json::from_str(&frame.to_text()).unwrap()
}

#[test]
fn client_frames_parse() {
    assert_eq!(
        ClientFrame::parse(r#"{"type":"auth","ticket":"abc"}"#),
        Some(ClientFrame::Auth {
            ticket: "abc".to_owned()
        })
    );
    assert_eq!(
        ClientFrame::parse(r#"{"type":"ping"}"#),
        Some(ClientFrame::Ping {})
    );
    assert_eq!(
        ClientFrame::parse(&format!(r#"{{"type":"presence.watch","userIds":["{A}"]}}"#)),
        Some(ClientFrame::PresenceWatch {
            user_ids: vec![A.to_string()]
        })
    );
}

#[test]
fn anything_else_does_not_parse() {
    for bad in [
        "",
        "{not json",
        "[]",
        r#"{"ticket":"abc"}"#,
        r#"{"type":"nope"}"#,
        r#"{"type":"auth"}"#,
        r#"{"type":"auth","ticket":"abc","extra":1}"#,
        r#"{"type":"auth","ticket":7}"#,
        r#"{"type":"ping","extra":true}"#,
        r#"{"type":"presence.watch"}"#,
        r#"{"type":"presence.watch","userIds":"x"}"#,
        r#"{"type":"presence.watch","user_ids":[]}"#,
    ] {
        assert_eq!(ClientFrame::parse(bad), None, "{bad:?} should not parse");
    }
}

#[test]
fn server_frames_have_these_exact_shapes() {
    assert_eq!(
        text(&ServerFrame::Ready {
            user_id: A,
            org_id: B
        }),
        json!({"type": "ready", "userId": A.to_string(), "orgId": B.to_string()})
    );
    assert_eq!(text(&ServerFrame::Pong), json!({"type": "pong"}));
    assert_eq!(text(&ServerFrame::Resync), json!({"type": "resync"}));
    assert_eq!(
        text(&ServerFrame::PresenceSnapshot {
            users: vec![
                PresenceEntry {
                    user_id: A,
                    status: PresenceStatus::Online
                },
                PresenceEntry {
                    user_id: B,
                    status: PresenceStatus::Offline
                },
            ]
        }),
        json!({"type": "presence.snapshot", "users": [
            {"userId": A.to_string(), "status": "online"},
            {"userId": B.to_string(), "status": "offline"},
        ]})
    );
    assert_eq!(
        text(&ServerFrame::PresenceChanged {
            user_id: A,
            status: PresenceStatus::Offline
        }),
        json!({"type": "presence.changed", "userId": A.to_string(), "status": "offline"})
    );
    assert_eq!(
        text(&ServerFrame::Error {
            error: ErrorPayload {
                code: "unauthenticated".to_owned(),
                message: "Sign in or send a valid API key.".to_owned(),
                request_id: "req-1".to_owned(),
            }
        }),
        json!({"type": "error", "error": {
            "code": "unauthenticated",
            "message": "Sign in or send a valid API key.",
            "requestId": "req-1",
        }})
    );
}

#[test]
fn an_event_uses_the_conventions_envelope() {
    let event = Event {
        id: A,
        event_type: "message.created".to_owned(),
        occurred_at: UNIX_EPOCH + Duration::from_millis(1_762_849_800_123),
        tenant_id: B,
        data: json!({"conversationId": "c1", "seq": 7}),
    };
    assert_eq!(
        text(&ServerFrame::Event { event }),
        json!({"type": "event", "event": {
            "id": A.to_string(),
            "type": "message.created",
            "occurredAt": "2025-11-11T08:30:00.123Z",
            "tenantId": B.to_string(),
            "data": {"conversationId": "c1", "seq": 7},
        }})
    );
}
