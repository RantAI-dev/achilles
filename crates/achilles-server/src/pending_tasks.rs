//! Detached request tasks the server spawns and must not lose at shutdown (thumbnail
//! store-and-commit tasks and blob completion tasks): a client disconnect drops the
//! handler, but the spawned work still owes a commit or a compensation, and graceful
//! shutdown waits for it here.
//!
//! It never makes a request wait, so a slow object store cannot queue up other
//! organizations' requests or start queued work during a shutdown. Past the limit a request
//! is refused at once: a disconnected client frees its connection but not the task's memory.

use std::sync::Arc;

use tokio::sync::watch;

/// How many thumbnail tasks may run at once. Each holds up to 256 KiB of thumbnail, so
/// 16 MiB in all; memory sets this bound.
const MAX_RUNNING: usize = 64;

/// How many blob completion tasks may run at once. Not memory: a completion streams its
/// hash and holds no file bytes, only keys and row data, so 4 times the thumbnail bound
/// costs little, while a finite bound still stops a client that sends and aborts
/// repeatedly from starting unlimited detached work.
pub(crate) const COMPLETE_MAX_RUNNING: usize = 256;

/// The number of detached tasks still running, shared by the handlers and the shutdown.
/// One instance counts one kind of task: thumbnails and blob completions each have their
/// own, so a burst of one kind cannot refuse the other.
#[derive(Clone)]
pub struct PendingTasks {
    running: Arc<watch::Sender<usize>>,
    limit: usize,
}

impl Default for PendingTasks {
    fn default() -> Self {
        Self::with_limit(MAX_RUNNING)
    }
}

/// One running task. The task owns it, so the count falls when the task ends or panics.
pub struct PendingTask(Arc<watch::Sender<usize>>);

impl Drop for PendingTask {
    fn drop(&mut self) {
        self.0.send_modify(|n| *n = n.saturating_sub(1));
    }
}

impl PendingTasks {
    /// Counts up to `limit` tasks at once; see [`PendingTasks::start`].
    #[must_use]
    pub fn with_limit(limit: usize) -> Self {
        Self {
            running: Arc::new(watch::channel(0).0),
            limit,
        }
    }

    /// Counts one task, until the returned value is dropped; `None` when too many run already.
    pub fn start(&self) -> Option<PendingTask> {
        let started = self.running.send_if_modified(|n| {
            let free = *n < self.limit;
            *n = n.saturating_add(usize::from(free));
            free
        });
        started.then(|| PendingTask(Arc::clone(&self.running)))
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

    use super::{COMPLETE_MAX_RUNNING, MAX_RUNNING, PendingTasks};

    #[tokio::test]
    async fn wait_ends_only_when_the_last_task_ends() {
        let tasks = PendingTasks::default();
        let first = tasks.start().unwrap();
        let second = tasks.start().unwrap();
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

    #[test]
    fn start_refuses_past_the_limit_until_a_task_ends() {
        let tasks = PendingTasks::default();
        let mut running: Vec<_> = (0..MAX_RUNNING).map(|_| tasks.start().unwrap()).collect();
        assert!(tasks.start().is_none());
        running.pop();
        assert!(tasks.start().is_some());
    }

    #[test]
    fn with_limit_refuses_past_its_own_limit() {
        let tasks = PendingTasks::with_limit(COMPLETE_MAX_RUNNING);
        let mut running: Vec<_> = (0..COMPLETE_MAX_RUNNING)
            .map(|_| tasks.start().unwrap())
            .collect();
        assert!(tasks.start().is_none());
        running.pop();
        assert!(tasks.start().is_some());
    }

    #[test]
    fn filling_one_count_leaves_the_other_usable() {
        let thumbnails = PendingTasks::default();
        let completions = PendingTasks::with_limit(COMPLETE_MAX_RUNNING);
        let _held_thumbnails: Vec<_> = (0..MAX_RUNNING)
            .map(|_| thumbnails.start().unwrap())
            .collect();
        assert!(thumbnails.start().is_none());
        assert!(completions.start().is_some());

        let held_completions: Vec<_> = (0..COMPLETE_MAX_RUNNING)
            .map(|_| completions.start().unwrap())
            .collect();
        assert!(completions.start().is_none());
        assert!(
            thumbnails.start().is_none(),
            "the full thumbnail count stays full"
        );
        drop(held_completions);
        assert!(completions.start().is_some());
    }

    #[tokio::test]
    async fn wait_ends_when_the_holder_panics() {
        let tasks = PendingTasks::default();
        let holder = {
            let tasks = tasks.clone();
            tokio::spawn(async move {
                let _running = tasks.start().unwrap();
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
