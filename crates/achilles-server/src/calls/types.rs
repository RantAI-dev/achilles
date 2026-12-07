//! Wire DTOs and OpenAPI schemas for `/v1/calls*`.

use achilles_meetings::calls::{
    Call, CallEndReason, CallMediaKind, CallParticipant, CallParticipantState, CallScope, CallState,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Audio or video call.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CallMediaKindSchema {
    Audio,
    Video,
}

impl From<CallMediaKindSchema> for CallMediaKind {
    fn from(kind: CallMediaKindSchema) -> Self {
        match kind {
            CallMediaKindSchema::Audio => Self::Audio,
            CallMediaKindSchema::Video => Self::Video,
        }
    }
}

impl From<CallMediaKind> for CallMediaKindSchema {
    fn from(kind: CallMediaKind) -> Self {
        match kind {
            CallMediaKind::Audio => Self::Audio,
            CallMediaKind::Video => Self::Video,
        }
    }
}

/// `direct` for a DM, `group` for a channel.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CallScopeSchema {
    Direct,
    Group,
}

impl From<CallScope> for CallScopeSchema {
    fn from(scope: CallScope) -> Self {
        match scope {
            CallScope::Direct => Self::Direct,
            CallScope::Group => Self::Group,
        }
    }
}

/// Call lifecycle state.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CallStateSchema {
    Ringing,
    Active,
    Ended,
}

impl From<CallState> for CallStateSchema {
    fn from(state: CallState) -> Self {
        match state {
            CallState::Ringing => Self::Ringing,
            CallState::Active => Self::Active,
            CallState::Ended => Self::Ended,
        }
    }
}

/// Reason a call ended.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CallEndReasonSchema {
    Completed,
    Missed,
    Declined,
    Cancelled,
    Empty,
    MaxDuration,
    ConversationClosed,
}

impl From<CallEndReason> for CallEndReasonSchema {
    fn from(reason: CallEndReason) -> Self {
        match reason {
            CallEndReason::Completed => Self::Completed,
            CallEndReason::Missed => Self::Missed,
            CallEndReason::Declined => Self::Declined,
            CallEndReason::Cancelled => Self::Cancelled,
            CallEndReason::Empty => Self::Empty,
            CallEndReason::MaxDuration => Self::MaxDuration,
            CallEndReason::ConversationClosed => Self::ConversationClosed,
        }
    }
}

/// Participant state on a call.
#[derive(Clone, Copy, Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CallParticipantStateSchema {
    Ringing,
    Joined,
    Declined,
    Missed,
    Left,
    Revoked,
}

impl From<CallParticipantState> for CallParticipantStateSchema {
    fn from(state: CallParticipantState) -> Self {
        match state {
            CallParticipantState::Ringing => Self::Ringing,
            CallParticipantState::Joined => Self::Joined,
            CallParticipantState::Declined => Self::Declined,
            CallParticipantState::Missed => Self::Missed,
            CallParticipantState::Left => Self::Left,
            CallParticipantState::Revoked => Self::Revoked,
        }
    }
}

/// Request body for `POST /v1/calls`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StartCallRequest {
    #[schema(value_type = String)]
    pub conversation_id: Uuid,
    pub media_kind: CallMediaKindSchema,
    #[schema(value_type = String)]
    pub client_id: Uuid,
}

/// Request body for `POST /v1/calls/{id}/accept`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AcceptCallRequest {
    #[schema(value_type = String)]
    pub client_id: Uuid,
}

/// Optional empty JSON body for `decline`, `cancel`, and `leave`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EmptyCallActionRequest {}

/// One participant on a call.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallParticipantResponse {
    pub user_id: String,
    pub state: CallParticipantStateSchema,
    #[schema(required = true)]
    pub joined_at: Option<String>,
    #[schema(required = true)]
    pub left_at: Option<String>,
}

impl From<CallParticipant> for CallParticipantResponse {
    fn from(participant: CallParticipant) -> Self {
        Self {
            user_id: participant.user_id.to_string(),
            state: CallParticipantStateSchema::from(participant.state),
            joined_at: participant.joined_at,
            left_at: participant.left_at,
        }
    }
}

/// Call resource returned by `/v1/calls*`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CallResponse {
    pub id: String,
    pub meeting_id: String,
    pub conversation_id: String,
    pub media_kind: CallMediaKindSchema,
    pub scope: CallScopeSchema,
    pub state: CallStateSchema,
    pub is_ringing_group: bool,
    pub initiator_id: String,
    #[schema(required = true)]
    pub ring_expires_at: Option<String>,
    #[schema(required = true)]
    pub answered_at: Option<String>,
    #[schema(required = true)]
    pub ended_at: Option<String>,
    #[schema(required = true)]
    pub end_reason: Option<CallEndReasonSchema>,
    pub created_at: String,
    pub updated_at: String,
    pub participants: Vec<CallParticipantResponse>,
    #[schema(required = true)]
    pub my_state: Option<CallParticipantStateSchema>,
    pub is_silent: bool,
}

impl From<Call> for CallResponse {
    fn from(call: Call) -> Self {
        let s = call.snapshot;
        Self {
            id: s.id.to_string(),
            meeting_id: s.meeting_id.to_string(),
            conversation_id: s.conversation_id.to_string(),
            media_kind: CallMediaKindSchema::from(s.media_kind),
            scope: CallScopeSchema::from(s.scope),
            state: CallStateSchema::from(s.state),
            is_ringing_group: s.is_ringing_group,
            initiator_id: s.initiator_id.to_string(),
            ring_expires_at: s.ring_expires_at,
            answered_at: s.answered_at,
            ended_at: s.ended_at,
            end_reason: s.end_reason.map(CallEndReasonSchema::from),
            created_at: s.created_at,
            updated_at: s.updated_at,
            participants: s
                .participants
                .into_iter()
                .map(CallParticipantResponse::from)
                .collect(),
            my_state: call.my_state.map(CallParticipantStateSchema::from),
            is_silent: call.is_silent,
        }
    }
}

/// Active calls list response (`nextCursor` is always `null`).
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActiveCallListResponse {
    pub data: Vec<CallResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}
