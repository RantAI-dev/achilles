//! Cross-org call closer hooks and scheduled job handlers (`calls.contact_closed`,
//! `calls.member_deactivated`).

use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::{BoxFuture, ContactPairHook, ContactPairHookError};
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, NewScheduledJob,
    ScheduledJobHandler, schedule_job,
};
use achilles_message::ext_dm_key;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{PgConnection, Row};
use tokio::sync::Notify;
use uuid::Uuid;

use super::end::end_call_in_tx;
use super::events::emit_call_updated_aggregate;
use super::lifecycle::{handle_member_left, revoke_call_participant, revoke_meeting_access};
use super::queries::{CallRow, fetch_call_snapshot, lock_call_by_id, lock_counter};
use super::types::{CallEndReason, CallParticipantState, CallScope, CallState};
use crate::error::MeetingError;
use crate::queries::db_now_ms;

/// `scheduled_jobs.kind` queued when an external contact pair is blocked or an accepted contact is removed.
pub const KIND_CONTACT_CLOSED: &str = "calls.contact_closed";
/// `scheduled_jobs.kind` queued when an organization membership is deactivated.
pub const KIND_MEMBER_DEACTIVATED: &str = "calls.member_deactivated";

const JOB_TIMEOUT: Duration = Duration::from_secs(10);
/// Delay of the second `calls.member_deactivated` job. A call start that read the member as active
/// before the deactivation committed may commit after the first job ran; this one finds its rows.
const DEACTIVATION_FOLLOW_UP_MS: i64 = 15_000;

/// One `(org_id, user_id)` end of a closed external contact pair.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairEnd {
    pub org_id: Uuid,
    pub user_id: Uuid,
}

/// Payload for [`KIND_CONTACT_CLOSED`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactClosedPayload {
    pub a: PairEnd,
    pub b: PairEnd,
    /// `now()` of the closing transaction, in microseconds since the epoch. While the pair is not
    /// blocked, the job leaves a group call created after it alone: after a remove the two may
    /// ring each other in a group again.
    pub closed_at_us: i64,
}

/// Payload for [`KIND_MEMBER_DEACTIVATED`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberDeactivatedPayload {
    pub org_id: Uuid,
    pub user_id: Uuid,
}

/// [`ContactPairHook`] that schedules a `calls.contact_closed` job inside the contacts transaction
/// and wakes the job sweeper after commit.
#[derive(Clone, Debug, Default)]
pub struct CallsContactPairHook {
    wake: Option<Arc<Notify>>,
}

impl CallsContactPairHook {
    /// A hook that wakes the job sweeper waiting on `wake` after each committed close.
    #[must_use]
    pub fn with_wake(wake: Arc<Notify>) -> Self {
        Self { wake: Some(wake) }
    }
}

impl ContactPairHook for CallsContactPairHook {
    fn pair_closed<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        a: (Uuid, Uuid),
        b: (Uuid, Uuid),
    ) -> BoxFuture<'a, Result<(), ContactPairHookError>> {
        Box::pin(async move {
            let run_at_ms = db_now_ms(conn)
                .await
                .map_err(|err| ContactPairHookError(err.to_string()))?;
            let closed_at_us = db_now_us(conn)
                .await
                .map_err(|err| ContactPairHookError(err.to_string()))?;
            let payload = json!({
                "a": { "orgId": a.0, "userId": a.1 },
                "b": { "orgId": b.0, "userId": b.1 },
                "closedAtUs": closed_at_us,
            });
            schedule_job(
                conn,
                &NewScheduledJob {
                    id: Uuid::now_v7(),
                    org_id: a.0,
                    kind: KIND_CONTACT_CLOSED.to_owned(),
                    run_at_ms,
                    payload,
                    dedupe_key: None,
                },
            )
            .await
            .map_err(|err| ContactPairHookError(err.to_string()))?;
            Ok(())
        })
    }

    fn committed(&self) {
        if let Some(wake) = &self.wake {
            wake.notify_one();
        }
    }
}

