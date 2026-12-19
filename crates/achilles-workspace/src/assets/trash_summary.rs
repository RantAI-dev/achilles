//! The `workspace.trash_summary` scheduled job and the one summary-write path
//! both the Empty Trash walk and that job share: scheduling is in `purge.rs`
//! next to the walk, recording the summary is here.

use std::sync::Arc;
use std::time::Duration;

use achilles_audit::{Actor, ActorType, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
use achilles_db::BoxFuture;
use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, RecoveryPolicy,
    ScheduledJobHandler,
};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::WorkspaceError;

/// The scheduled job one Empty Trash call with any candidate rows leaves behind, so
/// its summary survives the call however the call ends (see `TrashSummaryJob`).
pub const EMPTY_TRASH_SUMMARY_JOB_KIND: &str = "workspace.trash_summary";

/// How long after scheduling the summary job runs. The walk it covers is bounded
/// (see `EMPTY_TRASH_TIME_BUDGET` in `purge.rs`: the 10 s budget plus, after the
/// deadline, one started attempt whose lock waits are capped at 2 s each, one
/// probe page and the summary transaction — under the delay for any purgeable
/// asset), so normally the walk's own summary has landed and the job only
/// confirms it; no code handles the job running during a live walk, because the
/// bound keeps it from arising, and the advisory-lock interlock below makes the
/// overlap harmless if a pathological asset ever allows it. A dropped or cut
/// call leaves the job to write the summary.
pub(crate) const TRASH_SUMMARY_JOB_DELAY_MS: i64 = 180_000;

/// Counts one call's committed purges, read through the
/// `(org_id, actor_type, actor_id, created_at)` audit index with the call's time
/// range (epoch ms on the database clock) instead of scanning the org's whole
/// audit log for the call id in metadata. No skew margin widens the range: the
/// start is read from the database in the schedule transaction (or, for a job
/// payload an older server wrote, bounded by the job row's own database
/// `created_at` in the handler), every purge row of the call is created after
/// it on that same clock, and the call-id predicate is exact — the range only
/// bounds the index scan.
pub const TRASH_SUMMARY_PURGE_COUNT_SQL: &str = "SELECT count(*) FROM audit_logs \
     WHERE org_id = $1 AND actor_type = $2 AND actor_id = $3 \
       AND created_at >= to_timestamp($4::float8 / 1000.0) \
       AND action = 'workspace.asset_purged' \
       AND metadata->>'reason' = 'empty_trash' \
       AND metadata->>'emptyTrashCallId' = $5";

/// Whether a summary for this call already landed, inside the call's time range,
/// read through the same `(org_id, actor_type, actor_id, created_at)` index.
pub const TRASH_SUMMARY_EXISTS_SQL: &str = "SELECT EXISTS (SELECT 1 FROM audit_logs \
     WHERE org_id = $1 AND actor_type = $2 AND actor_id = $3 \
       AND action = $4 \
       AND metadata->>'emptyTrashCallId' = $5 \
       AND created_at >= to_timestamp($6::float8 / 1000.0))";

/// The transaction advisory-lock key one Empty Trash call's summary writers take:
/// the call id's high half. Both writers (the walk and its summary job) take it in
/// `record_trash_summary_if_absent`, so exactly one summary lands per call even when
/// a COMMIT reply is lost or the job runs while the walk still runs. A collision
/// with another call's key only serializes the two inserts.
fn trash_call_lock_key(call_id: Uuid) -> i64 {
    i64::try_from(call_id.as_u128() >> 64).unwrap_or(0)
}

/// The database clock in epoch milliseconds, read inside the caller's
/// transaction: summary windows are compared with `audit_logs.created_at`
/// database timestamps, so they must never come from the server's clock, whose
/// skew against the database would move the window off the call's rows.
/// Rounded down: a plain cast rounds to nearest, which may land after the real time.
pub(crate) async fn database_now_ms(conn: &mut PgConnection) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar("SELECT floor(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint")
        .fetch_one(&mut *conn)
        .await
}

