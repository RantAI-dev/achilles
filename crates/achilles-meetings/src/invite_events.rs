//! Outbox writers for adding people to a meeting (docs/calendar-meetings.md "Meetings").

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MeetingError;

fn map_outbox_err(err: OutboxError) -> MeetingError {
    let retry = match &err {
        OutboxError::Db(db) => achilles_db::retry_class(db),
        _ => achilles_core::error::RetryClass::Refused,
    };
    MeetingError::Internal {
        cause: err.to_string(),
        retry,
    }
}

/// One `meeting.invited` row for a person the host added or re-invited. The notification source
/// turns it into one `meeting_invited` notification.
pub(crate) async fn emit_meeting_invited(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
    title: &str,
    inviter_id: Uuid,
    invitee_id: Uuid,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "meeting.invited".to_owned(),
            aggregate_type: "meeting".to_owned(),
            aggregate_id: meeting_id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: Some((org_id, invitee_id)),
            payload: json!({
                "meetingId": meeting_id.hyphenated().to_string(),
                "title": title,
                "inviterId": inviter_id.hyphenated().to_string(),
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}

/// One `meeting.roster_changed` frame for a participant who can see the meeting, so an open
/// meeting page refetches its roster.
pub(crate) async fn emit_roster_changed(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
    target_user_id: Uuid,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "meeting.roster_changed".to_owned(),
            aggregate_type: "meeting".to_owned(),
            aggregate_id: meeting_id,
            delivery_mode: DeliveryMode::Targeted,
            target: Some((org_id, target_user_id)),
            payload: json!({
                "meetingId": meeting_id.hyphenated().to_string(),
            }),
        },
    )
    .await
    .map_err(map_outbox_err)
}