/// Schedules two `calls.member_deactivated` jobs in `org_id`: one to run at `now()`, and a
/// follow-up [`DEACTIVATION_FOLLOW_UP_MS`] later for a call start that commits after the first.
pub(crate) async fn schedule_member_deactivated(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<(), sqlx::Error> {
    let now_ms = db_now_ms(conn).await?;
    let payload = json!({
        "orgId": org_id,
        "userId": user_id,
    });
    for run_at_ms in [now_ms, now_ms + DEACTIVATION_FOLLOW_UP_MS] {
        schedule_job(
            conn,
            &NewScheduledJob {
                id: Uuid::now_v7(),
                org_id,
                kind: KIND_MEMBER_DEACTIVATED.to_owned(),
                run_at_ms,
                payload: payload.clone(),
                dedupe_key: None,
            },
        )
        .await?;
    }
    Ok(())
}

/// Registers `calls.contact_closed` and `calls.member_deactivated` on `registry`.
pub(super) fn register_closer_job_handlers(
    registry: JobRegistry,
) -> Result<JobRegistry, JobRegistryError> {
    registry
        .register(Arc::new(CallsContactClosedHandler))?
        .register(Arc::new(CallsMemberDeactivatedHandler))
}

#[derive(Clone, Copy, Debug, Default)]
struct CallsContactClosedHandler;

impl ScheduledJobHandler for CallsContactClosedHandler {
    fn kind(&self) -> &'static str {
        KIND_CONTACT_CLOSED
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
        Box::pin(async move { run_contact_closed(conn, job).await })
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct CallsMemberDeactivatedHandler;

impl ScheduledJobHandler for CallsMemberDeactivatedHandler {
    fn kind(&self) -> &'static str {
        KIND_MEMBER_DEACTIVATED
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
        Box::pin(async move { run_member_deactivated(conn, job).await })
    }
}

/// Handles at most one live call of a closed contact pair. Runs inside the sweeper's transaction,
/// so it never opens one itself.
async fn run_contact_closed(conn: &mut PgConnection, job: &DueJob) -> Result<(), JobError> {
    let payload: ContactClosedPayload = serde_json::from_value(job.payload.clone())
        .map_err(|err| JobError::Permanent(format!("invalid contact_closed payload: {err}")))?;
    let (a, b) = (payload.a, payload.b);

    // A pair accepted again on both sides since the block or remove has nothing to close.
    if pair_contact_accepted(conn, a, b)
        .await
        .map_err(retry_sqlx)?
    {
        return Ok(());
    }

    // A blocked pair is never rung after the block commits (start reads the pair under the shared
    // pair lock), so every ring left between them is stale whenever its call started.
    let blocked = pair_blocked(conn, a, b).await.map_err(retry_sqlx)?;
    let candidates = contact_closed_candidates(conn, a, b, payload.closed_at_us, blocked)
        .await
        .map_err(retry_sqlx)?;
    let Some(&(call_id, conversation_id)) = candidates.first() else {
        return Ok(());
    };
    if candidates.len() == 2 {
        schedule_continuation(conn, job).await.map_err(retry_sqlx)?;
    }

    lock_counter(conn, conversation_id)
        .await
        .map_err(retry_meeting)?;
    let Some(call) = lock_call_by_id(conn, call_id)
        .await
        .map_err(retry_meeting)?
    else {
        return Ok(());
    };
    if call.state == CallState::Ended {
        return Ok(());
    }

    if call.scope == CallScope::Direct {
        end_call_in_tx(conn, call.id, CallEndReason::ConversationClosed, true)
            .await
            .map_err(retry_meeting)?;
        return Ok(());
    }
    close_group_contact(conn, &call, a, b)
        .await
        .map_err(retry_meeting)
}

/// Handles at most one live call of a deactivated member. Runs inside the sweeper's transaction.
async fn run_member_deactivated(conn: &mut PgConnection, job: &DueJob) -> Result<(), JobError> {
    let payload: MemberDeactivatedPayload = serde_json::from_value(job.payload.clone())
        .map_err(|err| JobError::Permanent(format!("invalid member_deactivated payload: {err}")))?;

    if !membership_deactivated(conn, payload.org_id, payload.user_id)
        .await
        .map_err(retry_sqlx)?
    {
        return Ok(());
    }

    let candidates = member_live_calls(conn, payload.org_id, payload.user_id)
        .await
        .map_err(retry_sqlx)?;
    let Some(&(call_id, conversation_id)) = candidates.first() else {
        return Ok(());
    };
    if candidates.len() == 2 {
        schedule_continuation(conn, job).await.map_err(retry_sqlx)?;
    }

    lock_counter(conn, conversation_id)
        .await
        .map_err(retry_meeting)?;
    let Some(call) = lock_call_by_id(conn, call_id)
        .await
        .map_err(retry_meeting)?
    else {
        return Ok(());
    };
    if call.state == CallState::Ended {
        return Ok(());
    }

    let audit = system_audit();
    handle_member_left(
        conn,
        &audit,
        call.conversation_id,
        payload.org_id,
        payload.user_id,
    )
    .await
    .map_err(|err| JobError::Retry(err.cause))
}

/// Revokes the other person's ringing row on a live group call that one of the pair started.
/// The call ends `cancelled` when it still rings and nobody else is ringing; otherwise the
/// aggregate `call.updated` goes out.
async fn close_group_contact(
    conn: &mut PgConnection,
    call: &CallRow,
    a: PairEnd,
    b: PairEnd,
) -> Result<(), MeetingError> {
    let initiator = (call.org_id, call.initiator_user_id);
    let other = if initiator == (a.org_id, a.user_id) {
        b
    } else if initiator == (b.org_id, b.user_id) {
        a
    } else {
        return Ok(());
    };

    let cp_row = sqlx::query(
        "SELECT id, state FROM call_participants \
         WHERE call_id = $1 AND org_id = $2 AND user_id = $3 \
         FOR UPDATE",
    )
    .bind(call.id)
    .bind(other.org_id)
    .bind(other.user_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(cp_row) = cp_row else {
        return Ok(());
    };
    let state: String = cp_row.try_get("state")?;
    if state != CallParticipantState::Ringing.as_str() {
        return Ok(());
    }

    let others_ringing: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM call_participants \
         WHERE call_id = $1 AND state = 'ringing' AND (org_id, user_id) <> ($2, $3))",
    )
    .bind(call.id)
    .bind(other.org_id)
    .bind(other.user_id)
    .fetch_one(&mut *conn)
    .await?;
    let will_end = call.state == CallState::Ringing && !others_ringing;

    let audit = system_audit();
    revoke_call_participant(conn, call, other.org_id, other.user_id, Some(&cp_row)).await?;
    revoke_meeting_access(conn, &audit, call, other.org_id, other.user_id, will_end).await?;

    if will_end {
        end_call_in_tx(conn, call.id, CallEndReason::Cancelled, true).await?;
    } else {
        let snapshot = fetch_call_snapshot(conn, call.id).await?;
        emit_call_updated_aggregate(conn, call.conv_org_id, call.conversation_id, &snapshot)
            .await?;
    }
    Ok(())
}

