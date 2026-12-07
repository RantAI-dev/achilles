//! Background job sweeper and org-scoped runner for `scheduled_jobs`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use sqlx::{PgPool, Row};
use tokio::sync::{Notify, watch};
use uuid::Uuid;

use super::{DueJob, JobContext, JobError, JobRegistry, prune_finished_jobs};

const SWEEPER_POLL_INTERVAL: Duration = Duration::from_secs(2);
const SWEEPER_BATCH_LIMIT: usize = 100;
const PRUNE_INTERVAL: Duration = Duration::from_secs(60);
const MAX_JOB_ATTEMPTS: i32 = 10;
const MAX_BACKOFF_SECS: i64 = 60;
const MAX_ERROR_CHARS: usize = 500;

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
    fn record(&mut self, outcome: JobOutcome) {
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
/// Polls every 2 seconds, draining up to 100 due jobs per wake, waking `outbox_wake` after each
/// committed job that succeeded, and pruning finished jobs once a minute.
pub async fn run_sweeper(
    pool: PgPool,
    registry: Arc<JobRegistry>,
    outbox_wake: Arc<Notify>,
    shutdown: watch::Receiver<bool>,
) {
    run_sweeper_every(pool, registry, outbox_wake, SWEEPER_POLL_INTERVAL, shutdown).await;
}

/// [`run_sweeper`] with a configurable poll interval, so tests can trigger sweeps quickly.
pub async fn run_sweeper_every(
    pool: PgPool,
    registry: Arc<JobRegistry>,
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
            last_prune = Some(Instant::now());
        }

        for _ in 0..SWEEPER_BATCH_LIMIT {
            if *shutdown.borrow() {
                return;
            }
            match run_due_job(&pool, registry.as_ref()).await {
                Ok(Some(outcome)) => {
                    if outcome == JobOutcome::Succeeded {
                        outbox_wake.notify_one();
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    tracing::warn!(error = %err, "scheduled jobs sweeper step error");
                    break;
                }
            }
        }

        tokio::select! {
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
    let outcome = execute_claimed_job(tx, registry, job, ctx, 0).await?;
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
        let outcome = execute_claimed_job(tx, registry, job, ctx, advance_secs).await?;
        report.record(outcome);
        if matches!(outcome, JobOutcome::Retried | JobOutcome::Failed) {
            excluded_ids.push(job_id);
        }
    }

    Ok(report)
}

fn parse_claimed_row(row: &sqlx::postgres::PgRow) -> Result<(DueJob, JobContext), sqlx::Error> {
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

async fn execute_claimed_job(
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    registry: &JobRegistry,
    job: DueJob,
    ctx: JobContext,
    advance_secs: i64,
) -> Result<JobOutcome, sqlx::Error> {
    let Some(handler) = registry.handler(&job.kind) else {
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
    let result = match handler.run(&mut tx, &job, &ctx).await {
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
            // A failed commit rolls the claim back like a crash: the job is pending again.
            tx.commit().await?;
            Ok(JobOutcome::Succeeded)
        }
        Err(JobError::Retry(err)) => {
            sqlx::raw_sql("ROLLBACK TO SAVEPOINT scheduled_job_run")
                .execute(&mut *tx)
                .await?;
            sqlx::raw_sql("RELEASE SAVEPOINT scheduled_job_run")
                .execute(&mut *tx)
                .await?;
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
                sqlx::query(
                    "UPDATE scheduled_jobs \
                     SET attempts = $2, \
                         run_at = now() + ($3 * interval '1 second'), \
                         last_error = $4, \
                         updated_at = now() \
                     WHERE id = $1",
                )
                .bind(job.id)
                .bind(next_attempts)
                .bind(delay_secs)
                .bind(&msg)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                Ok(JobOutcome::Retried)
            }
        }
        Err(JobError::Permanent(err)) => {
            sqlx::raw_sql("ROLLBACK TO SAVEPOINT scheduled_job_run")
                .execute(&mut *tx)
                .await?;
            sqlx::raw_sql("RELEASE SAVEPOINT scheduled_job_run")
                .execute(&mut *tx)
                .await?;
            let next_attempts = job.attempts.saturating_add(1);
            let msg = truncate_error(&err);
            tracing::error!(
                job_id = %job.id,
                org_id = %job.org_id,
                kind = %job.kind,
                attempts = next_attempts,
                error = %msg,
                "scheduled job permanently failed"
            );
            mark_failed(&mut tx, job.id, next_attempts, &msg).await?;
            tx.commit().await?;
            Ok(JobOutcome::Failed)
        }
    }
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

fn retry_backoff_secs(attempts: i32) -> i64 {
    let exp = u32::try_from(attempts.max(0)).unwrap_or(6).min(6);
    1_i64
        .checked_shl(exp)
        .unwrap_or(MAX_BACKOFF_SECS)
        .min(MAX_BACKOFF_SECS)
}

fn truncate_error(raw: &str) -> String {
    raw.chars().take(MAX_ERROR_CHARS).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_scales_exponentially_and_caps_at_60_seconds() {
        assert_eq!(retry_backoff_secs(-1), 1);
        assert_eq!(retry_backoff_secs(0), 1);
        assert_eq!(retry_backoff_secs(1), 2);
        assert_eq!(retry_backoff_secs(2), 4);
        assert_eq!(retry_backoff_secs(5), 32);
        assert_eq!(retry_backoff_secs(6), 60);
        assert_eq!(retry_backoff_secs(9), 60);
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