/// Whether a summary for this call already landed, in the caller's transaction:
/// the actor columns keep the recheck on the
/// `(org_id, actor_type, actor_id, created_at)` index instead of scanning the
/// org's log behind the `(org_id, created_at, id)` index.
async fn summary_exists(
    conn: &mut PgConnection,
    org_id: Uuid,
    call_id: Uuid,
    started_at_ms: i64,
    event: &AuditEvent,
) -> Result<bool, WorkspaceError> {
    Ok(sqlx::query_scalar(TRASH_SUMMARY_EXISTS_SQL)
        .bind(org_id)
        .bind(event.actor.kind().as_str())
        .bind(event.actor.id().unwrap_or_else(Uuid::nil))
        .bind(&event.action)
        .bind(call_id.to_string())
        .bind(started_at_ms)
        .fetch_one(&mut *conn)
        .await?)
}

/// Records `event` unless a summary for this call already landed, in the caller's
/// transaction on `conn`: takes the call's transaction advisory lock, rechecks for
/// an existing summary, then records. The third outcome of a lost COMMIT reply is
/// impossible to observe here — landed means the recheck sees it next time, rolled
/// back means it does not — which is what makes exactly-once hold across both
/// writers without holding any connection between transactions.
pub(crate) async fn record_trash_summary_if_absent(
    conn: &mut PgConnection,
    org_id: Uuid,
    call_id: Uuid,
    started_at_ms: i64,
    event: &AuditEvent,
) -> Result<bool, WorkspaceError> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(trash_call_lock_key(call_id))
        .execute(&mut *conn)
        .await?;
    if summary_exists(conn, org_id, call_id, started_at_ms, event).await? {
        return Ok(false);
    }
    achilles_audit::record(conn, event).await?;
    Ok(true)
}

/// The walk's own summary, in the caller's transaction on `conn`: under the
/// call's advisory lock, counts this call's committed `workspace.asset_purged`
/// rows and records the higher of that count and the walk's own counter. A purge
/// whose COMMIT landed but whose reply was lost is retried by the walk as
/// `Gone`, so the walk's counter misses it while its row stands in the log; the
/// recount is what keeps the summary (and the response the caller returns) at
/// the committed number. Returns the count recorded or already present: when
/// the summary job landed first, its snapshot stands in the log and the return
/// is still this call's committed total. `event`'s `purgedCount` metadata is
/// set to that number before recording.
pub(crate) async fn record_walk_summary(
    conn: &mut PgConnection,
    org_id: Uuid,
    call_id: Uuid,
    started_at_ms: i64,
    own_purged_count: i64,
    event: &mut AuditEvent,
) -> Result<i64, WorkspaceError> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(trash_call_lock_key(call_id))
        .execute(&mut *conn)
        .await?;
    let committed: i64 = match event.actor.id() {
        Some(actor_id) => {
            sqlx::query_scalar(TRASH_SUMMARY_PURGE_COUNT_SQL)
                .bind(org_id)
                .bind(event.actor.kind().as_str())
                .bind(actor_id)
                .bind(started_at_ms)
                .bind(call_id.to_string())
                .fetch_one(&mut *conn)
                .await?
        }
        None => 0,
    };
    let effective = own_purged_count.max(committed);
    if let Some(metadata) = event.metadata.as_object_mut() {
        metadata.insert("purgedCount".to_owned(), json!(effective));
    }
    if !summary_exists(conn, org_id, call_id, started_at_ms, event).await? {
        achilles_audit::record(conn, event).await?;
    }
    Ok(effective)
}

/// Registers [`TrashSummaryJob`] on `registry`.
pub fn register_job_handlers(registry: JobRegistry) -> Result<JobRegistry, JobRegistryError> {
    registry.register(Arc::new(TrashSummaryJob))
}

