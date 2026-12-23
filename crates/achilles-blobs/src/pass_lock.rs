//! The advisory lock and the timer loop the clean-up jobs share. The lock follows `egress_gc`:
//! a detached session holds it, so dropping the future closes the socket and frees the lock.

use std::future::Future;
use std::time::Duration;

use sqlx::{Connection, PgPool};
use tokio::sync::watch;

use crate::error::BlobError;

/// How long taking or releasing the lock may take, so a stalled lock session cannot hold a job.
const LOCK_TIMEOUT: Duration = Duration::from_secs(5);

/// Runs `pass` while holding the global advisory lock `name`. `None` means another server holds
/// it and `pass` never ran.
pub(crate) async fn run_locked<T>(
    pool: &PgPool,
    name: &'static str,
    pass: impl Future<Output = Result<T, BlobError>>,
) -> Result<Option<T>, BlobError> {
    let mut lock_conn = pool.acquire().await?.detach();
    let acquired: bool = match tokio::time::timeout(
        LOCK_TIMEOUT,
        sqlx::query_scalar("SELECT pg_try_advisory_lock(hashtextextended($1, 0))")
            .bind(name)
            .fetch_one(&mut lock_conn),
    )
    .await
    {
        Ok(acquired) => acquired?,
        Err(_elapsed) => {
            tracing::warn!(job = name, "timed out taking the job's database lock");
            return Err(BlobError::Timeout);
        }
    };
    if !acquired {
        if tokio::time::timeout(LOCK_TIMEOUT, lock_conn.close())
            .await
            .is_err()
        {
            tracing::warn!(job = name, "closing the job lock connection timed out");
        }
        return Ok(None);
    }

    let result = pass.await;

    match tokio::time::timeout(LOCK_TIMEOUT, async {
        sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
            .bind(name)
            .execute(&mut lock_conn)
            .await?;
        lock_conn.close().await
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            tracing::warn!(job = name, error = %err, "failed to release the job lock");
        }
        Err(_elapsed) => {
            tracing::warn!(job = name, "releasing the job lock timed out");
        }
    }

    result.map(Some)
}

/// Runs `pass` now and then every `interval`, until `shutdown` turns `true` or closes. A signal
/// during a pass cancels it.
pub(crate) async fn run_every<F, Fut>(
    name: &'static str,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
    pass: F,
) where
    F: Fn() -> Fut,
    Fut: Future<Output = Result<(), BlobError>>,
{
    loop {
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            res = pass() => {
                if let Err(err) = res {
                    tracing::warn!(job = name, error = %err, "clean-up pass failed");
                }
            }
        }
        tokio::select! {
            biased;
            () = wait_for_shutdown(&mut shutdown) => return,
            () = tokio::time::sleep(interval) => {}
        }
    }
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    while !*shutdown.borrow() {
        if shutdown.changed().await.is_err() {
            return;
        }
    }
}
