//! Scheduled job handlers for `calls.ring_timeout`, `calls.idle_timeout`, and
//! `calls.card_ended` (docs/calendar-meetings.md "Calls").

use std::sync::Arc;
use std::time::Duration;

use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, ScheduledJobHandler,
};
use achilles_message::mark_call_card_ended;
use serde::Deserialize;
use sqlx::PgConnection;
use uuid::Uuid;

use super::end::end_call_in_tx;
use super::events::{
    RingStopReason, emit_call_missed, emit_call_ring_stopped, emit_call_updated_aggregate,
};
use super::queries::{fetch_call_snapshot, lock_call_by_id, lock_counter};
use super::types::{CallEndReason, CallState};
use super::{KIND_CARD_ENDED, KIND_IDLE_TIMEOUT, KIND_RING_TIMEOUT};
use crate::media::MediaPlane;

const JOB_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RingTimeoutPayload {
    call_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdleTimeoutPayload {
    call_id: Uuid,
    idle_epoch: i32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CardEndedPayload {
    #[allow(dead_code, reason = "payload carries the call id for identification")]
    call_id: Uuid,
    message_id: Uuid,
}

/// Registers `calls.ring_timeout`, `calls.idle_timeout` and `calls.card_ended` on `registry`.
pub fn register_call_job_handlers(
    registry: JobRegistry,
    _media: Option<Arc<dyn MediaPlane>>,
) -> Result<JobRegistry, JobRegistryError> {
    registry
        .register(Arc::new(CallsRingTimeoutHandler))?
        .register(Arc::new(CallsIdleTimeoutHandler))?
        .register(Arc::new(CallsCardEndedHandler))
}

#[derive(Clone, Copy, Debug, Default)]
struct CallsRingTimeoutHandler;

impl ScheduledJobHandler for CallsRingTimeoutHandler {
    fn kind(&self) -> &'static str {
        KIND_RING_TIMEOUT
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
        Box::pin(async move { run_ring_timeout(conn, job).await })
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct CallsIdleTimeoutHandler;

impl ScheduledJobHandler for CallsIdleTimeoutHandler {
    fn kind(&self) -> &'static str {
        KIND_IDLE_TIMEOUT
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
        Box::pin(async move { run_idle_timeout(conn, job).await })
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct CallsCardEndedHandler;

impl ScheduledJobHandler for CallsCardEndedHandler {
    fn kind(&self) -> &'static str {
        KIND_CARD_ENDED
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
        Box::pin(async move { run_card_ended(conn, job).await })
    }
}

async fn run_ring_timeout(conn: &mut PgConnection, job: &DueJob) -> Result<(), JobError> {
    let payload: RingTimeoutPayload = serde_json::from_value(job.payload.clone())
        .map_err(|err| JobError::Permanent(format!("invalid ring_timeout payload: {err}")))?;

    let conv_id: Option<Uuid> =
        sqlx::query_scalar("SELECT conversation_id FROM calls WHERE id = $1")
            .bind(payload.call_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;

    let Some(conv_id) = conv_id else {
        return Ok(());
    };

    lock_counter(conn, conv_id)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;

    let Some(call) = lock_call_by_id(conn, payload.call_id)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?
    else {
        return Ok(());
    };

    match call.state {
        CallState::Ended => return Ok(()),
        CallState::Ringing => {
            end_call_in_tx(conn, call.id, CallEndReason::Missed, true)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            return Ok(());
        }
        CallState::Active => {}
    }

    let ringing_users: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT org_id, user_id FROM call_participants \
         WHERE call_id = $1 AND state = 'ringing' \
         ORDER BY user_id ASC \
         FOR UPDATE",
    )
    .bind(call.id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    if ringing_users.is_empty() {
        return Ok(());
    }

    sqlx::query(
        "UPDATE call_participants \
         SET state = 'missed', updated_at = now() \
         WHERE call_id = $1 AND state = 'ringing'",
    )
    .bind(call.id)
    .execute(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    sqlx::query("UPDATE calls SET updated_at = now() WHERE id = $1")
        .bind(call.id)
        .execute(&mut *conn)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;

    sqlx::query("SELECT id FROM meetings WHERE id = $1 FOR UPDATE")
        .bind(call.meeting_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;

    let ringing_orgs: Vec<Uuid> = ringing_users.iter().map(|(o, _)| *o).collect();
    let ringing_uids: Vec<Uuid> = ringing_users.iter().map(|(_, u)| *u).collect();
    sqlx::query(
        "UPDATE meeting_participants \
         SET admission_state = 'rejected', updated_at = now() \
         WHERE meeting_id = $1 \
           AND (participant_org_id, user_id) IN (SELECT * FROM UNNEST($2::uuid[], $3::uuid[]))",
    )
    .bind(call.meeting_id)
    .bind(&ringing_orgs)
    .bind(&ringing_uids)
    .execute(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    for (member_org_id, user_id) in &ringing_users {
        emit_call_ring_stopped(
            conn,
            *member_org_id,
            call.conversation_id,
            call.id,
            *user_id,
            RingStopReason::Missed,
            None,
        )
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
        emit_call_missed(
            conn,
            *member_org_id,
            call.conversation_id,
            call.id,
            call.initiator_user_id,
            call.media_kind,
            *user_id,
        )
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
    }

    let snapshot = fetch_call_snapshot(conn, call.id)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
    emit_call_updated_aggregate(conn, call.conv_org_id, call.conversation_id, &snapshot)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;

    Ok(())
}

async fn run_idle_timeout(conn: &mut PgConnection, job: &DueJob) -> Result<(), JobError> {
    let payload: IdleTimeoutPayload = serde_json::from_value(job.payload.clone())
        .map_err(|err| JobError::Permanent(format!("invalid idle_timeout payload: {err}")))?;

    let conv_id: Option<Uuid> =
        sqlx::query_scalar("SELECT conversation_id FROM calls WHERE id = $1")
            .bind(payload.call_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;

    let Some(conv_id) = conv_id else {
        return Ok(());
    };

    lock_counter(conn, conv_id)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;

    let Some(call) = lock_call_by_id(conn, payload.call_id)
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?
    else {
        return Ok(());
    };

    if call.state != CallState::Active || call.idle_epoch != payload.idle_epoch {
        return Ok(());
    }

    let meeting_status: Option<String> =
        sqlx::query_scalar("SELECT status FROM meetings WHERE id = $1 FOR UPDATE")
            .bind(call.meeting_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;

    if meeting_status.as_deref() == Some("idle") {
        end_call_in_tx(conn, call.id, CallEndReason::Empty, true)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
    }

    Ok(())
}

async fn run_card_ended(conn: &mut PgConnection, job: &DueJob) -> Result<(), JobError> {
    let payload: CardEndedPayload = serde_json::from_value(job.payload.clone())
        .map_err(|err| JobError::Permanent(format!("invalid card_ended payload: {err}")))?;

    match mark_call_card_ended(conn, payload.message_id).await {
        Ok(_) => Ok(()),
        Err(err) => Err(JobError::Retry(err.to_string())),
    }
}
