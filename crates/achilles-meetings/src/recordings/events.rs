//! Transactional outbox writers and aggregate delivery handler for meeting recordings.

use achilles_db::outbox::{
    ClaimedOutboxRow, Delivery, DeliveryMode, NewOutboxEvent, OutboxError, insert_outbox_event,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::types::{
    MeetingRecording, RecorderBackend, RecordingStatus, parse_meeting_recording_row,
};
use crate::error::MeetingError;
use crate::session_access::session_readers;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeetingRecordingReadyData<'a> {
    meeting_id: String,
    recording: &'a MeetingRecording,
}

const RECORDING_CHANGED: &str = "meeting.recording_changed";

/// What the pages get of an event. What a page may do with the devices and with an answer is this
/// server's answer, as in every response of the API, also for a row that another version of the
/// program wrote. Such a row does not say which recorder it is about, so `isOptIn` is only taken
/// away here, never given.
#[must_use]
pub fn recording_event_for_pages(event_type: &str, mut data: Value) -> Value {
    if event_type == RECORDING_CHANGED {
        if let Some(is_enforced) = data.get_mut("isConsentEnforced") {
            *is_enforced = json!(RecorderBackend::Rust.enforces_consent());
        }
        if let Some(is_opt_in) = data.get_mut("isOptIn") {
            *is_opt_in = json!(RecorderBackend::Rust.is_opt_in() && *is_opt_in == json!(true));
        }
    }
    data
}

