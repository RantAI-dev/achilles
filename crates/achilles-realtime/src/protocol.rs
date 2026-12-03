//! The WebSocket wire protocol (W1-6). This file is the contract the web client (W1-8) and its
//! demo transport build against, and docs/realtime.md describes it for people. Every frame is one
//! JSON text message with a `type` field; field names are camelCase.

use std::time::SystemTime;

use serde::{Deserialize, Serialize, Serializer};
use uuid::Uuid;

/// Close code: a frame was malformed, unknown, or not allowed now (`invalid_request`).
pub const CLOSE_INVALID: u16 = 4400;
/// Close code: no valid auth frame in time, a bad ticket, or the session ended (`unauthenticated`).
pub const CLOSE_UNAUTHENTICATED: u16 = 4401;
/// Close code: nothing arrived from the client for too long (`timeout`).
pub const CLOSE_TIMEOUT: u16 = 4408;
/// Close code: too many frames, or too many sockets for this user (`rate_limited`).
pub const CLOSE_RATE_LIMITED: u16 = 4429;
/// Close code: a text message over [`MAX_TEXT_BYTES`] (`payload_too_large`).
pub const CLOSE_TOO_LARGE: u16 = 1009;
/// Close code: a dependency is down; reconnect later (`unavailable`).
pub const CLOSE_TRY_AGAIN: u16 = 1013;
/// Close code: the server is shutting down. Sent without an `error` frame.
pub const CLOSE_GOING_AWAY: u16 = 1001;

/// The largest text message the server accepts, after reassembly.
pub const MAX_TEXT_BYTES: usize = 16 * 1024;
/// The most distinct user ids one `presence.watch` may name.
pub const MAX_WATCHED_USERS: usize = 100;

/// A frame the client sends.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum ClientFrame {
    /// The first frame on every socket: `{"type":"auth","ticket":"..."}`.
    #[serde(rename = "auth")]
    Auth { ticket: String },
    /// `{"type":"ping"}`, answered with `{"type":"pong"}`. A struct variant, because serde ignores
    /// extra fields on a unit variant and an unknown field must be rejected.
    #[serde(rename = "ping")]
    Ping {},
    /// `{"type":"presence.watch","userIds":[...]}`: replaces the set of users this socket watches.
    /// The ids stay strings here so a bad entry is reported as `invalid_request`, not a parse panic.
    #[serde(rename = "presence.watch", rename_all = "camelCase")]
    PresenceWatch { user_ids: Vec<String> },
}

impl ClientFrame {
    /// Parses one text message. Any failure (bad JSON, unknown `type`, unknown or missing field,
    /// wrong type) is `None`; the caller answers it with `invalid_request`.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        serde_json::from_str(text).ok()
    }
}

/// Whether a watched user has at least one ready socket.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceStatus {
    Online,
    Offline,
}

/// One row of a `presence.snapshot`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceEntry {
    #[serde(serialize_with = "uuid_string")]
    pub user_id: Uuid,
    pub status: PresenceStatus,
}

/// A domain event pushed to a user, in the envelope docs/conventions.md defines for events:
/// `{ id, type, occurredAt, tenantId, data }`. `type` is `<noun>.<verb in the past tense>`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    #[serde(rename = "type")]
    pub event_type: String,
    #[serde(serialize_with = "instant_string")]
    pub occurred_at: SystemTime,
    #[serde(serialize_with = "uuid_string")]
    pub tenant_id: Uuid,
    pub data: serde_json::Value,
}

/// The `error` object of an `error` frame: the same fields as an HTTP error body.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
    pub request_id: String,
}

/// A frame the server sends.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type")]
pub enum ServerFrame {
    /// The auth frame was accepted: `{"type":"ready","userId","orgId"}`.
    #[serde(rename = "ready", rename_all = "camelCase")]
    Ready {
        #[serde(serialize_with = "uuid_string")]
        user_id: Uuid,
        #[serde(serialize_with = "uuid_string")]
        org_id: Uuid,
    },
    /// The answer to `{"type":"ping"}`.
    #[serde(rename = "pong")]
    Pong,
    /// The answer to `presence.watch`: the visible ids of the new set, in request order.
    #[serde(rename = "presence.snapshot")]
    PresenceSnapshot { users: Vec<PresenceEntry> },
    /// A watched user's status changed.
    #[serde(rename = "presence.changed", rename_all = "camelCase")]
    PresenceChanged {
        #[serde(serialize_with = "uuid_string")]
        user_id: Uuid,
        status: PresenceStatus,
    },
    /// A domain event for this user (W1-7 sends `message.created` and the like).
    #[serde(rename = "event")]
    Event { event: Event },
    /// Frames were dropped: refetch over REST and send `presence.watch` again.
    #[serde(rename = "resync")]
    Resync,
    /// The last frame before a server-initiated close, except on shutdown.
    #[serde(rename = "error")]
    Error { error: ErrorPayload },
}

impl ServerFrame {
    /// The frame as the JSON text sent on the socket.
    #[must_use]
    pub fn to_text(&self) -> String {
        // Every field is a string, a number, an enum or a `serde_json::Value`, so serializing
        // cannot fail; the fallback keeps a bug from panicking a socket task.
        serde_json::to_string(self).unwrap_or_else(|_| String::from(r#"{"type":"resync"}"#))
    }
}

fn uuid_string<S: Serializer>(id: &Uuid, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(id)
}

fn instant_string<S: Serializer>(time: &SystemTime, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&achilles_core::time::format_ts(*time))
}
