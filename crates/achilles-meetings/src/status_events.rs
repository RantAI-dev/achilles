//! Outbox writers for meeting status frames (docs/calendar-meetings.md "Meetings").
//!
//! The caller has just written `meetings.status` in its transaction. These helpers read the row
//! back inside that same transaction and insert the frames there, so the payload is what the
//! transaction commits, and a rollback of the transaction drops the frames too. The PostgreSQL
//! suite checks this for a `start_call` that fails after its status write
//! (`rolled_back_start_call_writes_no_status_frame`).

use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, insert_outbox_event};
use serde_json::json;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::error::MeetingError;
use crate::invite_events::emit_roster_changed;

/// Every `(participant_org_id, user_id)` row of the meeting, in every admission state.
// A rejected participant keeps its row and still gets the frame: the list shows a meeting to any
// participant row, and the payload carries no title.
async fn participant_recipients(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<Vec<(Uuid, Uuid)>, MeetingError> {
    let rows = sqlx::query(
        "SELECT participant_org_id, user_id FROM meeting_participants \
         WHERE meeting_id = $1 ORDER BY participant_org_id ASC, user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut recipients = Vec::with_capacity(rows.len());
    for row in &rows {
        recipients.push((row.try_get("participant_org_id")?, row.try_get("user_id")?));
    }
    Ok(recipients)
}

/// One `meeting.status_changed` row per participant row, actor included, each addressed in the
/// participant's own org (a cross-org call meeting has `org_id` NULL).
pub(crate) async fn emit_status_changed(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<(), MeetingError> {
    let row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT status, \
                to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                {}, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM meetings WHERE id = $1",
        crate::queries::derived_end_reason_expr("")
    )))
    .bind(meeting_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| MeetingError::Internal { cause: "meeting missing for status_changed".to_owned(), retry: achilles_core::error::RetryClass::Refused })?;

    let payload = json!({
        "meetingId": meeting_id.hyphenated().to_string(),
        "status": row.try_get::<String, _>("status")?,
        "startedAt": row.try_get::<Option<String>, _>("started_at")?,
        "endedAt": row.try_get::<Option<String>, _>("ended_at")?,
        "endReason": row.try_get::<Option<String>, _>("end_reason")?,
        "updatedAt": row.try_get::<String, _>("updated_at")?,
    });

    for (org_id, user_id) in participant_recipients(conn, meeting_id).await? {
        insert_outbox_event(
            conn,
            &NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: Some(org_id),
                event_type: "meeting.status_changed".to_owned(),
                aggregate_type: "meeting".to_owned(),
                aggregate_id: meeting_id,
                delivery_mode: DeliveryMode::Targeted,
                target: Some((org_id, user_id)),
                payload: payload.clone(),
            },
        )
        .await
        .map_err(|err| MeetingError::Internal {
            cause: err.to_string(),
            retry: match &err {
                achilles_db::outbox::OutboxError::Db(db) => achilles_db::retry_class(db),
                _ => achilles_core::error::RetryClass::Refused,
            },
        })?;
    }
    Ok(())
}

/// One `meeting.roster_changed` row per participant row, actor included, for lobby admission
/// changes (admit, deny, knock, lobby toggle). The invite path keeps its own audience rule.
pub(crate) async fn emit_roster_changed_to_all(
    conn: &mut PgConnection,
    meeting_id: Uuid,
) -> Result<(), MeetingError> {
    for (org_id, user_id) in participant_recipients(conn, meeting_id).await? {
        emit_roster_changed(conn, org_id, meeting_id, user_id).await?;
    }
    Ok(())
}

/// One `meeting.settings_changed` row per participant row, actor included, when `is_chat_enabled`
/// changes.
pub(crate) async fn emit_settings_changed(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    is_chat_enabled: bool,
) -> Result<(), MeetingError> {
    let payload = json!({
        "meetingId": meeting_id.hyphenated().to_string(),
        "isChatEnabled": is_chat_enabled,
    });
    for (org_id, user_id) in participant_recipients(conn, meeting_id).await? {
        insert_outbox_event(
            conn,
            &NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: Some(org_id),
                event_type: "meeting.settings_changed".to_owned(),
                aggregate_type: "meeting".to_owned(),
                aggregate_id: meeting_id,
                delivery_mode: DeliveryMode::Targeted,
                target: Some((org_id, user_id)),
                payload: payload.clone(),
            },
        )
        .await
        .map_err(|err| MeetingError::Internal {
            cause: err.to_string(),
            retry: match &err {
                achilles_db::outbox::OutboxError::Db(db) => achilles_db::retry_class(db),
                _ => achilles_core::error::RetryClass::Refused,
            },
        })?;
    }
    Ok(())
}
