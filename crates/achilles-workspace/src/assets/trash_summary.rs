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

/// How long after scheduling the summary job runs. This is pacing only: the
/// count is exact because of the advisory-lock protocol below, not because
/// the delay keeps the job behind a budget-bounded walk. Normally the job
/// runs after the walk's own summary landed and writes nothing; when it runs
/// while a purge attempt of the call is still live, it waits on the call's
/// exclusive lock (its short `lock_timeout` ends the wait and the sweeper
/// retries it), and when it lands first the walk's next attempt stops. A
/// dropped or cut call leaves the job to write the summary.
pub(crate) const TRASH_SUMMARY_JOB_DELAY_MS: i64 = 180_000;

/// Counts one call's committed purges, read through the
/// `(org_id, actor_type, actor_id, created_at)` audit index with the call's time
/// range (epoch ms on the database clock) instead of scanning the org's whole
/// audit log for the call id in metadata. No skew margin widens the range: the
/// start is read from the database in the schedule transaction (or, for a job
/// payload an older server wrote, bounded by the job row's own database
/// `created_at` in the handler), every purge row of the call is created after
/// it on that same clock, and the call-id predicate is exact — the range only
/// bounds the index scan. Callers read this only under the call's exclusive
/// advisory lock (see `lock_exclusive_and_count_summary`).
pub const TRASH_SUMMARY_PURGE_COUNT_SQL: &str = "SELECT count(*) FROM audit_logs \
     WHERE org_id = $1 AND actor_type = $2 AND actor_id = $3 \
       AND created_at >= to_timestamp($4::float8 / 1000.0) \
       AND action = 'workspace.asset_purged' \
       AND metadata->>'reason' = 'empty_trash' \
       AND metadata->>'emptyTrashCallId' = $5";

/// Counts, among a walk's failed asset ids, those that nevertheless have a
/// committed purge row of this call (a purge whose COMMIT landed but whose
/// reply was lost at the deadline, so no retry cleared it): the summary
/// transaction takes those out of the failed count, so the asset is counted
/// once. Read under the same exclusive lock and through the same actor index
/// as [`TRASH_SUMMARY_PURGE_COUNT_SQL`], with the failed ids as the filter.
pub const TRASH_SUMMARY_FAILED_WITH_PURGE_SQL: &str = "SELECT count(*) FROM audit_logs \
     WHERE org_id = $1 AND actor_type = $2 AND actor_id = $3 \
       AND created_at >= to_timestamp($4::float8 / 1000.0) \
       AND action = 'workspace.asset_purged' \
       AND metadata->>'reason' = 'empty_trash' \
       AND metadata->>'emptyTrashCallId' = $5 \
       AND object_id = ANY($6::uuid[])";

/// Whether a summary for this call already landed, inside the call's time range,
/// read through the same `(org_id, actor_type, actor_id, created_at)` index.
pub const TRASH_SUMMARY_EXISTS_SQL: &str = "SELECT EXISTS (SELECT 1 FROM audit_logs \
     WHERE org_id = $1 AND actor_type = $2 AND actor_id = $3 \
       AND action = $4 \
       AND metadata->>'emptyTrashCallId' = $5 \
       AND created_at >= to_timestamp($6::float8 / 1000.0))";

/// The transaction advisory-lock key one Empty Trash call's purge attempts and
/// summary writers take: the call id's low half. The high half of a UUIDv7 is
/// its millisecond, so calls from the same moment would share one lock.
///
/// Lock order, checked against every other order in this path: a purge attempt
/// of the call takes this lock in SHARED mode as its first statement, before
/// the organization row, the asset row, the purge-hook rows, the org-storage
/// row, the blob rows and the per-blob ref rows, and holds it to its commit. The walk's
/// summary and the job take it EXCLUSIVELY and count only after it; the walk's
/// summary touches no row lock beyond it, and the job's transaction already
/// holds its `scheduled_jobs` row from the claim before taking it. No cycle:
/// purge attempts never lock a `scheduled_jobs` row, summary writers never
/// lock the organization, asset, storage or blob rows, and concurrent audit
/// inserts do not block a reader under MVCC — so the exclusive lock is only
/// ever waited on by a transaction holding nothing the shared holder needs.
pub(crate) fn trash_call_lock_key(call_id: Uuid) -> i64 {
    let [.., a, b, c, d, e, f, g, h] = call_id.into_bytes();
    i64::from_be_bytes([a, b, c, d, e, f, g, h])
}

