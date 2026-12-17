//! Detached request tasks the server spawns and must not lose at shutdown (thumbnail
//! store-and-commit tasks): a client disconnect drops the handler, but the spawned work
//! still owes a commit or a compensation, and graceful shutdown waits for it here.
//!
//! The cap is 8 permits, below the default pool of 10 connections: each detached task can
//! hold one transaction connection while it commits, and eight of them leave the pool two
//! connections of headroom for requests still being served. The ninth caller waits for a
//! permit before its task starts.

use std::sync::Arc;

use tokio::sync::{AcquireError, OwnedSemaphorePermit, Semaphore};

/// How many detached tasks may run at once. See the module doc for why 8.
const MAX_CONCURRENT: u32 = 8;

/// A counting set of permits for detached tasks, with the wait that takes them all back.
#[derive(Clone)]
pub struct PendingTasks {
    semaphore: Arc<Semaphore>,
}

impl Default for PendingTasks {
    fn default() -> Self {
        Self::new()
    }
}

impl PendingTasks {
    #[must_use]
    pub fn new() -> Self {
        Self {
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT as usize)),
        }
    }

    /// Takes one owned permit, waiting for a running task to free one. The permit moves
    /// into the task and is returned when the task finishes or panics.
    pub async fn acquire(&self) -> Result<OwnedSemaphorePermit, AcquireError> {
        self.semaphore.clone().acquire_owned().await
    }

    /// Waits until every permit is back: every detached task has finished (or panicked).
    pub async fn wait(&self) {
        // The semaphore is never closed, so this only ever resolves by collecting permits.
        let _all = self.semaphore.acquire_many(MAX_CONCURRENT).await;
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
mod tests {
    use std::time::Duration;

    use super::PendingTasks;

    #[tokio::test]
    async fn wait_ends_only_when_the_permit_is_returned() {
        let tasks = PendingTasks::new();
        let permit = tasks.acquire().await.unwrap();
        let waiting = {
            let tasks = tasks.clone();
            tokio::spawn(async move { tasks.wait().await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !waiting.is_finished(),
            "the wait is still blocked on the permit"
        );
        drop(permit);
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("the wait ends once the permit is back")
            .unwrap();
    }

    #[tokio::test]
    async fn wait_ends_when_the_holder_panics() {
        let tasks = PendingTasks::new();
        let holder = {
            let tasks = tasks.clone();
            tokio::spawn(async move {
                let _permit = tasks.acquire().await.unwrap();
                panic!("holder exploded");
            })
        };
        let joined = holder.await;
        assert!(joined.is_err_and(|err| err.is_panic()));
        tokio::time::timeout(Duration::from_secs(5), tasks.wait())
            .await
            .expect("a panicked holder returns its permit on unwind");
    }
}