/// True when either side has a `blocked` `contact_connections` row for the other.
async fn pair_blocked(
    conn: &mut PgConnection,
    a: PairEnd,
    b: PairEnd,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM contact_connections \
             WHERE status = 'blocked' \
               AND ((org_id, user_id, contact_org_id, contact_user_id) = ($1, $2, $3, $4) \
                 OR (org_id, user_id, contact_org_id, contact_user_id) = ($3, $4, $1, $2)) \
         )",
    )
    .bind(a.org_id)
    .bind(a.user_id)
    .bind(b.org_id)
    .bind(b.user_id)
    .fetch_one(&mut *conn)
    .await
}

/// True when both `contact_connections` rows between the pairs are `accepted`.
async fn pair_contact_accepted(
    conn: &mut PgConnection,
    a: PairEnd,
    b: PairEnd,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 \
             FROM contact_connections c1 \
             JOIN contact_connections c2 \
               ON c2.org_id = c1.contact_org_id \
              AND c2.user_id = c1.contact_user_id \
              AND c2.contact_org_id = c1.org_id \
              AND c2.contact_user_id = c1.user_id \
              AND c2.status = 'accepted' \
             WHERE c1.org_id = $1 AND c1.user_id = $2 \
               AND c1.contact_org_id = $3 AND c1.contact_user_id = $4 \
               AND c1.status = 'accepted' \
         )",
    )
    .bind(a.org_id)
    .bind(a.user_id)
    .bind(b.org_id)
    .bind(b.user_id)
    .fetch_one(&mut *conn)
    .await
}

