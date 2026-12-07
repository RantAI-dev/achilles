//! Call domain types (W3-7, docs/calendar-meetings.md "Calls"). `CallSnapshot` is the viewer-agnostic
//! shape that `call.ringing` and `call.updated` carry; `Call` adds the viewer's own fields for HTTP.

use serde::Serialize;
use uuid::Uuid;

use crate::types::uuid_string;

/// Audio or video.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallMediaKind {
    Audio,
    Video,
}

impl CallMediaKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Audio => "audio",
            Self::Video => "video",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "audio" => Some(Self::Audio),
            "video" => Some(Self::Video),
            _ => None,
        }
    }
}

/// `direct` for a DM, `group` for a channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallScope {
    Direct,
    Group,
}

impl CallScope {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Group => "group",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "direct" => Some(Self::Direct),
            "group" => Some(Self::Group),
            _ => None,
        }
    }
}

/// `calls.state`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallState {
    Ringing,
    Active,
    Ended,
}

impl CallState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ringing => "ringing",
            Self::Active => "active",
            Self::Ended => "ended",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ringing" => Some(Self::Ringing),
            "active" => Some(Self::Active),
            "ended" => Some(Self::Ended),
            _ => None,
        }
    }
}

/// `calls.end_reason`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallEndReason {
    Completed,
    Missed,
    Declined,
    Cancelled,
    Empty,
    MaxDuration,
    ConversationClosed,
}

impl CallEndReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Missed => "missed",
            Self::Declined => "declined",
            Self::Cancelled => "cancelled",
            Self::Empty => "empty",
            Self::MaxDuration => "max_duration",
            Self::ConversationClosed => "conversation_closed",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "completed" => Some(Self::Completed),
            "missed" => Some(Self::Missed),
            "declined" => Some(Self::Declined),
            "cancelled" => Some(Self::Cancelled),
            "empty" => Some(Self::Empty),
            "max_duration" => Some(Self::MaxDuration),
            "conversation_closed" => Some(Self::ConversationClosed),
            _ => None,
        }
    }
}

/// `call_participants.state`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CallParticipantState {
    Ringing,
    Joined,
    Declined,
    Missed,
    Left,
    Revoked,
}

impl CallParticipantState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ringing => "ringing",
            Self::Joined => "joined",
            Self::Declined => "declined",
            Self::Missed => "missed",
            Self::Left => "left",
            Self::Revoked => "revoked",
        }
    }

    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ringing" => Some(Self::Ringing),
            "joined" => Some(Self::Joined),
            "declined" => Some(Self::Declined),
            "missed" => Some(Self::Missed),
            "left" => Some(Self::Left),
            "revoked" => Some(Self::Revoked),
            _ => None,
        }
    }
}

/// One person on a call, as every viewer sees them (no clientId, no DND flag).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallParticipant {
    #[serde(serialize_with = "uuid_string")]
    pub user_id: Uuid,
    pub state: CallParticipantState,
    pub joined_at: Option<String>,
    pub left_at: Option<String>,
}

/// A call as every member of its conversation sees it. Times are `2026-11-11T08:30:00.000Z`.
/// `participants` lists the initiator first, then by user id.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallSnapshot {
    #[serde(serialize_with = "uuid_string")]
    pub id: Uuid,
    #[serde(serialize_with = "uuid_string")]
    pub meeting_id: Uuid,
    #[serde(serialize_with = "uuid_string")]
    pub conversation_id: Uuid,
    pub media_kind: CallMediaKind,
    pub scope: CallScope,
    pub state: CallState,
    pub is_ringing_group: bool,
    #[serde(serialize_with = "uuid_string")]
    pub initiator_id: Uuid,
    /// The stored ring expiry, kept after the call turns active; `None` for a call that never rang.
    pub ring_expires_at: Option<String>,
    pub answered_at: Option<String>,
    pub ended_at: Option<String>,
    pub end_reason: Option<CallEndReason>,
    pub created_at: String,
    pub updated_at: String,
    pub participants: Vec<CallParticipant>,
}

/// A call as one viewer sees it over HTTP.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    #[serde(flatten)]
    pub snapshot: CallSnapshot,
    /// The viewer's own participant state; `None` when the viewer has no row.
    pub my_state: Option<CallParticipantState>,
    /// `true` only while the call is live and the viewer's own row rings silently.
    pub is_silent: bool,
}

/// Validated input of `POST /v1/calls`. The service rejects a nil `conversation_id` or `client_id`
/// with `invalid_request` naming `/conversationId` or `/clientId`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StartCallInput {
    pub conversation_id: Uuid,
    pub media_kind: CallMediaKind,
    pub client_id: Uuid,
}

/// What `start_call` did: `created` is `false` when the caller joined the conversation's live call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartedCall {
    pub call: Call,
    pub created: bool,
}
