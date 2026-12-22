//! Background job sweeper and org-scoped runner for `scheduled_jobs`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use sqlx::{PgPool, Postgres, Row, Transaction};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::recovery;
use super::{DueJob, JobContext, JobError, JobRegistry, ScheduledJobHandler, prune_finished_jobs};
use crate::retry::retry_backoff_secs;

const SWEEPER_POLL_INTERVAL: Duration = Duration::from_secs(2);
const SWEEPER_BATCH_LIMIT: usize = 100;
const PRUNE_INTERVAL: Duration = Duration::from_secs(60);
pub(crate) const MAX_JOB_ATTEMPTS: i32 = 10;
/// A handler's `statement_timeout` cancels a stuck statement first, so the handler sees the error
/// and the job takes the ordinary retry path. The run itself is dropped only this much later.
const DROP_GRACE: Duration = Duration::from_secs(1);
const MAX_ERROR_CHARS: usize = 500;
/// Stored on every permanent failure so recovery never runs the row again.
pub(crate) const PERMANENT_ERROR_PREFIX: &str = "permanent: ";

/// Whether a claimed run executes a pending job or recovers a failed one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunMode {
    Pending,
    Recovery,
}

/// Outcome of claiming and running one due job.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JobOutcome {
    Succeeded,
    Retried,
    Failed,
}

/// Summary of an org-scoped run via [`run_due_jobs_for_org`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RunReport {
    pub processed: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub retried: u32,
}

impl RunReport {
    pub(crate) fn record(&mut self, outcome: JobOutcome) {
        self.processed += 1;
        match outcome {
            JobOutcome::Succeeded => self.succeeded += 1,
            JobOutcome::Retried => self.retried += 1,
            JobOutcome::Failed => self.failed += 1,
        }
    }
}

/// Runs the background sweeper until `shutdown` becomes `true`.
///
/// Wakes on `wake` or every 2 seconds, draining up to 100 due jobs per wake, waking `outbox_wake`
/// after each committed job that succeeded, and pruning finished jobs once a minute.
pub async fn run_sweeper(
    pool: PgPool,
    registry: Arc<JobRegistry>,
    wake: Arc<Notify>,
    outbox_wake: Arc<Notify>,
    shutdown: watch::Receiver<bool>,
) {
    run_sweeper_every(
        pool,
        registry,
        wake,
        outbox_wake,
        SWEEPER_POLL_INTERVAL,
        shutdown,
    )
    .await;
}

/// [`run_sweeper`] with a configurable poll interval, so tests can trigger sweeps quickly.
pub async fn run_sweeper_every(
    pool: PgPool,
    registry: Arc<JobRegistry>,
    wake: Arc<Notify>,
    outbox_wake: Arc<Notify>,
    poll: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut last_prune: Option<Instant> = None;

    loop {
        if *shutdown.borrow() {
            break;
        }

        if last_prune.is_none_or(|t| t.elapsed() >= PRUNE_INTERVAL) {
            if let Err(err) = prune_finished_jobs(&pool).await {
                tracing::warn!(error = %err, "scheduled jobs prune error");
            }
            if let Err(err) = crate::idempotency::prune_expired_idempotency_keys(&pool).await {
                tracing::warn!(error = %err, "idempotency keys prune error");
            }
            last_prune = Some(Instant::now());
        }

        let mut drained_full_batch = false;
        for _ in 0..SWEEPER_BATCH_LIMIT {
            if *shutdown.borrow() {
                return;
            }
            match run_due_job(&pool, registry.as_ref()).await {
                Ok(Some(outcome)) => {
                    if outcome == JobOutcome::Succeeded {
                        outbox_wake.notify_one();
                    }
                    drained_full_batch = true;
                }
                Ok(None) => {
                    drained_full_batch = false;
                    break;
                }
                Err(err) => {
                    tracing::warn!(error = %err, "scheduled jobs sweeper step error");
                    drained_full_batch = false;
                    break;
                }
            }
        }

        if drained_full_batch {
            continue;
        }

        tokio::select! {
            () = wake.notified() => {}
            () = tokio::time::sleep(poll) => {}
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
        }
    }
}