/// Takes the call's advisory lock SHARED in the caller's transaction: the
/// first statement of every purge attempt that carries the call id, held to
/// the transaction's end, so no summary writer can count while this attempt's
/// purge is still uncommitted. Its wait is capped by the request
/// transaction's `lock_timeout` (5 s); an exclusive holder keeps the lock only
/// for indexed audit reads and one insert.
pub(crate) async fn lock_trash_call_shared(
    conn: &mut PgConnection,
    call_id: Uuid,
) -> Result<(), WorkspaceError> {
    sqlx::query("SELECT pg_advisory_xact_lock_shared($1)")
        .bind(trash_call_lock_key(call_id))
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Takes the call's advisory lock EXCLUSIVELY in the caller's transaction.
async fn lock_trash_call_exclusive(
    conn: &mut PgConnection,
    call_id: Uuid,
) -> Result<(), WorkspaceError> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(trash_call_lock_key(call_id))
        .execute(&mut *conn)
        .await?;
    Ok(())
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
/// the actor columns keep the check on the
/// `(org_id, actor_type, actor_id, created_at)` index instead of scanning the
/// org's log behind the `(org_id, created_at, id)` index. At a real call-start
/// window this is an index descent over the actor's rows since the call began
/// (measured 0.3 ms per execution over the seeded 500,000-row log), which is
/// why every purge attempt under the shared lock can afford it.
async fn summary_exists(
    conn: &mut PgConnection,
    org_id: Uuid,
    actor_type: &str,
    actor_id: Uuid,
    action: &str,
    call_id: Uuid,
    started_at_ms: i64,
) -> Result<bool, WorkspaceError> {
    Ok(sqlx::query_scalar(TRASH_SUMMARY_EXISTS_SQL)
        .bind(org_id)
        .bind(actor_type)
        .bind(actor_id)
        .bind(action)
        .bind(call_id.to_string())
        .bind(started_at_ms)
        .fetch_one(&mut *conn)
        .await?)
}

/// Whether this call's `workspace.trash_emptied` summary already landed, for a
/// purge attempt holding the shared lock: the job may have recorded it first,
/// in which case the attempt purges nothing.
pub(crate) async fn trash_summary_recorded(
    conn: &mut PgConnection,
    org_id: Uuid,
    call_id: Uuid,
    started_at_ms: i64,
    actor_type: &str,
    actor_id: Uuid,
) -> Result<bool, WorkspaceError> {
    summary_exists(
        conn,
        org_id,
        actor_type,
        actor_id,
        "workspace.trash_emptied",
        call_id,
        started_at_ms,
    )
    .await
}

/// What one exclusive-lock summary count proved.
pub(crate) struct LockedSummaryCounts {
    /// This call's committed `workspace.asset_purged` rows in the window.
    pub committed_purged: i64,
    /// The given failed asset ids that have such a purge row.
    pub failed_with_purge: i64,
    /// The window start actually read: the payload or schedule start, bounded
    /// by the job row's database `created_at` when `job_id` was given.
    pub effective_started_at_ms: i64,
}

/// The inputs of one lock-then-count summary read.
pub(crate) struct SummaryCount<'a> {
    pub org_id: Uuid,
    pub call_id: Uuid,
    pub started_at_ms: i64,
    pub actor_type: &'a str,
    pub actor_id: Option<Uuid>,
    /// The walk's failed asset ids (empty for the job, which never failed one).
    pub failed_ids: &'a [Uuid],
    /// The claiming job's row, when the job counts: bounds the window.
    pub job_id: Option<Uuid>,
}

