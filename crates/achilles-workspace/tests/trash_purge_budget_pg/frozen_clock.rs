//! A tokio clock that only the test moves, so a walk's time budget counts what the test says
//! each unit takes, however slow the database or the machine is.

use std::future::Future;

use super::*;

/// A walk that really hangs ends here: real time, which the frozen clock does not count.
const HANG_AFTER: Duration = Duration::from_secs(60);

/// Runs `work` with the tokio clock frozen.
pub async fn on_frozen_clock<T>(work: impl Future<Output = T>) -> T {
    on_clock_frozen_until(std::future::pending(), work).await
}

/// Runs `work` with the tokio clock frozen until `thaw` resolves; from then on it runs.
pub async fn on_clock_frozen_until<T>(
    thaw: impl Future<Output = ()>,
    work: impl Future<Output = T>,
) -> T {
    tokio::time::pause();
    // A running blocking task stops tokio from jumping the paused clock to the next timer while
    // the database answers. The same task is the real-time guard.
    let (finished, waiting) = std::sync::mpsc::channel::<()>();
    let mut guard = tokio::task::spawn_blocking(move || waiting.recv_timeout(HANG_AFTER));
    let mut thaw = std::pin::pin!(thaw);
    let mut work = std::pin::pin!(work);
    let mut frozen = true;
    let out = loop {
        tokio::select! {
            biased;
            () = &mut thaw, if frozen => {
                tokio::time::resume();
                frozen = false;
            }
            out = &mut work => break out,
            _ = &mut guard => panic!("still running after {HANG_AFTER:?} of real time"),
        }
    };
    if frozen {
        tokio::time::resume();
    }
    drop(finished);
    out
}

/// Sleeps real time, which a timer on a frozen clock would not.
pub async fn real_sleep(span: Duration) {
    let slept = tokio::task::spawn_blocking(move || std::thread::sleep(span));
    slept.await.expect("the sleeping thread returns");
}

/// Spends this much of the frozen clock inside each purge transaction.
pub struct PurgeTakes(pub Duration);

impl AssetPurgeHook<PgConnection> for PurgeTakes {
    fn name(&self) -> &'static str {
        "purge-takes"
    }

    fn purge_asset<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _org_id: Uuid,
        _asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async move {
            tokio::time::advance(self.0).await;
            Ok(())
        })
    }
}
