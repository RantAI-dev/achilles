//! Shared SQL queries and scheduled-job helpers for meetings.

use std::collections::HashMap;
use std::str::FromStr;

use achilles_auth::OrgRole;
use achilles_db::jobs::{NewScheduledJob, cancel_job, schedule_job};
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::admission::{AdmissionWrite, write_admission};
use crate::calls::queries::conversation_membership_from;
use crate::error::MeetingError;
use crate::recordings::{ActiveRecording, RecorderBackend, RecordingStatus};
use crate::types::{
    AdmissionState, EndReason, Meeting, MeetingDetail, MeetingKind, MeetingParticipant,
    MeetingStatus, ParticipantRole,
};
use crate::validation::MeetingCursor;

pub const KIND_REAP: &str = "meetings.reap";
pub const KIND_DELETE_ROOM: &str = "meetings.delete_room";
pub const KIND_REMOVE_PARTICIPANT: &str = "meetings.remove_participant";

pub(crate) const EMPTY_REAP_MS: i64 = 60_000;
pub(crate) const MAX_DURATION_MS: i64 = 12 * 3_600 * 1_000;

pub(crate) async fn db_now_ms(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT trunc(extract(epoch FROM now()) * 1000)::bigint")
        .fetch_one(&mut *conn)
        .await
}

/// The end reason a read answers, as a SQL expression aliased `end_reason` (`prefix` is
/// `""` or an alias plus a dot). A meeting ended by a whole-event cancel before it ever ran
/// stores `host_ended`, so a server that knows only the stored values can still read its
/// row; reads answer `event_cancelled` for it instead. A meeting live at the cancel keeps
/// its `started_at` when it closes, so it keeps its own stored reason.
pub(crate) fn derived_end_reason_expr(prefix: &str) -> String {
    format!(
        "CASE WHEN {prefix}status = 'ended' AND {prefix}cancelled_at IS NOT NULL \
                AND {prefix}started_at IS NULL \
         THEN 'event_cancelled' ELSE {prefix}end_reason END AS end_reason"
    )
}

pub(crate) fn reap_dedupe_key(meeting_id: Uuid, epoch: i32) -> String {
    format!("{meeting_id}:{epoch}")
}

pub(crate) async fn schedule_reap(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    host_org_id: Uuid,
    old_epoch: i32,
    new_epoch: i32,
    run_at_ms: i64,
) -> Result<(), sqlx::Error> {
    cancel_job(
        conn,
        host_org_id,
        KIND_REAP,
        &reap_dedupe_key(meeting_id, old_epoch),
    )
    .await?;

    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: host_org_id,
            kind: KIND_REAP.to_owned(),
            run_at_ms,
            payload: json!({
                "meetingId": meeting_id.hyphenated().to_string(),
                "reapEpoch": new_epoch,
            }),
            dedupe_key: Some(reap_dedupe_key(meeting_id, new_epoch)),
        },
    )
    .await?;

    Ok(())
}

pub(crate) async fn schedule_delete_room(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    host_org_id: Uuid,
    room_name: &str,
) -> Result<(), sqlx::Error> {
    let run_at_ms = db_now_ms(conn).await?;
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: host_org_id,
            kind: KIND_DELETE_ROOM.to_owned(),
            run_at_ms,
            payload: json!({
                "meetingId": meeting_id.hyphenated().to_string(),
                "roomName": room_name,
            }),
            dedupe_key: None,
        },
    )
    .await?;
    Ok(())
}

pub(crate) async fn schedule_remove_participant(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    host_org_id: Uuid,
    room_name: &str,
    identity: &str,
    skip_if_admitted: bool,
) -> Result<(), sqlx::Error> {
    let run_at_ms = db_now_ms(conn).await?;
    let payload = if skip_if_admitted {
        json!({
            "meetingId": meeting_id.hyphenated().to_string(),
            "roomName": room_name,
            "identity": identity,
            "skipIfAdmitted": true,
        })
    } else {
        json!({
            "meetingId": meeting_id.hyphenated().to_string(),
            "roomName": room_name,
            "identity": identity,
        })
    };
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: host_org_id,
            kind: KIND_REMOVE_PARTICIPANT.to_owned(),
            run_at_ms,
            payload,
            dedupe_key: None,
        },
    )
    .await?;
    Ok(())
}

