//! Opening a request transaction with a bounded lock wait.

use sqlx::{PgPool, Postgres, Transaction};

/// Seconds one lock wait in a request transaction may last before PostgreSQL gives up.
///
/// 5 s bounds each single wait, not the request: a waiter can spend one wait on a tuple lock
/// and another on the holder's transaction, so one contended row can take almost 10 s. At the
/// default pool size of 10, the last of nine waiters on one row spends at most eight holds in
/// that wait, so saves fail only when each hold exceeds 5 s / (pool size - 2) — 625 ms at 10
/// connections (`ACHILLES_DB_MAX_CONNECTIONS` sets the size). It stays above the 1 s
/// `deadlock_timeout`, or a deadlock would surface as a lock timeout instead of 40P01, and it
/// equals the 5 s cap the LiveKit and S3 jobs that hold rows already use.
pub const REQUEST_LOCK_TIMEOUT_SECS: u64 = 5;

/// Opens a transaction whose every lock wait gives up after
/// [`REQUEST_LOCK_TIMEOUT_SECS`], so a blocked request answers instead of holding its pool
/// connection without a limit. Sent as one simple query, like `begin`.
pub async fn begin_request(pool: &PgPool) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    pool.begin_with("BEGIN; SET LOCAL lock_timeout = '5s'")
        .await
}