/// Up to two live calls that `calls.contact_closed` clears: the pair's ext_dm call (none can start
/// once the pair is closed), or a live external group call that one of the pair started while the
/// other still rings. Unless the pair is `blocked`, a group call created after `closed_at_us` is
/// left alone, because a removed contact may be rung in a group. A group call that began just
/// before the close but waited on the pair lock is then revoked as well; both outcomes are states
/// the spec allows after a remove.
async fn contact_closed_candidates(
    conn: &mut PgConnection,
    a: PairEnd,
    b: PairEnd,
    closed_at_us: i64,
    blocked: bool,
) -> Result<Vec<(Uuid, Uuid)>, sqlx::Error> {
    let dm_key = ext_dm_key(a.org_id, a.user_id, b.org_id, b.user_id);
    sqlx::query_as(
        "SELECT cl.id, cl.conversation_id \
         FROM calls cl \
         JOIN conversations c ON c.id = cl.conversation_id \
         WHERE cl.state <> 'ended' \
           AND ( \
             (c.kind = 'ext_dm' AND c.dm_key = $5) \
             OR ( \
               c.kind = 'channel' AND c.is_external \
               AND ($7 OR (extract(epoch FROM cl.created_at) * 1000000)::bigint <= $6) \
               AND EXISTS (SELECT 1 FROM conversation_members m \
                           WHERE m.conversation_id = c.id AND m.org_id = $1 AND m.user_id = $2) \
               AND EXISTS (SELECT 1 FROM conversation_members m \
                           WHERE m.conversation_id = c.id AND m.org_id = $3 AND m.user_id = $4) \
               AND EXISTS ( \
                 SELECT 1 FROM call_participants cp \
                 WHERE cp.call_id = cl.id AND cp.state = 'ringing' \
                   AND ( \
                     ((cl.org_id, cl.initiator_user_id) = ($1, $2) \
                      AND (cp.org_id, cp.user_id) = ($3, $4)) \
                     OR ((cl.org_id, cl.initiator_user_id) = ($3, $4) \
                      AND (cp.org_id, cp.user_id) = ($1, $2)) \
                   ) \
               ) \
             ) \
           ) \
         ORDER BY cl.id ASC \
         LIMIT 2",
    )
    .bind(a.org_id)
    .bind(a.user_id)
    .bind(b.org_id)
    .bind(b.user_id)
    .bind(dm_key)
    .bind(closed_at_us)
    .bind(blocked)
    .fetch_all(&mut *conn)
    .await
}

/// True when the membership is deactivated or the user is not `active`. A missing membership
/// counts as not deactivated.
async fn membership_deactivated(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<bool, sqlx::Error> {
    let row: Option<bool> = sqlx::query_scalar(
        "SELECT om.deactivated_at IS NOT NULL OR u.status <> 'active' \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 AND om.user_id = $2",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.unwrap_or(false))
}

/// Up to two live calls where the deactivated person is still ringing or joined.
async fn member_live_calls(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Vec<(Uuid, Uuid)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT cl.id, cl.conversation_id \
         FROM calls cl \
         JOIN call_participants cp ON cp.call_id = cl.id \
         WHERE cl.state <> 'ended' \
           AND cp.org_id = $1 AND cp.user_id = $2 \
           AND cp.state IN ('ringing', 'joined') \
         ORDER BY cl.id ASC \
         LIMIT 2",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_all(&mut *conn)
    .await
}

/// Queues the same job again to run now, after one call was handled while another still matches.
async fn schedule_continuation(conn: &mut PgConnection, job: &DueJob) -> Result<(), sqlx::Error> {
    let run_at_ms = db_now_ms(conn).await?;
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id: job.org_id,
            kind: job.kind.clone(),
            run_at_ms,
            payload: job.payload.clone(),
            dedupe_key: None,
        },
    )
    .await?;
    Ok(())
}

/// The transaction's `now()` in microseconds, the precision of `timestamptz`.
async fn db_now_us(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT (extract(epoch FROM now()) * 1000000)::bigint")
        .fetch_one(&mut *conn)
        .await
}

fn system_audit() -> AuditContext {
    AuditContext {
        actor: Actor::system(),
        request_id: None,
    }
}

fn retry_sqlx(err: sqlx::Error) -> JobError {
    JobError::Retry(err.to_string())
}

fn retry_meeting(err: MeetingError) -> JobError {
    JobError::Retry(err.to_string())
}