/// Claims and runs a single due pending job using `FOR UPDATE SKIP LOCKED`.
///
/// Returns `Ok(None)` when no pending job is due.
pub async fn run_due_job(
    pool: &PgPool,
    registry: &JobRegistry,
) -> Result<Option<JobOutcome>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let maybe_row = sqlx::query(
        "SELECT id, org_id, kind, dedupe_key, payload, attempts, \
                trunc(extract(epoch FROM run_at) * 1000)::bigint AS run_at_ms, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM scheduled_jobs \
         WHERE status = 'pending' AND run_at <= now() \
         ORDER BY run_at ASC, id ASC \
         LIMIT 1 \
         FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;

    let Some(row) = maybe_row else {
        return Ok(None);
    };

    let (job, ctx) = parse_claimed_row(&row)?;
    let outcome = run_claimed_job(pool, tx, registry, job, ctx, 0, RunMode::Pending).await?;
    Ok(Some(outcome))
}

/// Runs up to `limit` due pending jobs for `org_id` with `run_at <= now() + advance_secs`,
/// optionally filtered by `kind`.
///
/// Claims with a blocking `FOR UPDATE` (waiting on any job the sweeper holds) and excludes jobs
/// retried or failed during this call so each job runs at most once per call.
pub async fn run_due_jobs_for_org(
    pool: &PgPool,
    registry: &JobRegistry,
    org_id: Uuid,
    kind: Option<&str>,
    advance_secs: i64,
    limit: u32,
) -> Result<RunReport, sqlx::Error> {
    let mut report = RunReport::default();
    let mut excluded_ids: Vec<Uuid> = Vec::new();

    while report.processed < limit {
        let mut tx = pool.begin().await?;
        let maybe_row = sqlx::query(
            "SELECT id, org_id, kind, dedupe_key, payload, attempts, \
                    trunc(extract(epoch FROM run_at) * 1000)::bigint AS run_at_ms, \
                    trunc(extract(epoch FROM (now() + ($2 * interval '1 second'))) * 1000)::bigint AS now_ms \
             FROM scheduled_jobs \
             WHERE org_id = $1 \
               AND status = 'pending' \
               AND run_at <= now() + ($2 * interval '1 second') \
               AND ($3::text IS NULL OR kind = $3) \
               AND NOT (id = ANY($4)) \
             ORDER BY run_at ASC, id ASC \
             LIMIT 1 \
             FOR UPDATE",
        )
        .bind(org_id)
        .bind(advance_secs)
        .bind(kind)
        .bind(&excluded_ids)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(row) = maybe_row else {
            drop(tx);
            // A blocking FOR UPDATE ... LIMIT 1 that waited on a locked row can return 0 rows
            // when that row finishes, even if other matching rows exist.
            let more_exist: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                     SELECT 1 FROM scheduled_jobs \
                     WHERE org_id = $1 \
                       AND status = 'pending' \
                       AND run_at <= now() + ($2 * interval '1 second') \
                       AND ($3::text IS NULL OR kind = $3) \
                       AND NOT (id = ANY($4)) \
                 )",
            )
            .bind(org_id)
            .bind(advance_secs)
            .bind(kind)
            .bind(&excluded_ids)
            .fetch_one(pool)
            .await?;
            if more_exist {
                continue;
            }
            break;
        };

        let (job, ctx) = parse_claimed_row(&row)?;
        let job_id = job.id;
        let outcome =
            run_claimed_job(pool, tx, registry, job, ctx, advance_secs, RunMode::Pending).await?;
        report.record(outcome);
        if matches!(outcome, JobOutcome::Retried | JobOutcome::Failed) {
            excluded_ids.push(job_id);
        }
    }

    Ok(report)
}

pub(crate) fn parse_claimed_row(
    row: &sqlx::postgres::PgRow,
) -> Result<(DueJob, JobContext), sqlx::Error> {
    let job = DueJob {
        id: row.try_get("id")?,
        org_id: row.try_get("org_id")?,
        kind: row.try_get("kind")?,
        dedupe_key: row.try_get("dedupe_key")?,
        payload: row.try_get("payload")?,
        run_at_ms: row.try_get("run_at_ms")?,
        attempts: row.try_get("attempts")?,
    };
    let ctx = JobContext {
        now_ms: row.try_get("now_ms")?,
    };
    Ok((job, ctx))
}

