//! Opening a request transaction with a bounded lock wait.

use sqlx::{PgPool, Postgres, Transaction};

/// Ends each single lock wait of the transaction after 5 s with SQLSTATE 55P03. It does not limit the
/// whole request: one row can take a wait for its queue and one for its holder, and every time a
/// holder updated the row the waiters start over on the new version with a fresh 5 s.
///
/// With every connection waiting for one row that is only locked, the last save waits for all others
/// but two, so saves fail only when each holds the row longer than 5 s / (pool size - 2). That is
/// 625 ms at the default pool size of 10 (`ACHILLES_DB_MAX_CONNECTIONS`). Keep the 5 s above
/// PostgreSQL's 1 s `deadlock_timeout`, or a deadlock would surface as a lock timeout and never be
/// retried.
const BEGIN_REQUEST: &str = "BEGIN; SET LOCAL lock_timeout = '5s'";

/// Opens the transaction of a request. A lock wait that takes too long ends it, and the request
/// answers 503 `unavailable`. One round trip, like `begin`: both statements go in one query.
pub async fn begin_request(pool: &PgPool) -> Result<Transaction<'static, Postgres>, sqlx::Error> {
    pool.begin_with(BEGIN_REQUEST).await
}
