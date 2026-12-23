//! The loop that runs queued imports, one per server process.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::{MissedTickBehavior, interval};

use super::OfficeImports;

/// How long a job queued by another process waits at most for this one to see it.
const POLL_INTERVAL: Duration = Duration::from_secs(5);
const RECOVERY_INTERVAL: Duration = Duration::from_secs(60);

/// Runs jobs until `shutdown`, as many at once as the semaphore has slots. Ending drops the
/// running ones, which ends their children; their leases expire and they run again.
pub async fn run_import_loop(imports: Arc<OfficeImports>, mut shutdown: watch::Receiver<bool>) {
    let mut running = JoinSet::new();
    // Both first ticks are at once: a restart recovers and picks up without waiting.
    let mut poll = interval(POLL_INTERVAL);
    let mut recovery = interval(RECOVERY_INTERVAL);
    recovery.set_missed_tick_behavior(MissedTickBehavior::Delay);
    while !*shutdown.borrow() {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() {
                    break;
                }
                continue;
            }
            _ = recovery.tick() => imports.recover().await,
            _ = poll.tick() => {}
            () = imports.wake.notified() => {}
            Some(ended) = running.join_next(), if !running.is_empty() => {
                if let Err(error) = ended {
                    tracing::error!(%error, "an office import task ended abnormally");
                }
            }
        }
        while let Some(claimed) = imports.claim().await {
            running.spawn(Arc::clone(&imports).run(claimed));
        }
    }
    running.shutdown().await;
}
