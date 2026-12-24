//! The advisory lock one purge pass holds over all servers. It follows the clean-up jobs of
//! `achilles-blobs`, whose helper is private to that crate: a detached session holds the lock, so
//! dropping the future closes the socket and PostgreSQL frees the lock.

use std::future::Future;
use std::time::Duration;

use achilles_core::error::RetryClass;
use sqlx::{Connection, PgPool};

use crate::error::MeetingError;

const PURGE_LOCK_NAME: &str = "meeting_recordings_purge";

/// How long taking or releasing the lock may take, so a stalled lock session cannot hold the loop.
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);

fn timed_out(cause: &str) -> MeetingError {
    MeetingError::Internal {
        cause: cause.to_owned(),
        retry: RetryClass::TimedOut,
    }
}

/// Runs `pass` while holding the purge lock. `None` means another server holds it and `pass`
/// never ran.
pub(super) async fn run_locked<T>(
    pool: &PgPool,
    pass: impl Future<Output = Result<T, MeetingError>>,
) -> Result<Option<T>, MeetingError> {
    let mut lock_conn = pool.acquire().await?.detach();
    let acquired: bool = match tokio::time::timeout(
        LOCK_TIMEOUT,
        sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
            .bind(PURGE_LOCK_NAME)
            .fetch_one(&mut lock_conn),
    )
    .await
    {
        Ok(acquired) => acquired?,
        Err(_elapsed) => return Err(timed_out("timed out taking the recording purge lock")),
    };
    if !acquired {
        if tokio::time::timeout(LOCK_TIMEOUT, lock_conn.close())
            .await
            .is_err()
        {
            tracing::warn!("closing the recording purge lock connection timed out");
        }
        return Ok(None);
    }

    let result = pass.await;

    match tokio::time::timeout(LOCK_TIMEOUT, async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(PURGE_LOCK_NAME)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "failed to release the recording purge lock");
        }
        Err(_elapsed) => {
            tracing::warn!("releasing the recording purge lock timed out");
        }
    }

    result.map(Some)
}