pub(crate) async fn close_meeting_in_tx(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    host_org_id: Uuid,
    kind: MeetingKind,
    room_name: &str,
    old_epoch: i32,
    end_reason: EndReason,
) -> Result<(), MeetingError> {
    sqlx::query(
        "UPDATE meeting_participants \
         SET livekit_sid = NULL, connected_at = NULL, updated_at = now() \
         WHERE meeting_id = $1 AND connected_at IS NOT NULL",
    )
    .bind(meeting_id)
    .execute(&mut *conn)
    .await?;

    // A meeting whose calendar event was cancelled while live ends for good here instead of
    // returning to idle for the next occurrence.
    let is_cancelled: bool =
        sqlx::query_scalar("SELECT cancelled_at IS NOT NULL FROM meetings WHERE id = $1")
            .bind(meeting_id)
            .fetch_one(&mut *conn)
            .await?;

    if kind == MeetingKind::Scheduled && !is_cancelled {
        let new_epoch = old_epoch.saturating_add(1);
        let next_room_name = format!("m_{meeting_id}_{new_epoch}");
        let is_lobby_enabled: bool = sqlx::query_scalar(
            "UPDATE meetings \
             SET status = 'idle', started_at = NULL, empty_since = NULL, end_reason = NULL, \
                 is_locked = false, livekit_room_name = $2, \
                 reap_epoch = $3, updated_at = now() \
             WHERE id = $1 \
             RETURNING is_lobby_enabled",
        )
        .bind(meeting_id)
        .bind(&next_room_name)
        .bind(new_epoch)
        .fetch_one(&mut *conn)
        .await?;

        write_admission(
            conn,
            meeting_id,
            AdmissionWrite::ResetBetweenSessions { is_lobby_enabled },
        )
        .await?;
    } else {
        sqlx::query(
            "UPDATE meetings \
             SET status = 'ended', ended_at = now(), end_reason = $2, \
                 reap_epoch = reap_epoch + 1, updated_at = now() \
             WHERE id = $1",
        )
        .bind(meeting_id)
        .bind(end_reason.as_str())
        .execute(&mut *conn)
        .await?;
    }

    crate::recordings::stop_active_recording_in_tx(conn, meeting_id).await?;

    cancel_job(
        conn,
        host_org_id,
        KIND_REAP,
        &reap_dedupe_key(meeting_id, old_epoch),
    )
    .await?;

    crate::status_events::emit_status_changed(conn, meeting_id).await?;

    schedule_delete_room(conn, meeting_id, host_org_id, room_name).await?;
    Ok(())
}

