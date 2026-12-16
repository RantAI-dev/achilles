//! Org membership tuples: written on invite, revoked on deactivate, restored on reactivate,
//! and backfilled for existing members by `contacts.org_member_backfill`.
//!
//! The tuples themselves come from the one pure function in achilles-auth, so invite,
//! deactivate, reactivate and backfill can never disagree about a role's tuples.

use std::str::FromStr;
use std::time::Duration;

use achilles_audit::{Actor, AuditContext};
use achilles_auth::OrgRole;
use achilles_db::jobs::{DueJob, JobContext, JobError, NewScheduledJob, ScheduledJobHandler};
use achilles_perm::{OrgId, PermError, PgTupleWriter};
use sqlx::PgConnection;
use uuid::Uuid;

/// The scheduled job kind that writes org tuples for members who joined before they existed.
pub const KIND_ORG_MEMBER_BACKFILL: &str = "contacts.org_member_backfill";

/// Members written per backfill run; one extra row is fetched to learn whether to reschedule.
const BACKFILL_BATCH: usize = 500;

/// Writes the org tuples of `role` for `user_id` on `conn` (the caller's transaction).
/// Existing tuples write nothing and no audit row.
pub(crate) async fn write_org_tuples(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
    ctx: &AuditContext,
) -> Result<(), PermError> {
    let org = OrgId::new(org_id)?;
    let tuples = achilles_auth::org_tuples::org_role_tuples(org_id, user_id, role)?;
    PgTupleWriter::write(conn, org, ctx, &tuples).await
}

/// Deletes the org tuples of `role` for `user_id` on `conn` (the caller's transaction),
/// emitting one `permission.revoked` outbox row per tuple that existed.
pub(crate) async fn revoke_org_tuples(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    role: OrgRole,
    ctx: &AuditContext,
) -> Result<(), PermError> {
    let org = OrgId::new(org_id)?;
    let tuples = achilles_auth::org_tuples::org_role_tuples(org_id, user_id, role)?;
    PgTupleWriter::delete(conn, org, ctx, &tuples).await
}

/// Handles `contacts.org_member_backfill`: writes the org tuples of up to 500 members per
/// run, keyset on `user_id` from the job payload, and reschedules itself while rows remain.
#[derive(Clone, Copy, Debug, Default)]
pub struct OrgMemberBackfillJob;

impl OrgMemberBackfillJob {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl ScheduledJobHandler for OrgMemberBackfillJob {
    fn kind(&self) -> &'static str {
        KIND_ORG_MEMBER_BACKFILL
    }

    fn timeout(&self) -> Duration {
        Duration::from_secs(30)
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move { run_backfill(conn, job, ctx).await })
    }
}

/// The keyset cursor of a backfill run. The migration's rows carry `{}`, so a missing
/// `afterUserId` reads as null, exactly like an explicit one.
fn after_user_id(job: &DueJob) -> Result<Option<Uuid>, JobError> {
    match job.payload.get("afterUserId") {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(serde_json::Value::String(text)) => Uuid::parse_str(text)
            .map(Some)
            .map_err(|err| JobError::Permanent(format!("invalid afterUserId: {err}"))),
        Some(_) => Err(JobError::Permanent(
            "afterUserId is not a string".to_owned(),
        )),
    }
}

async fn run_backfill(
    conn: &mut PgConnection,
    job: &DueJob,
    ctx: &JobContext,
) -> Result<(), JobError> {
    let after = after_user_id(job)?;
    // FOR SHARE, so a concurrent deactivation waits for this run to commit and the backfill
    // cannot re-add a tuple just revoked. `users.status` is deliberately not filtered: an
    // invited member who has not signed in still gets their tuples.
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT user_id, role FROM org_members \
         WHERE org_id = $1 AND deactivated_at IS NULL AND role <> 'guest' \
           AND ($2::uuid IS NULL OR user_id > $2) \
         ORDER BY user_id LIMIT $3 \
         FOR SHARE",
    )
    .bind(job.org_id)
    .bind(after)
    .bind(BACKFILL_BATCH as i64 + 1)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    let has_more = rows.len() > BACKFILL_BATCH;
    let batch = if has_more {
        rows.get(..BACKFILL_BATCH)
            .ok_or_else(|| JobError::Permanent("short backfill batch".to_owned()))?
    } else {
        rows.as_slice()
    };

    let audit = AuditContext {
        actor: Actor::system(),
        request_id: None,
    };
    for (user_id, role_text) in batch {
        let role = OrgRole::from_str(role_text)
            .map_err(|_| JobError::Permanent("unknown org role".to_owned()))?;
        write_org_tuples(conn, job.org_id, *user_id, role, &audit)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
    }

    if has_more {
        let last = batch
            .last()
            .map(|(user_id, _)| *user_id)
            .ok_or_else(|| JobError::Permanent("empty backfill batch".to_owned()))?;
        achilles_db::jobs::schedule_job(
            conn,
            &NewScheduledJob {
                id: Uuid::now_v7(),
                org_id: job.org_id,
                kind: KIND_ORG_MEMBER_BACKFILL.to_owned(),
                run_at_ms: ctx.now_ms,
                payload: serde_json::json!({ "afterUserId": last.to_string() }),
                dedupe_key: Some("all".to_owned()),
            },
        )
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
    }
    Ok(())
}
