//! Detached request tasks the server spawns and must not lose at shutdown (thumbnail
//! store-and-commit tasks): a client disconnect drops the handler, but the spawned work
//! still owes a commit or a compensation, and graceful shutdown waits for it here.
//!
//! This only counts. It never makes a request wait, so a slow object store cannot hold up
//! other organizations' requests or start queued work during a shutdown.

use std::sync::Arc;

use tokio::sync::watch;

/// The number of detached tasks still running, shared by the handlers and the shutdown.
#[derive(Clone, Default)]
pub struct PendingTasks {
    running: Arc<watch::Sender<usize>>,
}

/// One running task. The task owns it, so the count falls when the task ends or panics.
pub struct PendingTask(Arc<watch::Sender<usize>>);

impl Drop for PendingTask {
    fn drop(&mut self) {
        self.0.send_modify(|n| *n = n.saturating_sub(1));
    }
}

impl PendingTasks {
    /// Counts one task, until the returned value is dropped.
    pub fn start(&self) -> PendingTask {
        self.running.send_modify(|n| *n = n.saturating_add(1));
        PendingTask(Arc::clone(&self.running))
    }

    /// Waits until no detached task is running.
    pub async fn wait(&self) {
        // An error means the sender is gone, which `self` rules out.
        let _ = self.running.subscribe().wait_for(|n| *n == 0).await;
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
    async fn wait_ends_only_when_the_last_task_ends() {
        let tasks = PendingTasks::default();
        let first = tasks.start();
        let second = tasks.start();
        drop(first);
        let waiting = {
            let tasks = tasks.clone();
            tokio::spawn(async move { tasks.wait().await })
        };
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished(), "one task is still running");
        drop(second);
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("the wait ends with the last task")
            .unwrap();
    }

    #[tokio::test]
    async fn wait_ends_when_the_holder_panics() {
        let tasks = PendingTasks::default();
        let holder = {
            let tasks = tasks.clone();
            tokio::spawn(async move {
                let _running = tasks.start();
                panic!("holder exploded");
            })
        };
        let joined = holder.await;
        assert!(joined.is_err_and(|err| err.is_panic()));
        tokio::time::timeout(Duration::from_secs(5), tasks.wait())
            .await
            .expect("a panicked task is no longer counted");
    }
}