/// The one lock-then-count path both summary writers share: takes the call's
/// advisory lock EXCLUSIVELY first, then — and only then — counts the call's
/// committed purge rows (and, for the walk, how many of its failed ids have
/// one). No purge attempt of the call can commit between the lock and the
/// count, because each holds the same lock SHARED to its commit; and none can
/// commit after the count without first passing the recorded-summary check
/// under the shared lock, so the count is the call's final committed total
/// whenever the writer records it. With `job_id`, the window is also bounded
/// by that job row's database `created_at` (the row is read after the lock;
/// the claiming transaction already holds it).
pub(crate) async fn lock_exclusive_and_count_summary(
    conn: &mut PgConnection,
    query: &SummaryCount<'_>,
) -> Result<LockedSummaryCounts, WorkspaceError> {
    lock_trash_call_exclusive(conn, query.call_id).await?;
    let effective_started_at_ms = match query.job_id {
        Some(job_id) => {
            let job_created_ms: Option<i64> = sqlx::query_scalar(
                "SELECT floor(EXTRACT(EPOCH FROM created_at) * 1000)::bigint \
                 FROM scheduled_jobs WHERE id = $1",
            )
            .bind(job_id)
            .fetch_optional(&mut *conn)
            .await?;
            job_created_ms.map_or(query.started_at_ms, |created| {
                query.started_at_ms.min(created)
            })
        }
        None => query.started_at_ms,
    };
    let Some(actor_id) = query.actor_id else {
        return Ok(LockedSummaryCounts {
            committed_purged: 0,
            failed_with_purge: 0,
            effective_started_at_ms,
        });
    };
    let committed_purged: i64 = sqlx::query_scalar(TRASH_SUMMARY_PURGE_COUNT_SQL)
        .bind(query.org_id)
        .bind(query.actor_type)
        .bind(actor_id)
        .bind(effective_started_at_ms)
        .bind(query.call_id.to_string())
        .fetch_one(&mut *conn)
        .await?;
    let failed_with_purge: i64 = if query.failed_ids.is_empty() {
        0
    } else {
        sqlx::query_scalar(TRASH_SUMMARY_FAILED_WITH_PURGE_SQL)
            .bind(query.org_id)
            .bind(query.actor_type)
            .bind(actor_id)
            .bind(effective_started_at_ms)
            .bind(query.call_id.to_string())
            .bind(query.failed_ids)
            .fetch_one(&mut *conn)
            .await?
    };
    Ok(LockedSummaryCounts {
        committed_purged,
        failed_with_purge,
        effective_started_at_ms,
    })
}

/// The walk's own summary, in the caller's transaction on `conn`: under the
/// call's exclusive lock, counts this call's committed `workspace.asset_purged`
/// rows and records the higher of that count and the walk's own counter. A purge
/// whose COMMIT landed but whose reply was lost is retried by the walk as
/// `Gone`, so the walk's counter misses it while its row stands in the log; the
/// recount is what keeps the summary (and the response the caller returns) at
/// the committed number. A purge whose reply was lost at the deadline is not
/// retried and sits in the walk's failed ids instead: those with a purge row
/// of this call are taken out of the failed count, in the recorded metadata
/// and in the returned count alike, so one asset is counted once. Returns
/// `(purged, failed)`: when the summary job landed first, its snapshot stands
/// in the log and the return is still this call's committed totals. `event`'s
/// `purgedCount` and `failedCount` metadata are set to those numbers before
/// recording.
pub(crate) async fn record_walk_summary(
    conn: &mut PgConnection,
    org_id: Uuid,
    call_id: Uuid,
    started_at_ms: i64,
    failed_ids: &[Uuid],
    event: &mut AuditEvent,
) -> Result<(i64, i64), WorkspaceError> {
    // The walk's own counters ride in the event metadata the caller built.
    let own_purged_count = event
        .metadata
        .get("purgedCount")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let own_failed_count = event
        .metadata
        .get("failedCount")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(0);
    let counts = lock_exclusive_and_count_summary(
        conn,
        &SummaryCount {
            org_id,
            call_id,
            started_at_ms,
            actor_type: event.actor.kind().as_str(),
            actor_id: event.actor.id(),
            failed_ids,
            job_id: None,
        },
    )
    .await?;
    let effective_purged = own_purged_count.max(counts.committed_purged);
    let effective_failed = own_failed_count
        .saturating_sub(counts.failed_with_purge)
        .max(0);
    if let Some(metadata) = event.metadata.as_object_mut() {
        metadata.insert("purgedCount".to_owned(), json!(effective_purged));
        metadata.insert("failedCount".to_owned(), json!(effective_failed));
    }
    let recorded = summary_exists(
        conn,
        org_id,
        event.actor.kind().as_str(),
        event.actor.id().unwrap_or_else(Uuid::nil),
        &event.action,
        call_id,
        counts.effective_started_at_ms,
    )
    .await?;
    if !recorded {
        achilles_audit::record(conn, event).await?;
    }
    Ok((effective_purged, effective_failed))
}