/// Runs a claimed job in its own task. If that task panics or its transaction fails (a failed
/// commit, a dropped connection), the claim is rolled back with no attempt recorded, so the job
/// would be claimed first again on every sweep and hold up every other org's due jobs. A detached
/// task records the attempt in a new transaction instead, so it is recorded even when the caller
/// (the sweeper, an advance request) is dropped while the job runs.
pub(crate) async fn run_claimed_job(
    pool: &PgPool,
    tx: Transaction<'static, Postgres>,
    registry: &JobRegistry,
    job: DueJob,
    ctx: JobContext,
    advance_secs: i64,
    mode: RunMode,
) -> Result<JobOutcome, sqlx::Error> {
    let handler = registry.handler(&job.kind).cloned();
    let pool = pool.clone();
    let lost = LostAttempt {
        job_id: job.id,
        org_id: job.org_id,
        kind: job.kind.clone(),
    };
    let task = tokio::spawn(async move {
        let error = match tokio::spawn(execute_claimed_job(
            tx,
            handler,
            job,
            ctx,
            advance_secs,
            mode,
        ))
        .await
        {
            Ok(Ok(outcome)) => return Ok(outcome),
            Ok(Err(err)) => format!("the job transaction failed: {err}"),
            Err(err) if err.is_panic() => "the job handler panicked".to_owned(),
            Err(err) => format!("the job task ended: {err}"),
        };
        record_lost_attempt(&pool, &lost, advance_secs, mode, &error).await
    });
    task.await
        .map_err(|err| sqlx::Error::Protocol(format!("the scheduled job task ended: {err}")))?
}

pub(crate) struct LostAttempt {
    pub(crate) job_id: Uuid,
    pub(crate) org_id: Uuid,
    pub(crate) kind: String,
}

/// Counts one more attempt on a job whose run was rolled back, with backoff, or fails it at the
/// last attempt. The claim's lock is gone, so another runner may have claimed the job in between:
/// the row is read again under a lock and the count is added to, never overwritten, so each failed
/// run counts once. A job another runner already finished is left alone.
async fn record_lost_attempt(
    pool: &PgPool,
    lost: &LostAttempt,
    advance_secs: i64,
    mode: RunMode,
    error: &str,
) -> Result<JobOutcome, sqlx::Error> {
    if mode == RunMode::Recovery {
        return recovery::record_lost_recovery_attempt(pool, lost, error).await;
    }
    let mut tx = pool.begin().await?;
    let attempts: Option<i32> = sqlx::query_scalar(
        "SELECT attempts FROM scheduled_jobs WHERE id = $1 AND status = 'pending' FOR UPDATE",
    )
    .bind(lost.job_id)
    .fetch_optional(&mut *tx)
    .await?;
    let msg = truncate_error(error);
    let Some(attempts) = attempts else {
        tracing::warn!(
            job_id = %lost.job_id,
            org_id = %lost.org_id,
            kind = %lost.kind,
            error = %msg,
            "scheduled job attempt lost; the job is no longer pending"
        );
        return Ok(JobOutcome::Retried);
    };
    let next_attempts = attempts.saturating_add(1);
    if next_attempts >= MAX_JOB_ATTEMPTS {
        tracing::error!(
            job_id = %lost.job_id,
            org_id = %lost.org_id,
            kind = %lost.kind,
            attempts = next_attempts,
            error = %msg,
            "scheduled job attempt lost; failed after max attempts"
        );
        mark_failed(&mut tx, lost.job_id, next_attempts, &msg).await?;
        tx.commit().await?;
        return Ok(JobOutcome::Failed);
    }
    let delay_secs = advance_secs.saturating_add(retry_backoff_secs(attempts));
    tracing::warn!(
        job_id = %lost.job_id,
        org_id = %lost.org_id,
        kind = %lost.kind,
        attempts = next_attempts,
        delay_secs,
        error = %msg,
        "scheduled job attempt lost; scheduling retry"
    );
    schedule_retry(&mut tx, lost.job_id, next_attempts, delay_secs, &msg).await?;
    tx.commit().await?;
    Ok(JobOutcome::Retried)
}