pub(crate) async fn find_active_org_members(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_ids: &[Uuid],
    for_share: bool,
) -> Result<HashMap<Uuid, OrgRole>, MeetingError> {
    if user_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let sql = if for_share {
        "SELECT om.user_id, om.role \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 \
           AND om.user_id = ANY($2) \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active' \
         ORDER BY om.user_id ASC \
         FOR SHARE OF om"
    } else {
        "SELECT om.user_id, om.role \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 \
           AND om.user_id = ANY($2) \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active' \
         ORDER BY om.user_id ASC"
    };
    let rows = sqlx::query_as::<_, (Uuid, String)>(sql)
        .bind(org_id)
        .bind(user_ids)
        .fetch_all(&mut *conn)
        .await?;

    let mut map = HashMap::with_capacity(rows.len());
    for (uid, role_str) in rows {
        let role = OrgRole::from_str(&role_str).map_err(|_| MeetingError::Internal {
            cause: format!("unknown org role: {role_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        map.insert(uid, role);
    }
    Ok(map)
}

pub(crate) struct FetchedMeetingDetail {
    pub detail: MeetingDetail,
    pub is_cancelled: bool,
    pub now_ms: i64,
}

pub(crate) struct ListedMeetingRow {
    pub meeting: Meeting,
    pub is_cancelled: bool,
    pub now_ms: i64,
    pub cursor_ca: String,
}

const ACTIVE_RECORDING_COLS: &str = "\
    ar.id AS active_recording_id, \
    ar.session_number AS active_recording_session_number, \
    ar.status AS active_recording_status, \
    ar.started_by AS active_recording_started_by, \
    ar.started_at AS active_recording_started_at, \
    ar.updated_at AS active_recording_updated_at, \
    ar.recorder_backend AS active_recording_recorder_backend";

fn active_recording_lateral_join(
    meeting_alias: &str,
    caller_org_param: &str,
    caller_user_param: &str,
) -> String {
    format!(
        "LEFT JOIN LATERAL ( \
             SELECT r.id, r.session_number, r.status, r.started_by, r.recorder_backend, \
                    to_char(r.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
                    to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
             FROM meeting_recordings r \
             WHERE {meeting_alias}status = 'live' \
               AND {meeting_alias}kind <> 'call' \
               AND r.org_id = {meeting_alias}org_id \
               AND r.meeting_id = {meeting_alias}id \
               AND r.livekit_room_name = {meeting_alias}livekit_room_name \
               AND r.status IN ('starting', 'recording', 'stopping') \
               AND NOT EXISTS ( \
                   SELECT 1 FROM meeting_participants mp \
                   WHERE mp.meeting_id = {meeting_alias}id \
                     AND mp.participant_org_id = {caller_org_param} \
                     AND mp.user_id = {caller_user_param} \
                     AND mp.admission_state = 'rejected' \
               ) \
             ORDER BY r.created_at DESC, r.id DESC \
             LIMIT 1 \
         ) ar ON true"
    )
}

fn parse_active_recording_row(row: &PgRow) -> Result<Option<ActiveRecording>, MeetingError> {
    let Some(id) = row.try_get::<Option<Uuid>, _>("active_recording_id")? else {
        return Ok(None);
    };
    let session_number: Option<i32> = row.try_get("active_recording_session_number")?;
    let status_raw: Option<String> = row.try_get("active_recording_status")?;
    let started_by: Option<Uuid> = row.try_get("active_recording_started_by")?;
    let started_at: Option<String> = row.try_get("active_recording_started_at")?;
    let updated_at: Option<String> = row.try_get("active_recording_updated_at")?;
    let backend_raw: Option<String> = row.try_get("active_recording_recorder_backend")?;

    let status_str = status_raw.ok_or_else(|| MeetingError::Internal {
        cause: "active recording missing status".to_owned(),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let status = RecordingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown active recording status: {status_str}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let backend = backend_raw
        .as_deref()
        .and_then(RecorderBackend::parse)
        .ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown active recording backend: {backend_raw:?}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
    Ok(Some(ActiveRecording {
        id,
        session_number: session_number.ok_or_else(|| MeetingError::Internal {
            cause: "active recording missing session_number".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?,
        status,
        started_by,
        started_at: started_at.ok_or_else(|| MeetingError::Internal {
            cause: "active recording missing started_at".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?,
        updated_at: updated_at.ok_or_else(|| MeetingError::Internal {
            cause: "active recording missing updated_at".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })?,
        is_consent_enforced: backend.enforces_consent(),
        is_opt_in: backend.is_opt_in(),
    }))
}

pub(crate) async fn fetch_active_recording_for_meeting(
    pool: &PgPool,
    meeting_id: Uuid,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
) -> Result<Option<ActiveRecording>, MeetingError> {
    let sql = format!(
        "SELECT {ACTIVE_RECORDING_COLS} \
         FROM meetings m \
         {} \
         WHERE m.id = $1",
        active_recording_lateral_join("m.", "$2", "$3")
    );
    let maybe_row = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(meeting_id)
        .bind(caller_org_id)
        .bind(caller_user_id)
        .fetch_optional(pool)
        .await?;
    let Some(row) = maybe_row else {
        return Ok(None);
    };
    parse_active_recording_row(&row)
}

pub(crate) async fn fetch_meeting_detail(
    conn: &mut PgConnection,
    meeting_id: Uuid,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
) -> Result<Option<FetchedMeetingDetail>, MeetingError> {
    let maybe_row = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT m.id, m.kind, m.status, m.title, m.host_user_id, m.calendar_event_id, \
                m.conversation_id, m.is_lobby_enabled, m.is_locked, m.is_chat_enabled, \
                (m.cancelled_at IS NOT NULL) AS is_cancelled, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                to_char(m.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
                to_char(m.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                {}, \
                {ACTIVE_RECORDING_COLS}, \
                to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
         FROM meetings m \
         {} \
         WHERE m.id = $1 \
           AND ( \
               m.org_id = $2 \
               OR ( \
                   m.org_id IS NULL \
                   AND m.kind = 'call' \
                   AND EXISTS ( \
                       SELECT 1 FROM meeting_participants mp \
                       WHERE mp.meeting_id = m.id \
                         AND mp.participant_org_id = $2 \
                         AND mp.user_id = $3 \
                   ) \
               ) \
           )",
        derived_end_reason_expr("m."),
        active_recording_lateral_join("m.", "$2", "$3")
    )))
    .bind(meeting_id)
    .bind(caller_org_id)
    .bind(caller_user_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = maybe_row else {
        return Ok(None);
    };
    let meeting = parse_meeting_row(&row)?;
    let is_cancelled: bool = row.try_get("is_cancelled")?;
    let now_ms: i64 = row.try_get("now_ms")?;

    let p_rows = sqlx::query(
        "SELECT id, user_id, role, admission_state, (connected_at IS NOT NULL) AS is_connected \
         FROM meeting_participants \
         WHERE meeting_id = $1 \
         ORDER BY (role = 'host') DESC, user_id ASC",
    )
    .bind(meeting_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut participants = Vec::with_capacity(p_rows.len());
    for prow in p_rows {
        let role_str: String = prow.try_get("role")?;
        let adm_str: String = prow.try_get("admission_state")?;
        let role = ParticipantRole::parse(&role_str).ok_or_else(|| MeetingError::Internal {
            cause: format!("unknown participant role: {role_str}"),
            retry: achilles_core::error::RetryClass::Refused,
        })?;
        let admission_state =
            AdmissionState::parse(&adm_str).ok_or_else(|| MeetingError::Internal {
                cause: format!("unknown admission state: {adm_str}"),
                retry: achilles_core::error::RetryClass::Refused,
            })?;
        participants.push(MeetingParticipant {
            participant_id: prow.try_get("id")?,
            user_id: prow.try_get("user_id")?,
            role,
            admission_state,
            is_connected: prow.try_get("is_connected")?,
        });
    }

    Ok(Some(FetchedMeetingDetail {
        detail: MeetingDetail {
            meeting,
            participants,
        },
        is_cancelled,
        now_ms,
    }))
}

pub(crate) async fn list_meetings_page(
    pool: &PgPool,
    org_id: Uuid,
    user_id: Uuid,
    perm_ids: &[Uuid],
    cursor: Option<&MeetingCursor>,
    fetch_limit: i64,
) -> Result<Vec<ListedMeetingRow>, MeetingError> {
    let cursor_ca = cursor.map(|c| c.ca.as_str());
    let cursor_id = cursor.map(|c| c.id);

    let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT m.id, m.kind, m.status, m.title, m.host_user_id, m.calendar_event_id, \
                m.conversation_id, m.is_lobby_enabled, m.is_locked, m.is_chat_enabled, \
                (m.cancelled_at IS NOT NULL) AS is_cancelled, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                to_char(m.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS started_at, \
                to_char(m.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS ended_at, \
                {}, \
                {ACTIVE_RECORDING_COLS}, \
                to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_ca \
         FROM meetings m \
         {} \
         WHERE m.id = ANY($1) \
           AND (m.org_id = $2 OR (m.org_id IS NULL AND m.kind = 'call')) \
           AND EXISTS ( \
               SELECT 1 FROM meeting_participants mp \
               WHERE mp.meeting_id = m.id AND mp.participant_org_id = $2 AND mp.user_id = $3 \
           ) \
           AND ( \
               m.kind <> 'call' \
               OR ( \
                   m.conversation_id IS NOT NULL \
                   AND EXISTS (SELECT 1 {}) \
               ) \
           ) \
           AND ($4::text IS NULL OR (m.created_at, m.id) < ($4::timestamptz, $5::uuid)) \
         ORDER BY m.created_at DESC, m.id DESC \
         LIMIT $6",
        derived_end_reason_expr("m."),
        active_recording_lateral_join("m.", "$2", "$3"),
        conversation_membership_from("m.conversation_id", Some("$2"), Some("$3"))
    )))
    .bind(perm_ids)
    .bind(org_id)
    .bind(user_id)
    .bind(cursor_ca)
    .bind(cursor_id)
    .bind(fetch_limit)
    .fetch_all(pool)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let meeting = parse_meeting_row(&row)?;
        let is_cancelled: bool = row.try_get("is_cancelled")?;
        let now_ms: i64 = row.try_get("now_ms")?;
        let cursor_ca: String = row.try_get("cursor_ca")?;
        out.push(ListedMeetingRow {
            meeting,
            is_cancelled,
            now_ms,
            cursor_ca,
        });
    }
    Ok(out)
}

fn parse_meeting_row(row: &PgRow) -> Result<Meeting, MeetingError> {
    let kind_str: String = row.try_get("kind")?;
    let status_str: String = row.try_get("status")?;
    let end_reason_str: Option<String> = row.try_get("end_reason")?;

    let kind = MeetingKind::parse(&kind_str).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown meeting kind: {kind_str}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let status = MeetingStatus::parse(&status_str).ok_or_else(|| MeetingError::Internal {
        cause: format!("unknown meeting status: {status_str}"),
        retry: achilles_core::error::RetryClass::Refused,
    })?;
    let end_reason = end_reason_str
        .map(|s| {
            EndReason::parse(&s).ok_or_else(|| MeetingError::Internal {
                cause: format!("unknown end reason: {s}"),
                retry: achilles_core::error::RetryClass::Refused,
            })
        })
        .transpose()?;

    let active_recording = parse_active_recording_row(row)?;

    Ok(Meeting {
        id: row.try_get("id")?,
        kind,
        status,
        title: row.try_get("title")?,
        host_id: row.try_get("host_user_id")?,
        calendar_event_id: row.try_get("calendar_event_id")?,
        conversation_id: row.try_get("conversation_id")?,
        is_lobby_enabled: row.try_get("is_lobby_enabled")?,
        is_locked: row.try_get("is_locked")?,
        is_chat_enabled: row.try_get("is_chat_enabled")?,
        started_at: row.try_get("started_at")?,
        ended_at: row.try_get("ended_at")?,
        end_reason,
        schedule_state: None,
        expires_at: None,
        active_recording,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}
