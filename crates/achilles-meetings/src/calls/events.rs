//! Outbox event writers for calls (docs/calendar-meetings.md "Calls").

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::types::{CallEndReason, CallMediaKind, CallSnapshot};
use crate::error::MeetingError;

fn map_outbox_err(err: OutboxError) -> MeetingError {
    MeetingError::Internal {
        cause: err.to_string(),
        retry: match &err {
            achilles_db::outbox::OutboxError::Db(db) => achilles_db::retry_class(db),
            _ => achilles_core::error::RetryClass::Refused,
        },
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RingStopReason {
    Answered,
    Declined,
    Cancelled,
    Missed,
    Revoked,
    Ended,
}

impl RingStopReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Answered => "answered",
            Self::Declined => "declined",
            Self::Cancelled => "cancelled",
            Self::Missed => "missed",
            Self::Revoked => "revoked",
            Self::Ended => "ended",
        }
    }

    pub const fn from_end_reason(reason: CallEndReason) -> Self {
        match reason {
            CallEndReason::Cancelled => Self::Cancelled,
            CallEndReason::Missed => Self::Missed,
            CallEndReason::Completed
            | CallEndReason::Declined
            | CallEndReason::Empty
            | CallEndReason::MaxDuration
            | CallEndReason::ConversationClosed => Self::Ended,
        }
    }
}

pub(crate) async fn emit_call_ringing(
    conn: &mut PgConnection,
    org_id: Uuid,
    conversation_id: Uuid,
    target_user_id: Uuid,
    snapshot: &CallSnapshot,
    is_silent: bool,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "call.ringing".to_owned(),
            aggregate_type: "conversation".to_owned(),
            aggregate_id: conversation_id,
            delivery_mode: DeliveryMode::Targeted,
            target: Some((org_id, target_user_id)),
            payload: json!({
                "call": snapshot,
                "isSilent": is_silent,
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}

pub(crate) async fn emit_call_ring_stopped(
    conn: &mut PgConnection,
    org_id: Uuid,
    conversation_id: Uuid,
    call_id: Uuid,
    target_user_id: Uuid,
    reason: RingStopReason,
    answered_client_id: Option<Uuid>,
) -> Result<(), MeetingError> {
    let client_id_val = answered_client_id.map(|id| id.hyphenated().to_string());
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "call.ring_stopped".to_owned(),
            aggregate_type: "conversation".to_owned(),
            aggregate_id: conversation_id,
            delivery_mode: DeliveryMode::Targeted,
            target: Some((org_id, target_user_id)),
            payload: json!({
                "callId": call_id.hyphenated().to_string(),
                "conversationId": conversation_id.hyphenated().to_string(),
                "reason": reason.as_str(),
                "answeredClientId": client_id_val,
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}

pub(crate) async fn emit_call_updated_aggregate(
    conn: &mut PgConnection,
    conv_org_id: Option<Uuid>,
    conversation_id: Uuid,
    snapshot: &CallSnapshot,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: conv_org_id,
            event_type: "call.updated".to_owned(),
            aggregate_type: "conversation".to_owned(),
            aggregate_id: conversation_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: json!({
                "call": snapshot,
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}

pub(crate) async fn emit_call_updated_targeted(
    conn: &mut PgConnection,
    conversation_id: Uuid,
    target_org_id: Uuid,
    target_user_id: Uuid,
    snapshot: &CallSnapshot,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(target_org_id),
            event_type: "call.updated".to_owned(),
            aggregate_type: "conversation".to_owned(),
            aggregate_id: conversation_id,
            delivery_mode: DeliveryMode::Targeted,
            target: Some((target_org_id, target_user_id)),
            payload: json!({
                "call": snapshot,
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}

pub(crate) async fn emit_call_missed(
    conn: &mut PgConnection,
    org_id: Uuid,
    conversation_id: Uuid,
    call_id: Uuid,
    initiator_id: Uuid,
    media_kind: CallMediaKind,
    target_user_id: Uuid,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "call.missed".to_owned(),
            aggregate_type: "conversation".to_owned(),
            aggregate_id: conversation_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: Some((org_id, target_user_id)),
            payload: json!({
                "callId": call_id.hyphenated().to_string(),
                "conversationId": conversation_id.hyphenated().to_string(),
                "initiatorId": initiator_id.hyphenated().to_string(),
                "mediaKind": media_kind.as_str(),
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}
