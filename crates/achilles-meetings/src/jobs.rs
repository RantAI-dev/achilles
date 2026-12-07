//! Scheduled job handlers for `meetings.reap`, `meetings.delete_room`, and
//! `meetings.remove_participant`.

use std::sync::Arc;
use std::time::Duration;

use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, ScheduledJobHandler,
};
use serde::Deserialize;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::media::{MediaError, MediaPlane};
use crate::queries::{
    EMPTY_REAP_MS, KIND_DELETE_ROOM, KIND_REAP, KIND_REMOVE_PARTICIPANT, MAX_DURATION_MS,
    close_meeting_in_tx, schedule_reap,
};
use crate::types::{EndReason, MeetingKind};

const JOB_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReapPayload {
    meeting_id: Uuid,
    reap_epoch: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteRoomPayload {
    meeting_id: Uuid,
    room_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoveParticipantPayload {
    meeting_id: Uuid,
    room_name: String,
    identity: String,
    #[serde(default)]
    skip_if_admitted: bool,
}

/// Registers all three meetings job handlers onto `registry`.
pub fn register_job_handlers(
    registry: JobRegistry,
    media: Option<Arc<dyn MediaPlane>>,
) -> Result<JobRegistry, JobRegistryError> {
    registry
        .register(Arc::new(MeetingsReapHandler))?
        .register(Arc::new(MeetingsDeleteRoomHandler::new(media.clone())))?
        .register(Arc::new(MeetingsRemoveParticipantHandler::new(media)))
}

/// Reaps live meetings that have exceeded 12 h or been empty for 60 s.
#[derive(Clone, Copy, Debug, Default)]
pub struct MeetingsReapHandler;

impl ScheduledJobHandler for MeetingsReapHandler {
    fn kind(&self) -> &'static str {
        KIND_REAP
    }

    fn timeout(&self) -> Duration {
        JOB_TIMEOUT
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move { run_reap(conn, job, ctx).await })
    }
}

async fn run_reap(conn: &mut PgConnection, job: &DueJob, ctx: &JobContext) -> Result<(), JobError> {
    let payload: ReapPayload = serde_json::from_value(job.payload.clone())
        .map_err(|err| JobError::Permanent(format!("invalid reap payload: {err}")))?;

    let pre = sqlx::query("SELECT kind, conversation_id FROM meetings WHERE id = $1")
        .bind(payload.meeting_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;

    let Some(pre_row) = pre else {
        return Ok(());
    };
    let pre_kind: String = pre_row
        .try_get("kind")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let pre_conv_id: Option<Uuid> = pre_row
        .try_get("conversation_id")
        .map_err(|err| JobError::Retry(err.to_string()))?;

    let mut live_call_id: Option<Uuid> = None;
    if pre_kind == MeetingKind::Call.as_str()
        && let Some(conv_id) = pre_conv_id
    {
        crate::calls::queries::lock_counter(conn, conv_id)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
        if let Some(call_row) =
            crate::calls::queries::lock_call_by_meeting(conn, payload.meeting_id)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?
            && call_row.state != crate::calls::CallState::Ended
        {
            live_call_id = Some(call_row.id);
        }
    }

    let m_row = sqlx::query(
        "SELECT host_org_id, kind, status, livekit_room_name, reap_epoch, \
                trunc(extract(epoch FROM started_at) * 1000)::bigint AS started_at_ms, \
                trunc(extract(epoch FROM empty_since) * 1000)::bigint AS empty_since_ms \
         FROM meetings \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(payload.meeting_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    let Some(m_row) = m_row else {
        return Ok(());
    };
    let host_org_id: Uuid = m_row
        .try_get("host_org_id")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let kind_str: String = m_row
        .try_get("kind")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let status: String = m_row
        .try_get("status")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let room_name: String = m_row
        .try_get("livekit_room_name")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let reap_epoch: i32 = m_row
        .try_get("reap_epoch")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let started_at_ms: Option<i64> = m_row
        .try_get("started_at_ms")
        .map_err(|err| JobError::Retry(err.to_string()))?;
    let empty_since_ms: Option<i64> = m_row
        .try_get("empty_since_ms")
        .map_err(|err| JobError::Retry(err.to_string()))?;

    if status != "live" || reap_epoch != payload.reap_epoch {
        return Ok(());
    }

    let kind = MeetingKind::parse(&kind_str)
        .ok_or_else(|| JobError::Permanent(format!("unknown meeting kind: {kind_str}")))?;
    let started_ms = started_at_ms
        .ok_or_else(|| JobError::Permanent("live meeting missing started_at".to_owned()))?;
    let max_deadline_ms = started_ms.saturating_add(MAX_DURATION_MS);

    let has_connected: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM meeting_participants \
             WHERE meeting_id = $1 AND connected_at IS NOT NULL \
         )",
    )
    .bind(payload.meeting_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    if ctx.now_ms >= max_deadline_ms {
        if let Some(call_id) = live_call_id {
            crate::calls::end::end_call_in_tx(
                conn,
                call_id,
                crate::calls::CallEndReason::MaxDuration,
                true,
            )
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
        } else {
            close_meeting_in_tx(
                conn,
                payload.meeting_id,
                host_org_id,
                kind,
                &room_name,
                reap_epoch,
                EndReason::MaxDuration,
            )
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
        }
        return Ok(());
    }

    if !has_connected {
        let empty_ms = empty_since_ms.unwrap_or(ctx.now_ms);
        let empty_deadline_ms = empty_ms.saturating_add(EMPTY_REAP_MS);
        if ctx.now_ms >= empty_deadline_ms {
            if let Some(call_id) = live_call_id {
                crate::calls::end::end_call_in_tx(
                    conn,
                    call_id,
                    crate::calls::CallEndReason::Empty,
                    true,
                )
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            } else {
                close_meeting_in_tx(
                    conn,
                    payload.meeting_id,
                    host_org_id,
                    kind,
                    &room_name,
                    reap_epoch,
                    EndReason::Empty,
                )
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            }
            return Ok(());
        }

        let next_epoch = reap_epoch.saturating_add(1);
        sqlx::query("UPDATE meetings SET reap_epoch = $2, updated_at = now() WHERE id = $1")
            .bind(payload.meeting_id)
            .bind(next_epoch)
            .execute(&mut *conn)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
        schedule_reap(
            conn,
            payload.meeting_id,
            host_org_id,
            reap_epoch,
            next_epoch,
            empty_deadline_ms.min(max_deadline_ms),
        )
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
        return Ok(());
    }

    let next_epoch = reap_epoch.saturating_add(1);
    sqlx::query("UPDATE meetings SET reap_epoch = $2, updated_at = now() WHERE id = $1")
        .bind(payload.meeting_id)
        .bind(next_epoch)
        .execute(&mut *conn)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
    schedule_reap(
        conn,
        payload.meeting_id,
        host_org_id,
        reap_epoch,
        next_epoch,
        max_deadline_ms,
    )
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;
    Ok(())
}