async fn execute_claimed_job(
    mut tx: Transaction<'static, Postgres>,
    handler: Option<Arc<dyn ScheduledJobHandler>>,
    job: DueJob,
    ctx: JobContext,
    advance_secs: i64,
    mode: RunMode,
) -> Result<JobOutcome, sqlx::Error> {
    let Some(handler) = handler else {
        let next_attempts = job.attempts.saturating_add(1);
        let msg = truncate_error(&format!("unknown job kind: {}", job.kind));
        tracing::error!(
            job_id = %job.id,
            org_id = %job.org_id,
            kind = %job.kind,
            attempts = next_attempts,
            "scheduled job failed: unknown kind"
        );
        mark_failed(&mut tx, job.id, next_attempts, &msg).await?;
        tx.commit().await?;
        return Ok(JobOutcome::Failed);
    };

    let limit = handler.timeout();
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(pg_ms(limit))
        .execute(&mut *tx)
        .await?;
    // statement_timeout restarts with each statement, so a lock wait after earlier work could outlast
    // the run's limit; lock_timeout ends each wait with 55P03 (retried). It bounds each wait, not the run.
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(lock_timeout(limit))
        .execute(&mut *tx)
        .await?;
    sqlx::raw_sql("SAVEPOINT scheduled_job_run")
        .execute(&mut *tx)
        .await?;
    // Mark completed before calling the handler so it can schedule the same dedupe_key again.
    sqlx::query(
        "UPDATE scheduled_jobs \
         SET status = 'completed', completed_at = now(), updated_at = now() \
         WHERE id = $1",
    )
    .bind(job.id)
    .execute(&mut *tx)
    .await?;

    // A handler that returns Ok after swallowing an SQL error leaves the transaction aborted, so the
    // release fails. That counts as a retryable failure: left pending with no attempt recorded, the
    // job would be claimed first again on every sweep and hold up every other org's due jobs.
    let run = tokio::time::timeout(
        limit.saturating_add(DROP_GRACE),
        handler.run(&mut tx, &job, &ctx),
    )
    .await;
    let dropped = run.is_err();
    let run = run.unwrap_or_else(|_| {
        Err(JobError::Retry(format!(
            "the handler did not finish within {limit:?}"
        )))
    });
    let result = match run {
        Ok(()) => sqlx::raw_sql("RELEASE SAVEPOINT scheduled_job_run")
            .execute(&mut *tx)
            .await
            .map(|_| ())
            .map_err(|err| {
                JobError::Retry(format!("the handler left its transaction unusable: {err}"))
            }),
        Err(err) => Err(err),
    };

    match result {
        Ok(()) => {
            // A failed commit returns Err, and run_claimed_job records the lost attempt.
            tx.commit().await?;
            Ok(JobOutcome::Succeeded)
        }
        Err(JobError::Retry(err)) => {
            undo_handler(&mut tx, dropped).await?;
            if mode == RunMode::Recovery {
                let next_attempts = recovery::recovered_attempts(job.attempts);
                let msg = truncate_error(&err);
                tracing::warn!(
                    job_id = %job.id,
                    org_id = %job.org_id,
                    kind = %job.kind,
                    attempts = next_attempts,
                    error = %msg,
                    "scheduled job recovery failed; row stays failed"
                );
                recovery::mark_recovery_failed(&mut tx, job.id, next_attempts, &msg).await?;
                tx.commit().await?;
                return Ok(JobOutcome::Failed);
            }
            let next_attempts = job.attempts.saturating_add(1);
            let msg = truncate_error(&err);
            if next_attempts >= MAX_JOB_ATTEMPTS {
                tracing::error!(
                    job_id = %job.id,
                    org_id = %job.org_id,
                    kind = %job.kind,
                    attempts = next_attempts,
                    error = %msg,
                    "scheduled job permanently failed after max attempts"
                );
                mark_failed(&mut tx, job.id, next_attempts, &msg).await?;
                tx.commit().await?;
                Ok(JobOutcome::Failed)
            } else {
                let backoff_secs = retry_backoff_secs(job.attempts);
                let delay_secs = advance_secs.saturating_add(backoff_secs);
                tracing::warn!(
                    job_id = %job.id,
                    org_id = %job.org_id,
                    kind = %job.kind,
                    attempts = next_attempts,
                    backoff_secs,
                    error = %msg,
                    "scheduled job failed; scheduling retry"
                );
                schedule_retry(&mut tx, job.id, next_attempts, delay_secs, &msg).await?;
                tx.commit().await?;
                Ok(JobOutcome::Retried)
            }
        }
        Err(JobError::Permanent(err)) => {
            undo_handler(&mut tx, dropped).await?;
            let next_attempts = job.attempts.saturating_add(1);
            // The prefix counts inside the cut, so a long error cannot push it out.
            let msg = truncate_error(&format!("{PERMANENT_ERROR_PREFIX}{err}"));
            tracing::error!(
                job_id = %job.id,
                org_id = %job.org_id,
                kind = %job.kind,
                attempts = next_attempts,
                error = %msg,
                "scheduled job permanently failed"
            );
            if mode == RunMode::Recovery {
                recovery::mark_recovery_failed(&mut tx, job.id, next_attempts, &msg).await?;
            } else {
                mark_failed(&mut tx, job.id, next_attempts, &msg).await?;
            }
            tx.commit().await?;
            Ok(JobOutcome::Failed)
        }
    }
}

