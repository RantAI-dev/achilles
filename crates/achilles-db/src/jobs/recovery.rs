//! Recovery of exhausted `failed` jobs whose handler opted in with a
//! [`RecoveryPolicy`](super::RecoveryPolicy). A pass runs such rows again in
//! place; they never become `pending`, so the shared one-at-a-time sweeper
//! queue stays clear of slow, repeatedly failing rows.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use sqlx::{AssertSqlSafe, PgConnection, PgPool};
use tokio::sync::Notify;
use tokio::sync::watch;
use uuid::Uuid;

use super::JobRegistry;
use super::sweeper::{
    JobOutcome, LostAttempt, RunMode, RunReport, parse_claimed_row, run_claimed_job, truncate_error,
};

const RECOVERY_POLL_INTERVAL: Duration = Duration::from_secs(60);
const PASS_BATCH_LIMIT: usize = 100;
const PASS_TIME_LIMIT: Duration = Duration::from_secs(20);
const MAX_JOB_ATTEMPTS: i32 = 10;

/// The recoverable condition, shared verbatim by the id list, the claim and
/// [`exists_recoverable_failed_job`]: `j` is the `scheduled_jobs` alias and
/// `p.max_age_secs` the kind's policy, so the three can never drift apart.
const RECOVERABLE_CONDITION: &str = "\
    j.status = 'failed' \
    AND j.created_at > now() - make_interval(secs => p.max_age_secs) \
    AND j.last_error IS NOT NULL \
    AND left(j.last_error, 11) <> 'permanent: ' \
    AND (j.attempts >= 10 OR left(j.last_error, 18) = 'unknown job kind: ')";

/// A recoverable row is due once it has waited a growing share of how long it
/// has been failing: an eighth of that span, at least a minute, at most 15.
const DUE_CONDITION: &str = "\
    AND j.updated_at <= now() - make_interval(secs => \
        least(greatest(extract(epoch FROM (j.updated_at - j.created_at)) / 8.0, 60), 900))";

/// Runs one recovery pass over due, recoverable `failed` rows, oldest
/// `updated_at` first, at most 100 rows and no row started after 20 seconds
/// or once `shutdown` is set. Kinds without a policy are never queried.
pub async fn recover_failed_jobs(
    pool: &PgPool,
    registry: &JobRegistry,
    shutdown: &watch::Receiver<bool>,
) -> Result<RunReport, sqlx::Error> {
    Ok(recover_pass(pool, registry, shutdown).await?.report)
}

/// Runs recovery passes until `shutdown` becomes `true`: one at the start,
/// then every 60 seconds. A pass that stopped at its row or time limit with
/// at least one success starts the next pass at once, so a large backlog
/// clears soon after the fault ends; a failing pass is logged and the loop
/// goes on. `outbox_wake` wakes after any pass that had a success.
pub async fn run_recovery(
    pool: PgPool,
    registry: Arc<JobRegistry>,
    outbox_wake: Arc<Notify>,
    shutdown: watch::Receiver<bool>,
) {
    run_recovery_every(
        pool,
        registry,
        outbox_wake,
        RECOVERY_POLL_INTERVAL,
        shutdown,
    )
    .await;
}