/// Registers [`TrashSummaryJob`] on `registry`.
pub fn register_job_handlers(registry: JobRegistry) -> Result<JobRegistry, JobRegistryError> {
    registry.register(Arc::new(TrashSummaryJob))
}

/// How long the summary job waits for the call's exclusive lock in one run
/// before the sweeper retries it: short enough that a queued job holds up
/// the sweeper's other jobs by at most a second per attempt, while the retry
/// spacing (see the handler) gives a held purge attempt minutes to commit
/// before the job exhausts its attempts and falls to the recovery policy.
const TRASH_SUMMARY_LOCK_TIMEOUT: &str = "1s";

/// The `workspace.trash_summary` job: records an Empty Trash call's summary from
/// its per-asset purge rows when the walk itself never landed one (the request
/// future was dropped, the connection was cut between the purges and the summary,
/// or the summary COMMIT's reply was lost). It takes the call's advisory lock
/// exclusively with a short local `lock_timeout` and counts only after it, so
/// a purge attempt still live under the shared lock is counted when it
/// commits; a wait past the timeout returns a retryable error and the sweeper
/// reschedules the job (10 attempts, backoff 1 s doubling to a 60 s cap —
/// about four minutes of retries — then the row is `failed` and this kind's
/// recovery policy re-runs it for up to seven days). Exactly one summary lands
/// per call however the job and a live walk race. A call whose purges committed
/// none writes nothing. A recovered summary states only what the purge rows
/// prove — `purgedCount`, the call id and `recovered: true` — and omits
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

            // A short lock wait, then retry: holding the sweeper's one-at-a-time
            // queue behind a live purge attempt would stall every other due job.
            // The payload start may carry a skewed server clock (a job an older
            // server scheduled): the shared count bounds the window by this job
            // row's own database `created_at` too, after the lock.
            sqlx::query("SELECT set_config('lock_timeout', $1, true)")
                .bind(TRASH_SUMMARY_LOCK_TIMEOUT)
                .execute(&mut *conn)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            let counts = lock_exclusive_and_count_summary(
                conn,
                &SummaryCount {
                    org_id: job.org_id,
                    call_id,
                    started_at_ms,
                    actor_type: &actor_type,
                    actor_id: Some(actor_id),
                    failed_ids: &[],
                    job_id: Some(job.id),
                },
            )
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
            if counts.committed_purged == 0 {
                return Ok(());
            }
            let recorded = summary_exists(
                conn,
                job.org_id,
                &actor_type,
                actor_id,
                "workspace.trash_emptied",
                call_id,
                counts.effective_started_at_ms,
            )
            .await
            .map_err(|err| JobError::Retry(err.to_string()))?;
            if recorded {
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
                    "purgedCount": counts.committed_purged,
                    "emptyTrashCallId": call_id,
                    "recovered": true,
                }),
            };
            achilles_audit::record(conn, &event)
                .await
                .map_err(|err| JobError::Retry(err.to_string()))?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::trash_call_lock_key;

    #[test]
    fn calls_from_the_same_millisecond_take_different_locks() {
        let moment = 0x0197_0000_0000_7000;
        let first = Uuid::from_u64_pair(moment, 0x8000_0000_0000_0001);
        let second = Uuid::from_u64_pair(moment, 0xbfff_0000_0000_0002);
        assert_ne!(trash_call_lock_key(first), trash_call_lock_key(second));
    }
}
