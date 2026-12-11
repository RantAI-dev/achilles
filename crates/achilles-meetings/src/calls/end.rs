//! The single shared call-end transition (docs/calendar-meetings.md "Calls").

use achilles_message::{CallOutcome, CallSystemMessage, insert_call_system_message};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::events::{
    RingStopReason, emit_call_missed, emit_call_ring_stopped, emit_call_updated_aggregate,
};
use super::queries::{
    cancel_idle_timeout, cancel_ring_timeout, fetch_call_snapshot, schedule_card_ended,
};
use super::types::{CallEndReason, CallMediaKind, CallSnapshot};
use crate::error::MeetingError;
use crate::queries::close_meeting_in_tx;
use crate::types::{EndReason, MeetingKind};

/// Ends a live call inside the caller's transaction.
///
/// The caller must already hold the `chat_channel_counters` lock and the `calls` row lock
/// (`FOR UPDATE`) and have verified that the call is not already `ended`.
pub(crate) async fn end_call_in_tx(
    conn: &mut PgConnection,
    call_id: Uuid,
    reason: CallEndReason,
    emit_aggregate: bool,
) -> Result<CallSnapshot, MeetingError> {
    let updated = sqlx::query(
        "UPDATE calls \
         SET state = 'ended', ended_at = now(), end_reason = $2, updated_at = now() \
         WHERE id = $1 \
         RETURNING org_id, conversation_id, meeting_id, initiator_user_id, media_kind, \
                   card_message_id, idle_epoch, \
                   trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms, \
                   CASE WHEN answered_at IS NULL THEN NULL \
                        ELSE GREATEST(0, floor(extract(epoch FROM (ended_at - answered_at))))::bigint \
                   END AS duration_seconds",
    )
    .bind(call_id)
    .bind(reason.as_str())
    .fetch_one(&mut *conn)
    .await?;

    let org_id: Uuid = updated.try_get("org_id")?;
    let conversation_id: Uuid = updated.try_get("conversation_id")?;
    let conv_org_id: Option<Uuid> =
        sqlx::query_scalar("SELECT org_id FROM conversations WHERE id = $1")
            .bind(conversation_id)
            .fetch_one(&mut *conn)
            .await?;
    let meeting_id: Uuid = updated.try_get("meeting_id")?;
    let initiator_user_id: Uuid = updated.try_get("initiator_user_id")?;
    let media_kind_str: String = updated.try_get("media_kind")?;
    let media_kind = CallMediaKind::parse(&media_kind_str)
        .ok_or_else(|| MeetingError::Internal(format!("unknown media_kind: {media_kind_str}")))?;
    let card_message_id: Option<Uuid> = updated.try_get("card_message_id")?;
    let idle_epoch: i32 = updated.try_get("idle_epoch")?;
    let now_ms: i64 = updated.try_get("now_ms")?;
    let duration_seconds: Option<i64> = updated.try_get("duration_seconds")?;

    // Lock order: call_participants (sorted by user_id).
    let ringing_users: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT org_id, user_id FROM call_participants \
         WHERE call_id = $1 AND state = 'ringing' \
         ORDER BY user_id ASC \
         FOR UPDATE",
    )
    .bind(call_id)
    .fetch_all(&mut *conn)
    .await?;

    if !ringing_users.is_empty() {
        sqlx::query(
            "UPDATE call_participants \
             SET state = 'missed', updated_at = now() \
             WHERE call_id = $1 AND state = 'ringing'",
        )
        .bind(call_id)
        .execute(&mut *conn)
        .await?;

        let stop_reason = RingStopReason::from_end_reason(reason);
        for (member_org_id, user_id) in &ringing_users {
            emit_call_ring_stopped(
                conn,
                *member_org_id,
                conversation_id,
                call_id,
                *user_id,
                stop_reason,
                None,
            )
            .await?;
            if reason != CallEndReason::ConversationClosed {
                emit_call_missed(
                    conn,
                    *member_org_id,
                    conversation_id,
                    call_id,
                    initiator_user_id,
                    media_kind,
                    *user_id,
                )
                .await?;
            }
        }
    }

    cancel_ring_timeout(conn, call_id, org_id).await?;
    cancel_idle_timeout(conn, call_id, org_id, idle_epoch).await?;

    if reason != CallEndReason::ConversationClosed {
        let outcome = match (reason, duration_seconds) {
            (CallEndReason::Declined, _) => CallOutcome::Declined,
            (_, Some(duration_seconds)) => CallOutcome::Ended { duration_seconds },
            (_, None) => CallOutcome::Missed,
        };
        insert_call_system_message(
            conn,
            CallSystemMessage {
                conversation_id,
                initiator_org_id: org_id,
                initiator_id: initiator_user_id,
                media_kind: media_kind.as_str(),
                outcome,
            },
        )
        .await
        .map_err(|err| MeetingError::Internal(err.to_string()))?;
    }

    if let Some(msg_id) = card_message_id {
        schedule_card_ended(conn, call_id, org_id, msg_id, now_ms).await?;
    }

    let snapshot = fetch_call_snapshot(conn, call_id).await?;
    if emit_aggregate {
        emit_call_updated_aggregate(conn, conv_org_id, conversation_id, &snapshot).await?;
    }

    // Lock order: meetings -> meeting_participants (sorted by user_id).
    let m_row = sqlx::query(
        "SELECT host_org_id, status, livekit_room_name, reap_epoch \
         FROM meetings \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(meeting_id)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(m_row) = m_row {
        let host_org_id: Uuid = m_row.try_get("host_org_id")?;
        let status: String = m_row.try_get("status")?;
        let room_name: String = m_row.try_get("livekit_room_name")?;
        let reap_epoch: i32 = m_row.try_get("reap_epoch")?;

        if !ringing_users.is_empty() {
            let ringing_orgs: Vec<Uuid> = ringing_users.iter().map(|(o, _)| *o).collect();
            let ringing_uids: Vec<Uuid> = ringing_users.iter().map(|(_, u)| *u).collect();
            sqlx::query(
                "UPDATE meeting_participants \
                 SET admission_state = 'rejected', updated_at = now() \
                 WHERE meeting_id = $1 \
                   AND (participant_org_id, user_id) IN (SELECT * FROM UNNEST($2::uuid[], $3::uuid[]))",
            )
            .bind(meeting_id)
            .bind(&ringing_orgs)
            .bind(&ringing_uids)
            .execute(&mut *conn)
            .await?;
        }

        let meeting_end_reason = match reason {
            CallEndReason::Empty => EndReason::Empty,
            CallEndReason::MaxDuration => EndReason::MaxDuration,
            CallEndReason::Completed
            | CallEndReason::Missed
            | CallEndReason::Declined
            | CallEndReason::Cancelled
            | CallEndReason::ConversationClosed => EndReason::HostEnded,
        };

        match status.as_str() {
            "live" => {
                close_meeting_in_tx(
                    conn,
                    meeting_id,
                    host_org_id,
                    MeetingKind::Call,
                    &room_name,
                    reap_epoch,
                    meeting_end_reason,
                )
                .await?;
            }
            "idle" => {
                sqlx::query(
                    "UPDATE meetings \
                     SET status = 'ended', ended_at = now(), end_reason = $2, updated_at = now() \
                     WHERE id = $1",
                )
                .bind(meeting_id)
                .bind(meeting_end_reason.as_str())
                .execute(&mut *conn)
                .await?;
                crate::status_events::emit_status_changed(conn, meeting_id).await?;
            }
            _ => {}
        }
    }

    Ok(snapshot)
}
