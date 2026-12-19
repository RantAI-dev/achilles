//! Creates a team's Workspace Space through the core provisioner port, and the
//! `contacts.team_space_backfill` job that gives pre-Workspace teams their Space.

use std::sync::Arc;
use std::time::Duration;

use achilles_core::team_space::{TeamSpaceError, TeamSpaceProvisioner, TeamSpaceRequest};
use achilles_core::workspace_hooks::HookActor;
use achilles_db::jobs::{DueJob, JobContext, JobError, NewScheduledJob, ScheduledJobHandler};
use sqlx::PgConnection;
use uuid::Uuid;

/// The scheduled job kind that provisions Spaces for teams created before Workspace existed.
pub const KIND_TEAM_SPACE_BACKFILL: &str = "contacts.team_space_backfill";

/// Teams provisioned per backfill run.
const BACKFILL_BATCH: i64 = 100;

fn failure(message: &str, is_retryable: bool) -> TeamSpaceError {
    TeamSpaceError {
        message: message.to_owned(),
        is_retryable,
    }
}

/// A database failure the caller may retry on a fresh transaction: anything except a refusal
/// of the data ([`achilles_db::refuses_row`]: SQLSTATE class 22, 23, 27 or P0) or a value that
/// cannot be decoded.
fn from_database(err: &sqlx::Error) -> TeamSpaceError {
    let retryable = !(achilles_db::refuses_row(err)
        || matches!(
            err,
            sqlx::Error::ColumnDecode { .. }
                | sqlx::Error::Decode(_)
                | sqlx::Error::TypeNotFound { .. }
        ));
    failure("team Space provisioning failed", retryable)
}

/// Creates the team's Space through the provisioner on the caller's transaction and, when one
/// comes back, points the team at it. Any error leaves the caller's transaction to roll back,
/// so a team and its Space commit or vanish together.
pub(crate) async fn provision_team_space(
    conn: &mut PgConnection,
    provisioner: &dyn TeamSpaceProvisioner<PgConnection>,
    org_id: Uuid,
    team_id: Uuid,
    team_name: &str,
    actor: &HookActor,
) -> Result<Option<Uuid>, TeamSpaceError> {
    let req = TeamSpaceRequest {
        org_id,
        team_id,
        team_name,
        actor,
    };
    let Some(space_id) = provisioner.create_team_space(&mut *conn, &req).await? else {
        return Ok(None);
    };
    sqlx::query("UPDATE teams SET default_space_id = $1 WHERE org_id = $2 AND id = $3")
        .bind(space_id)
        .bind(org_id)
        .bind(team_id)
        .execute(&mut *conn)
        .await
        .map_err(|err| from_database(&err))?;
    Ok(Some(space_id))
}

/// Handles `contacts.team_space_backfill`: one Space per team with `auto_space` and no
/// `default_space_id`, then reschedules itself while any remain.
pub struct TeamSpaceBackfillJob {
    provisioner: Arc<dyn TeamSpaceProvisioner<PgConnection>>,
}

impl TeamSpaceBackfillJob {
    #[must_use]
    pub fn new(provisioner: Arc<dyn TeamSpaceProvisioner<PgConnection>>) -> Self {
        Self { provisioner }
    }
}

impl ScheduledJobHandler for TeamSpaceBackfillJob {
    fn kind(&self) -> &'static str {
        KIND_TEAM_SPACE_BACKFILL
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
        Box::pin(async move { run_backfill(&*self.provisioner, conn, job, ctx).await })
    }
}

async fn run_backfill(
    provisioner: &dyn TeamSpaceProvisioner<PgConnection>,
    conn: &mut PgConnection,
    job: &DueJob,
    ctx: &JobContext,
) -> Result<(), JobError> {
    // Plain FOR UPDATE, no SKIP LOCKED: a second run waits on the team row until the first
    // commits, then the filter excludes the team it just gave a Space. Callers hold the team
    // row lock, so the provisioner's check-and-insert cannot race either.
    let teams: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT id, name FROM teams \
         WHERE org_id = $1 AND auto_space AND default_space_id IS NULL \
         ORDER BY id LIMIT $2 \
         FOR UPDATE",
    )
    .bind(job.org_id)
    .bind(BACKFILL_BATCH)
    .fetch_all(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;

    let actor = HookActor::system();
    for (team_id, name) in &teams {
        provision_team_space(conn, provisioner, job.org_id, *team_id, name, &actor)
            .await
            .map_err(|err| {
                if err.is_retryable {
                    JobError::Retry(err.message.clone())
                } else {
                    JobError::Permanent(err.message.clone())
                }
            })?;
    }

    // The sweeper marked this row completed before the handler ran, so the same dedupe key
    // is free for the continuation while teams remain.
    let more: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM teams \
         WHERE org_id = $1 AND auto_space AND default_space_id IS NULL)",
    )
    .bind(job.org_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(|err| JobError::Retry(err.to_string()))?;
    if more {
        achilles_db::jobs::schedule_job(
            conn,
            &NewScheduledJob {
                id: Uuid::now_v7(),
                org_id: job.org_id,
                kind: KIND_TEAM_SPACE_BACKFILL.to_owned(),
                run_at_ms: ctx.now_ms,
                payload: serde_json::json!({}),
                dedupe_key: Some("all".to_owned()),
            },
        )
        .await
        .map_err(|err| JobError::Retry(err.to_string()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;
    use std::fmt;

    use super::from_database;

    /// A database error that carries only a SQLSTATE code, as the server reports it.
    #[derive(Debug)]
    struct CodeError(&'static str);

    impl fmt::Display for CodeError {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "database error")
        }
    }

    impl std::error::Error for CodeError {}

    impl sqlx::error::DatabaseError for CodeError {
        fn message(&self) -> &str {
            "database error"
        }

        fn code(&self) -> Option<Cow<'_, str>> {
            Some(Cow::Borrowed(self.0))
        }

        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }

        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }

        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }

    fn database_error(code: &'static str) -> sqlx::Error {
        sqlx::Error::Database(Box::new(CodeError(code)))
    }

    #[test]
    fn a_failover_is_retryable_and_a_data_refusal_is_final() {
        assert!(
            from_database(&database_error("57P01")).is_retryable,
            "57P01 (admin shutdown / failover) clears on a fresh transaction"
        );
        assert!(
            !from_database(&database_error("23514")).is_retryable,
            "23514 (check violation) refuses the data on every retry"
        );
        assert!(
            !from_database(&sqlx::Error::Decode("bad value".into())).is_retryable,
            "a value the code cannot decode stays the same on a retry"
        );
    }
}