/// Inserts targeted `meeting.recording_changed` outbox rows for every non-rejected participant of
/// the recording's meeting (host, admitted, pending, and waiting).
///
/// Precondition: caller holds the `meeting_recordings` row lock after writing its new status in the
/// same transaction.
pub(crate) async fn emit_recording_changed(
    conn: &mut PgConnection,
    recording_id: Uuid,
) -> Result<(), MeetingError> {
    let row = sqlx::query(
        "SELECT meeting_id, session_number, status, recorder_backend, started_by, \
                to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                end_reason, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM meeting_recordings \
         WHERE id = $1",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or_else(|| MeetingError::Internal { cause: "recording missing for recording_changed".to_owned(), retry: achilles_core::error::RetryClass::Refused })?;

    let meeting_id: Uuid = row.try_get("meeting_id")?;
    let session_number: i32 = row.try_get("session_number")?;
    let status_raw: String = row.try_get("status")?;
    let status = RecordingStatus::parse(&status_raw).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown recording status: {status_raw}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let backend_raw: String = row.try_get("recorder_backend")?;
    let backend = RecorderBackend::parse(&backend_raw).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown recorder backend: {backend_raw}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let started_by: Option<Uuid> = row.try_get("started_by")?;
    let started_at: String = row.try_get("started_at")?;
    let ended_at: Option<String> = row.try_get("ended_at")?;
    let end_reason: Option<String> = row.try_get("end_reason")?;
    let updated_at: String = row.try_get("updated_at")?;

    let payload = json!({
        "meetingId": meeting_id.hyphenated().to_string(),
        "recordingId": recording_id.hyphenated().to_string(),
        "sessionNumber": session_number,
        // A client knows the six statuses of the API: `composing` goes out as `processing`.
        "status": status.visible().as_str(),
        "isDeletable": status.is_deletable(),
        "isConsentEnforced": backend.enforces_consent(),
        "isOptIn": backend.is_opt_in(),
        "startedBy": started_by.map(|id| id.hyphenated().to_string()),
        "startedAt": started_at,
        "endedAt": ended_at,
        "endReason": end_reason,
        "updatedAt": updated_at,
    });

    let recipients: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT participant_org_id, user_id \
         FROM meeting_participants \
         WHERE meeting_id = $1 AND admission_state <> 'rejected' \
         ORDER BY participant_org_id ASC, user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(&mut *conn)
    .await?;

    for (org_id, user_id) in recipients {
        insert_outbox_event(
            conn,
            &NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: Some(org_id),
                event_type: RECORDING_CHANGED.to_owned(),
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

/// Inserts an aggregate `meeting.recording_ready` outbox row holding ids only; receivers are
/// resolved at delivery time via [`session_readers`].
///
/// Precondition: caller holds the `meeting_recordings` row lock after transitioning to `ready`.
pub(crate) async fn emit_recording_ready(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
    recording_id: Uuid,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "meeting.recording_ready".to_owned(),
            aggregate_type: "meeting".to_owned(),
            aggregate_id: meeting_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: json!({
                "meetingId": meeting_id.hyphenated().to_string(),
                "recordingId": recording_id.hyphenated().to_string(),
            }),
        },
    )
    .await
    .map_err(|err| MeetingError::Internal {
        cause: err.to_string(),
        retry: match &err {
            achilles_db::outbox::OutboxError::Db(db) => achilles_db::retry_class(db),
            _ => achilles_core::error::RetryClass::Refused,
        },
    })
}

/// Resolves current session readers for a `meeting.recording_ready` aggregate outbox row.
pub(crate) async fn deliver_recording_ready(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let Some(recording_id) = row
        .payload
        .get("recordingId")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        return Err(OutboxError::Handler(format!(
            "invalid payload for event type: {}",
            row.event_type
        )));
    };

    let rec_row = sqlx::query(
        "SELECT id, meeting_id, session_number, status, started_by, \
                to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
                to_char(ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                end_reason, duration_seconds, size_bytes, \
                (SELECT b.content_type FROM blobs b WHERE b.id = meeting_recordings.blob_id) AS content_type, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                false AS is_delayed, missing_people, missing_pictures \
         FROM meeting_recordings \
         WHERE id = $1",
    )
    .bind(recording_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(rec_row) = rec_row else {
        return Ok(Vec::new());
    };
    let recording = parse_meeting_recording_row(&rec_row)
        .map_err(|err| OutboxError::Handler(err.to_string()))?;

    if recording.meeting_id != row.aggregate_id {
        return Err(OutboxError::Handler(format!(
            "meeting mismatch for event type: {}",
            row.event_type
        )));
    }
    if recording.status != RecordingStatus::Ready {
        return Ok(Vec::new());
    }

    let readers = session_readers(conn, recording.meeting_id, recording.session_number).await?;
    if readers.is_empty() {
        return Ok(Vec::new());
    }

    let data = serde_json::to_value(MeetingRecordingReadyData {
        meeting_id: recording.meeting_id.hyphenated().to_string(),
        recording: &recording,
    })
    .map_err(|_| OutboxError::Handler(format!("serialize failed for {}", row.event_type)))?;

    Ok(readers
        .into_iter()
        .map(|(org_id, user_id)| Delivery {
            org_id,
            user_id,
            data: data.clone(),
        })
        .collect())
}

/// Inserts an aggregate `meeting.recording_deleted` outbox row holding ids and the session number
/// only. The recording row is gone by delivery, so receivers resolve from the session number.
///
/// Precondition: caller deletes the `meeting_recordings` row in the same transaction.
pub(crate) async fn emit_recording_deleted(
    conn: &mut PgConnection,
    org_id: Uuid,
    meeting_id: Uuid,
    recording_id: Uuid,
    session_number: i32,
) -> Result<(), MeetingError> {
    insert_outbox_event(
        conn,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(org_id),
            event_type: "meeting.recording_deleted".to_owned(),
            aggregate_type: "meeting".to_owned(),
            aggregate_id: meeting_id,
            delivery_mode: DeliveryMode::Aggregate,
            target: None,
            payload: json!({
                "meetingId": meeting_id.hyphenated().to_string(),
                "recordingId": recording_id.hyphenated().to_string(),
                "sessionNumber": session_number,
            }),
        },
    )
    .await
    .map_err(|err| MeetingError::Internal {
        cause: err.to_string(),
        retry: match &err {
            achilles_db::outbox::OutboxError::Db(db) => achilles_db::retry_class(db),
            _ => achilles_core::error::RetryClass::Refused,
        },
    })
}

/// Resolves current session readers for a `meeting.recording_deleted` aggregate outbox row. The
/// recording row is gone by delivery, so the session number in the payload names the readers.
pub(crate) async fn deliver_recording_deleted(
    conn: &mut PgConnection,
    row: &ClaimedOutboxRow,
) -> Result<Vec<Delivery>, OutboxError> {
    let recording_id = row
        .payload
        .get("recordingId")
        .and_then(Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok());
    let session_number = row
        .payload
        .get("sessionNumber")
        .and_then(Value::as_i64)
        .and_then(|raw| i32::try_from(raw).ok());
    let (Some(recording_id), Some(session_number)) = (recording_id, session_number) else {
        return Err(OutboxError::Handler(format!(
            "invalid payload for event type: {}",
            row.event_type
        )));
    };

    let readers = session_readers(conn, row.aggregate_id, session_number).await?;
    let data = json!({
        "meetingId": row.aggregate_id.hyphenated().to_string(),
        "recordingId": recording_id.hyphenated().to_string(),
    });
    Ok(readers
        .into_iter()
        .map(|(org_id, user_id)| Delivery {
            org_id,
            user_id,
            data: data.clone(),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_gets_the_answer_of_this_server_whoever_wrote_the_event() {
        let written = |is_enforced: bool| json!({ "recordingId": "r", "status": "recording", "isConsentEnforced": is_enforced });
        for is_enforced in [true, false] {
            assert_eq!(
                recording_event_for_pages("meeting.recording_changed", written(is_enforced)),
                written(false)
            );
        }
        for (written, sent) in [
            (json!(true), true),
            (json!(false), false),
            (json!("true"), false),
        ] {
            let data = recording_event_for_pages(
                "meeting.recording_changed",
                json!({ "isOptIn": written }),
            );
            assert_eq!(data, json!({ "isOptIn": sent }));
        }
        // Nothing is added, and no other event is touched.
        let without = json!({ "recordingId": "r" });
        assert_eq!(
            recording_event_for_pages("meeting.recording_changed", without.clone()),
            without
        );
        assert_eq!(
            recording_event_for_pages("meeting.updated", written(true)),
            written(true)
        );
    }
}