/// Deletes a LiveKit room when the meeting is no longer `live`.
#[derive(Clone)]
pub struct MeetingsDeleteRoomHandler {
    media: Option<Arc<dyn MediaPlane>>,
}

impl MeetingsDeleteRoomHandler {
    #[must_use]
    pub fn new(media: Option<Arc<dyn MediaPlane>>) -> Self {
        Self { media }
    }
}

impl ScheduledJobHandler for MeetingsDeleteRoomHandler {
    fn kind(&self) -> &'static str {
        KIND_DELETE_ROOM
    }

    fn timeout(&self) -> Duration {
        JOB_TIMEOUT
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let payload: DeleteRoomPayload =
                serde_json::from_value(job.payload.clone()).map_err(|err| {
                    JobError::Permanent(format!("invalid delete_room payload: {err}"))
                })?;

            // The lock stays held through the DeleteRoom call on purpose: the first session reuses the
            // room name `m_{id}`, so a join that turned the meeting live between this read and the
            // call would have its room deleted. A join waits for at most the call's timeout instead.
            let row = sqlx::query(
                "SELECT status, livekit_room_name FROM meetings WHERE id = $1 FOR UPDATE",
            )
            .bind(payload.meeting_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;

            if let Some(row) = row {
                let status: String = row
                    .try_get("status")
                    .map_err(|err| JobError::Retry(err.to_string()))?;
                let current_room: String = row
                    .try_get("livekit_room_name")
                    .map_err(|err| JobError::Retry(err.to_string()))?;
                if status == "live" && current_room == payload.room_name {
                    return Ok(());
                }
            }

            let Some(media) = &self.media else {
                return Err(JobError::Retry("media plane is not configured".to_owned()));
            };

            match media.delete_room(&payload.room_name).await {
                Ok(()) | Err(MediaError::NotFound) => Ok(()),
                Err(err) => Err(JobError::Retry(err.to_string())),
            }
        })
    }
}

/// Removes a participant from a LiveKit room.
#[derive(Clone)]
pub struct MeetingsRemoveParticipantHandler {
    media: Option<Arc<dyn MediaPlane>>,
}

impl MeetingsRemoveParticipantHandler {
    #[must_use]
    pub fn new(media: Option<Arc<dyn MediaPlane>>) -> Self {
        Self { media }
    }
}

impl ScheduledJobHandler for MeetingsRemoveParticipantHandler {
    fn kind(&self) -> &'static str {
        KIND_REMOVE_PARTICIPANT
    }

    fn timeout(&self) -> Duration {
        JOB_TIMEOUT
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let payload: RemoveParticipantPayload = serde_json::from_value(job.payload.clone())
                .map_err(|err| {
                    JobError::Permanent(format!("invalid remove_participant payload: {err}"))
                })?;

            // Skip only when the person was re-admitted and has reconnected since the kick (the
            // kick cleared connected_at). A re-admitted person still on the pre-kick connection is
            // removed, or the database would call them disconnected while LiveKit keeps them in.
            if payload.skip_if_admitted
                && let Ok(participant_id) = Uuid::parse_str(&payload.identity)
            {
                let still_admitted: bool = sqlx::query_scalar(
                    "SELECT EXISTS ( \
                         SELECT 1 \
                         FROM meetings m \
                         JOIN meeting_participants mp ON mp.meeting_id = m.id \
                         JOIN org_members om \
                           ON om.org_id = mp.participant_org_id AND om.user_id = mp.user_id \
                         JOIN users u ON u.id = om.user_id \
                         WHERE m.id = $1 \
                           AND m.status = 'live' \
                           AND m.livekit_room_name = $2 \
                           AND mp.id = $3 \
                           AND mp.admission_state = 'admitted' \
                           AND mp.connected_at IS NOT NULL \
                           AND om.deactivated_at IS NULL \
                           AND u.status = 'active' \
                     )",
                )
                .bind(payload.meeting_id)
                .bind(&payload.room_name)
                .bind(participant_id)
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;

                if still_admitted {
                    return Ok(());
                }
            }

            let Some(media) = &self.media else {
                return Err(JobError::Retry("media plane is not configured".to_owned()));
            };

            match media
                .remove_participant(&payload.room_name, &payload.identity)
                .await
            {
                Ok(()) | Err(MediaError::NotFound) => Ok(()),
                Err(err) => Err(JobError::Retry(err.to_string())),
            }
        })
    }
}