/// [`run_recovery`] with a configurable poll interval, so tests can observe
/// the loop without waiting a minute.
pub async fn run_recovery_every(
    pool: PgPool,
    registry: Arc<JobRegistry>,
    outbox_wake: Arc<Notify>,
    poll: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        if *shutdown.borrow() {
            break;
        }
        match recover_pass(&pool, registry.as_ref(), &shutdown).await {
            Ok(pass) => {
                if pass.report.succeeded > 0 {
                    outbox_wake.notify_one();
                    if pass.hit_limit {
                        continue;
                    }
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, "scheduled jobs recovery pass error");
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

struct PassOutcome {
    report: RunReport,
    hit_limit: bool,
}

async fn recover_pass(
    pool: &PgPool,
    registry: &JobRegistry,
    shutdown: &watch::Receiver<bool>,
) -> Result<PassOutcome, sqlx::Error> {
    let policies = registry.recovery_policies();
    if policies.is_empty() {
        return Ok(PassOutcome {
            report: RunReport::default(),
            hit_limit: false,
        });
    }
    let ids = due_recoverable_ids(pool, &policies).await?;
    let mut hit_limit = ids.len() >= PASS_BATCH_LIMIT;
    let max_age_by_kind: HashMap<&str, Duration> = policies.iter().copied().collect();
    let mut report = RunReport::default();
    let started = Instant::now();
    for id in ids {
        if *shutdown.borrow() || started.elapsed() >= PASS_TIME_LIMIT {
            hit_limit = true;
            break;
        }
        let Some(outcome) = claim_and_run(pool, registry, id, &max_age_by_kind).await? else {
            continue;
        };
        report.record(outcome);
    }
    Ok(PassOutcome { report, hit_limit })
}

/// Reads at most 100 due recoverable ids in one statement.
async fn due_recoverable_ids(
    pool: &PgPool,
    policies: &[(&'static str, Duration)],
) -> Result<Vec<Uuid>, sqlx::Error> {
    let values: Vec<String> = policies
        .iter()
        .enumerate()
        .map(|(index, _)| format!("(${}::text, ${}::float8)", 2 * index + 1, 2 * index + 2))
        .collect();
    let sql = format!(
        "WITH policies (kind, max_age_secs) AS (VALUES {}) \
         SELECT j.id FROM scheduled_jobs j \
         JOIN policies p ON p.kind = j.kind \
         WHERE {RECOVERABLE_CONDITION} {DUE_CONDITION} \
         ORDER BY j.updated_at ASC, j.id ASC \
         LIMIT {PASS_BATCH_LIMIT}",
        values.join(", ")
    );
    let mut query = sqlx::query_scalar::<_, Uuid>(AssertSqlSafe(sql.as_str()));
    for (kind, max_age) in policies {
        query = query.bind(*kind).bind(max_age.as_secs_f64());
    }
    query.fetch_all(pool).await
}

/// Claims one id under `FOR UPDATE SKIP LOCKED`, rechecking the recoverable
/// and due conditions, and runs it on that one connection.
async fn claim_and_run(
    pool: &PgPool,
    registry: &JobRegistry,
    id: Uuid,
    max_age_by_kind: &HashMap<&str, Duration>,
) -> Result<Option<JobOutcome>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM scheduled_jobs WHERE id = $1")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(kind) = kind else {
        return Ok(None);
    };
    let Some(max_age) = max_age_by_kind.get(kind.as_str()) else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT j.id, j.org_id, j.kind, j.dedupe_key, j.payload, j.attempts, \
                trunc(extract(epoch FROM j.run_at) * 1000)::bigint AS run_at_ms, \
                trunc(extract(epoch FROM now()) * 1000)::bigint AS now_ms \
         FROM scheduled_jobs j \
         JOIN (SELECT $2::text AS kind, $3::float8 AS max_age_secs) p ON p.kind = j.kind \
         WHERE j.id = $1 AND {RECOVERABLE_CONDITION} {DUE_CONDITION} \
         FOR UPDATE OF j SKIP LOCKED"
    );
    let maybe_row = sqlx::query(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(kind.as_str())
        .bind(max_age.as_secs_f64())
        .fetch_optional(&mut *tx)
        .await?;
    let Some(row) = maybe_row else {
        return Ok(None);
    };
    let (job, ctx) = parse_claimed_row(&row)?;
    let outcome = run_claimed_job(pool, tx, registry, job, ctx, 0, RunMode::Recovery).await?;
    Ok(Some(outcome))
}

/// Attempts after a failed recovery run: one more, but never below the
/// exhausted count, so a row an older server failed at attempt 1 stays
/// recoverable.
pub(crate) fn recovered_attempts(attempts: i32) -> i32 {
    attempts.saturating_add(1).max(MAX_JOB_ATTEMPTS)
}

/// Leaves the row `failed` with the new error, stamping `updated_at` with the
/// time the run ended: `now()` in the claiming transaction is when the claim
/// began, which would leave a slow failing row due again at once.
pub(crate) async fn mark_recovery_failed(
    conn: &mut PgConnection,
    job_id: Uuid,
    attempts: i32,
    last_error: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE scheduled_jobs \
         SET status = 'failed', attempts = $2, last_error = $3, \
             updated_at = clock_timestamp() \
         WHERE id = $1",
    )
    .bind(job_id)
    .bind(attempts)
    .bind(last_error)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Records a recovery attempt whose run was rolled back (a panic or a failed
/// commit). Only a row still `failed` is touched; the count is added to the
/// value read under lock, never overwritten.
pub(crate) async fn record_lost_recovery_attempt(
    pool: &PgPool,
    lost: &LostAttempt,
    error: &str,
) -> Result<JobOutcome, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let attempts: Option<i32> = sqlx::query_scalar(
        "SELECT attempts FROM scheduled_jobs WHERE id = $1 AND status = 'failed' FOR UPDATE",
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
            "scheduled job recovery attempt lost; the job is no longer failed"
        );
        return Ok(JobOutcome::Retried);
    };
    let next_attempts = recovered_attempts(attempts);
    tracing::warn!(
        job_id = %lost.job_id,
        org_id = %lost.org_id,
        kind = %lost.kind,
        attempts = next_attempts,
        error = %msg,
        "scheduled job recovery attempt lost; row stays failed"
    );
    mark_recovery_failed(&mut *tx, lost.job_id, next_attempts, &msg).await?;
    tx.commit().await?;
    Ok(JobOutcome::Failed)
}

/// Whether an unfinished, recoverable `failed` job of `kind` for `org_id`
/// names `meeting_id` in its payload with an `ended` of `eventCancelled`.
/// This is the one definition of
/// recoverable that recovery itself uses, so a caller never defers to a row
/// recovery will not run. It must be called on the caller's transaction
/// without holding a pool connection of its own.
pub async fn exists_recoverable_failed_job(
    conn: &mut PgConnection,
    org_id: Uuid,
    kind: &str,
    meeting_id: Uuid,
    max_age: Duration,
) -> Result<bool, sqlx::Error> {
    let sql = format!(
        "SELECT EXISTS ( \
             SELECT 1 FROM scheduled_jobs j \
             JOIN (SELECT $3::text AS kind, $4::float8 AS max_age_secs) p ON p.kind = j.kind \
             WHERE j.org_id = $1 AND j.payload->>'meetingId' = $2 \
               AND (j.payload->'ended') ? 'eventCancelled' \
               AND {RECOVERABLE_CONDITION} \
         )"
    );
    sqlx::query_scalar::<_, bool>(AssertSqlSafe(sql.as_str()))
        .bind(org_id)
        .bind(meeting_id.to_string())
        .bind(kind)
        .bind(max_age.as_secs_f64())
        .fetch_one(&mut *conn)
        .await
}