/// The `workspace.trash_summary` job: records an Empty Trash call's summary from
/// its per-asset purge rows when the walk itself never landed one (the request
/// future was dropped, the connection was cut between the purges and the summary,
/// or the summary COMMIT's reply was lost). It runs a few minutes after the call
/// scheduled it, by when every budget-bounded walk has ended, and takes the same
/// transaction advisory lock and existence recheck as the walk's own summary
/// writer, so exactly one summary lands per call however they race. A call whose
/// purges committed none writes nothing. A recovered summary states only what the
/// purge rows prove — `purgedCount`, the call id and `recovered: true` — and omits
/// `hasMore` and the skipped/failed counts, which were never written per asset;
/// no code reads those fields from audit metadata (only tests assert them, on the
/// walk's own summaries, which still carry them).
///
/// Deploy window: an older server that does not know this kind marks the job
/// `failed` on first claim ("unknown job kind"), it does not lose it silently.
/// The recovery policy below makes a newer server re-run exactly those rows
/// (the sweeper's recoverable condition names the unknown-kind error) while they
/// are younger than seven days, due a minute or more after the failure.
pub struct TrashSummaryJob;

impl ScheduledJobHandler for TrashSummaryJob {
    fn kind(&self) -> &'static str {
        EMPTY_TRASH_SUMMARY_JOB_KIND
    }

    fn recovery(&self) -> Option<RecoveryPolicy> {
        Some(RecoveryPolicy {
            max_age: Duration::from_secs(7 * 24 * 60 * 60),
        })
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        _ctx: &'a JobContext,
    ) -> BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move {
            let payload = &job.payload;
            let parse = |field: &str| -> Result<String, JobError> {
                payload
                    .get(field)
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .ok_or_else(|| JobError::Permanent(format!("payload must carry {field}")))
            };
            let call_id = Uuid::parse_str(&parse("callId")?)
                .map_err(|_| JobError::Permanent("payload callId is not a uuid".to_owned()))?;
            let actor_type = parse("actorType")?;
            let kind = match actor_type.as_str() {
                "user" => ActorType::User,
                "guest" => ActorType::Guest,
                _ => {
                    return Err(JobError::Permanent(
                        "payload actorType is not user or guest".to_owned(),
                    ));
                }
            };
            let actor_id = Uuid::parse_str(&parse("actorId")?)
                .map_err(|_| JobError::Permanent("payload actorId is not a uuid".to_owned()))?;
            let actor = Actor::new(kind, actor_id)
                .map_err(|_| JobError::Permanent("payload actor is invalid".to_owned()))?;
            let started_at_ms = payload
                .get("startedAtMs")
                .and_then(serde_json::Value::as_i64)
                .ok_or_else(|| JobError::Permanent("payload must carry startedAtMs".to_owned()))?;
            let request_id = payload
                .get("requestId")
                .and_then(serde_json::Value::as_str)
                .and_then(|stored| {
                    let parsed = RequestId::from_header(Some(stored));
                    if parsed.as_str() == stored {
                        Some(parsed)
                    } else {
                        None
                    }
                });

            // The payload start may carry a skewed server clock (a job an older
            // server scheduled): bound the window by the job row's own database
            // `created_at` too. The earlier of the two is safe because the
            // call-id predicate is exact; the later bound alone would lose the
            // summary when the payload runs ahead of the database.
            let job_created_ms: Option<i64> = sqlx::query_scalar(
                "SELECT floor(EXTRACT(EPOCH FROM created_at) * 1000)::bigint \
                 FROM scheduled_jobs WHERE id = $1",
            )
            .bind(job.id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
            let started_at_ms =
                job_created_ms.map_or(started_at_ms, |created| started_at_ms.min(created));
            let purged: i64 = sqlx::query_scalar(TRASH_SUMMARY_PURGE_COUNT_SQL)
                .bind(job.org_id)
                .bind(&actor_type)
                .bind(actor_id)
                .bind(started_at_ms)
                .bind(call_id.to_string())
                .fetch_one(&mut *conn)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            if purged == 0 {
                return Ok(());
            }
            let event = AuditEvent {
                org_id: Some(job.org_id),
                actor,
                request_id,
                action: "workspace.trash_emptied".to_owned(),
                object_type: Some("workspace_trash".to_owned()),
                object_id: Some(job.org_id),
                outcome: Outcome::Succeeded,
                metadata: json!({
                    "purgedCount": purged,
                    "emptyTrashCallId": call_id,
                    "recovered": true,
                }),
            };
            record_trash_summary_if_absent(conn, job.org_id, call_id, started_at_ms, &event)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            Ok(())
        })
    }
}