/// `d` as a PostgreSQL `*_timeout` value: at least 1 ms (0 would turn it off) and at most
/// `i32::MAX` ms, the largest value PostgreSQL accepts.
fn pg_ms(d: Duration) -> String {
    let ms = d.as_millis().clamp(1, i32::MAX as u128);
    format!("{ms}ms")
}

/// `limit` as a `lock_timeout` value: half of it, at most 5 s.
fn lock_timeout(limit: Duration) -> String {
    pg_ms((limit / 2).min(Duration::from_secs(5)))
}

/// Rolls back what the handler wrote, keeping the claim and its lock.
async fn undo_handler(
    tx: &mut Transaction<'static, Postgres>,
    dropped: bool,
) -> Result<(), sqlx::Error> {
    let undo = sqlx::raw_sql("ROLLBACK TO SAVEPOINT scheduled_job_run")
        .execute(&mut **tx)
        .await;
    match undo {
        Ok(_) => {}
        // A run dropped mid-statement leaves that statement's result, possibly its
        // statement_timeout error, to arrive with the next command. The rollback is sent again.
        Err(_) if dropped => {
            sqlx::raw_sql("ROLLBACK TO SAVEPOINT scheduled_job_run")
                .execute(&mut **tx)
                .await?;
        }
        Err(err) => return Err(err),
    }
    sqlx::raw_sql("RELEASE SAVEPOINT scheduled_job_run")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// `run_at` counts from `clock_timestamp()`, not `now()`: inside the claiming transaction `now()` is
/// when the claim began, so a handler slower than its backoff would leave the job due at once.
async fn schedule_retry(
    conn: &mut sqlx::PgConnection,
    job_id: Uuid,
    attempts: i32,
    delay_secs: i64,
    last_error: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE scheduled_jobs \
         SET attempts = $2, \
             run_at = clock_timestamp() + ($3 * interval '1 second'), \
             last_error = $4, \
             updated_at = now() \
         WHERE id = $1",
    )
    .bind(job_id)
    .bind(attempts)
    .bind(delay_secs)
    .bind(last_error)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

async fn mark_failed(
    conn: &mut sqlx::PgConnection,
    job_id: Uuid,
    attempts: i32,
    last_error: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE scheduled_jobs \
         SET status = 'failed', attempts = $2, last_error = $3, updated_at = now() \
         WHERE id = $1",
    )
    .bind(job_id)
    .bind(attempts)
    .bind(last_error)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

pub(crate) fn truncate_error(raw: &str) -> String {
    raw.chars().take(MAX_ERROR_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pg_ms_stays_within_what_postgres_accepts() {
        assert_eq!(pg_ms(Duration::from_secs(30)), "30000ms");
        assert_eq!(pg_ms(Duration::ZERO), "1ms");
        assert_eq!(pg_ms(Duration::MAX), "2147483647ms");
    }

    #[test]
    fn lock_timeout_is_half_the_limit_at_most_five_seconds() {
        assert_eq!(lock_timeout(Duration::from_secs(30)), "5000ms");
        assert_eq!(lock_timeout(Duration::from_secs(2)), "1000ms");
        assert_eq!(lock_timeout(Duration::ZERO), "1ms");
        assert_eq!(lock_timeout(Duration::MAX), "5000ms");
    }

    #[test]
    fn truncate_error_caps_at_500_chars_on_utf8_boundaries() {
        let short = "boom";
        assert_eq!(truncate_error(short), "boom");

        let long = "é".repeat(600);
        let truncated = truncate_error(&long);
        assert_eq!(truncated.chars().count(), 500);
    }
}
