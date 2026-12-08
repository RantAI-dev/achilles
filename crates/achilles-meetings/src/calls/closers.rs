//! Cross-org call closer hooks and scheduled job handlers (`calls.contact_closed`,
//! `calls.member_deactivated`).

use std::sync::Arc;
use std::time::Duration;

use achilles_auth::{BoxFuture, ContactPairHook, ContactPairHookError};
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, NewScheduledJob,
    ScheduledJobHandler, schedule_job,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgConnection;
use tokio::sync::Notify;
use uuid::Uuid;

use crate::queries::db_now_ms;

/// `scheduled_jobs.kind` queued when an external contact pair is blocked or an accepted contact is removed.
pub const KIND_CONTACT_CLOSED: &str = "calls.contact_closed";
/// `scheduled_jobs.kind` queued when an organization membership is deactivated.
pub const KIND_MEMBER_DEACTIVATED: &str = "calls.member_deactivated";

const JOB_TIMEOUT: Duration = Duration::from_secs(10);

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
            let payload = json!({
                "a": { "orgId": a.0, "userId": a.1 },
                "b": { "orgId": b.0, "userId": b.1 },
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

/// Schedules a `calls.member_deactivated` job in `org_id` to run at `now()`.
pub(crate) async fn schedule_member_deactivated(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<(), sqlx::Error> {
    let run_at_ms = db_now_ms(conn).await?;
    let payload = json!({
        "orgId": org_id,
        "userId": user_id,
    });
    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: KIND_MEMBER_DEACTIVATED.to_owned(),
            run_at_ms,
            payload,
            dedupe_key: None,
        },
    )
    .await?;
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
        _conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let _payload: ContactClosedPayload = serde_json::from_value(job.payload.clone())
                .map_err(|err| {
                    JobError::Permanent(format!("invalid contact_closed payload: {err}"))
                })?;
            // Close logic comes in the next slice.
            Ok(())
        })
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
        _conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let _payload: MemberDeactivatedPayload = serde_json::from_value(job.payload.clone())
                .map_err(|err| {
                    JobError::Permanent(format!("invalid member_deactivated payload: {err}"))
                })?;
            // Close logic comes in the next slice.
            Ok(())
        })
    }
}
