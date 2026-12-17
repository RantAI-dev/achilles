//! The checkpoints of dropped rooms (W4-3 PR B, plan item 16). A checkpoint runs behind a semaphore,
//! under the store timeout, and only logs its outcome or failure. Shutdown waits for the ones still
//! pending, for a bounded time.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::store::RoomStore;

pub(crate) struct Checkpoints {
    store: Arc<dyn RoomStore>,
    permits: Arc<Semaphore>,
    store_timeout: Duration,
    pending: Mutex<Vec<JoinHandle<()>>>,
}

impl Checkpoints {
    pub(crate) fn new(
        store: Arc<dyn RoomStore>,
        concurrency: usize,
        store_timeout: Duration,
    ) -> Self {
        Self {
            store,
            permits: Arc::new(Semaphore::new(concurrency)),
            store_timeout,
            pending: Mutex::new(Vec::new()),
        }
    }

    /// Checkpoints `asset_id` once a permit is free. Must run inside the runtime.
    pub(crate) fn spawn(&self, asset_id: Uuid) {
        let store = Arc::clone(&self.store);
        let permits = Arc::clone(&self.permits);
        let limit = self.store_timeout;
        let handle = tokio::spawn(async move {
            let Ok(_permit) = permits.acquire_owned().await else {
                return;
            };
            match tokio::time::timeout(limit, store.checkpoint(asset_id)).await {
                Ok(Ok(outcome)) => {
                    tracing::debug!(asset_id = %asset_id, outcome = ?outcome, "room checkpoint");
                }
                Ok(Err(error)) => {
                    tracing::warn!(asset_id = %asset_id, error = %error, "room checkpoint failed");
                }
                Err(_) => {
                    tracing::warn!(asset_id = %asset_id, "room checkpoint timed out");
                }
            }
        });
        let mut pending = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        pending.retain(|handle| !handle.is_finished());
        pending.push(handle);
    }

    /// Waits for the checkpoints spawned so far, for at most `wait`.
    /// Waits for the checkpoints spawned so far, at most until `deadline`. Handles taken here
    /// are awaited here; a checkpoint spawned after the take is the caller's next drain.
    pub(crate) async fn drain_until(&self, deadline: tokio::time::Instant) {
        let handles =
            std::mem::take(&mut *self.pending.lock().unwrap_or_else(PoisonError::into_inner));
        let _ = tokio::time::timeout_at(deadline, async {
            for handle in handles {
                let _ = handle.await;
            }
        })
        .await;
    }
}
