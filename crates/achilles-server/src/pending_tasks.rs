//! Detached request tasks the server spawns and must not lose at shutdown (thumbnail
//! store-and-commit tasks and blob completion tasks): a client disconnect drops the
//! handler, but the spawned work still owes a commit or a compensation, and graceful
//! shutdown waits for it here.
//!
//! It never makes a request wait, so a slow object store cannot queue up other
//! organizations' requests or start queued work during a shutdown. Past the limit a request
//! is refused at once: a disconnected client frees its connection but not the task's memory.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::watch;
use uuid::Uuid;

/// How many thumbnail tasks may run at once. Each holds up to 256 KiB of thumbnail, so
/// 16 MiB in all; memory sets this bound.
const MAX_RUNNING: usize = 64;

/// How many blob completion tasks may run at once. Not memory: a completion streams its
/// hash and holds no file bytes, only keys and row data, so 4 times the thumbnail bound
/// costs little, while a finite bound still stops a client that sends and aborts
/// repeatedly from starting unlimited detached work.
pub(crate) const COMPLETE_MAX_RUNNING: usize = 256;

/// How many completions one person (org id + user id) may run at once. The web's own
/// concurrency stays well under this: the Drive queue completes at most 3 uploads at
/// once per client, a chat draft uploads at most its 10 attachments in parallel, and
/// the room-media editor uploads one file at a time. Sixteen leaves headroom over any
/// single surface while one person repeating completes cannot take all 256 slots.
pub(crate) const COMPLETE_PER_PERSON_MAX_RUNNING: usize = 16;

/// How many thumbnails one organization may run at once, below the 64 server-wide. The only
/// web caller, the Drive upload queue, runs at most 3 uploads (and so thumbnails) at once
/// per client, so 16 lets five clients in one organization run at full speed while storage
/// is slow, and four organizations can hold their full share at the same time. No per-person
/// cap: one queue stays at 3, and a caller scripting the route can take at most its own
/// organization's share, never another organization's places.
pub(crate) const THUMBNAIL_PER_ORG_MAX_RUNNING: usize = 16;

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

/// Running counts keyed by a task's owner: by person for the completion bound, by
/// organization for the thumbnail bound.
#[derive(Clone)]
pub struct KeyedPendingTasks<K = (Uuid, Uuid)> {
    counts: Arc<Mutex<HashMap<K, usize>>>,
    limit: usize,
}

impl Default for KeyedPendingTasks<(Uuid, Uuid)> {
    fn default() -> Self {
        Self::with_limit(COMPLETE_PER_PERSON_MAX_RUNNING)
    }
}

impl<K: Clone + Eq + std::hash::Hash> KeyedPendingTasks<K> {
    /// Counts up to `limit` tasks per key.
    #[must_use]
    pub fn with_limit(limit: usize) -> Self {
        Self {
            counts: Arc::new(Mutex::new(HashMap::new())),
            limit,
        }
    }

    /// Counts one task for `key`, until the returned value is dropped; `None` when this
    /// key already runs `limit` tasks.
    pub fn start(&self, key: K) -> Option<KeyedPendingTask<K>> {
        let mut counts = self.counts.lock().unwrap_or_else(|err| err.into_inner());
        let entry = counts.entry(key.clone()).or_insert(0);
        if *entry >= self.limit {
            return None;
        }
        *entry += 1;
        Some(KeyedPendingTask {
            counts: Arc::clone(&self.counts),
            key,
        })
    }
}

/// One running keyed task. The task owns it, so the count falls when the task ends or panics.
pub struct KeyedPendingTask<K: Eq + std::hash::Hash> {
    counts: Arc<Mutex<HashMap<K, usize>>>,
    key: K,
}

impl<K: Eq + std::hash::Hash> Drop for KeyedPendingTask<K> {
    fn drop(&mut self) {
        let mut counts = self.counts.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(entry) = counts.get_mut(&self.key) {
            *entry -= 1;
            if *entry == 0 {
                counts.remove(&self.key);
            }
        }
    }
}

/// The two bounds on detached blob completions: a server-wide total and a per-person
/// cap, acquired together so neither can be taken without the other.
#[derive(Clone)]
pub struct CompleteTasks {
    total: PendingTasks,
    per_person: KeyedPendingTasks,
}

impl Default for CompleteTasks {
    fn default() -> Self {
        Self::with_limits(COMPLETE_MAX_RUNNING, COMPLETE_PER_PERSON_MAX_RUNNING)
    }
}

impl CompleteTasks {
    /// Counts up to `total` completions server-wide and `per_person` per person.
    #[must_use]
    pub fn with_limits(total: usize, per_person: usize) -> Self {
        Self {
            total: PendingTasks::with_limit(total),
            per_person: KeyedPendingTasks::with_limit(per_person),
        }
    }

    /// Counts one completion for `person` against both bounds, until the returned value
    /// is dropped; `None` when either bound is full.
    pub fn start(&self, person: (Uuid, Uuid)) -> Option<CompleteTask> {
        let per_person = self.per_person.start(person)?;
        let total = self.total.start()?;
        Some(CompleteTask {
            _total: total,
            _per_person: per_person,
        })
    }

    /// Waits until no completion is running (every per-person holder also holds a
    /// total slot, so the total reaching zero drains both).
    pub async fn wait(&self) {
        self.total.wait().await;
    }
}

/// One running completion, holding a total slot and a per-person slot.
pub struct CompleteTask {
    _total: PendingTask,
    _per_person: KeyedPendingTask<(Uuid, Uuid)>,
}

/// The two bounds on detached thumbnail tasks: a server-wide total and a per-organization
/// cap, acquired together so neither can be taken without the other.
#[derive(Clone)]
pub struct ThumbnailTasks {
    total: PendingTasks,
    per_org: KeyedPendingTasks<Uuid>,
}

impl Default for ThumbnailTasks {
    fn default() -> Self {
        Self::with_limits(MAX_RUNNING, THUMBNAIL_PER_ORG_MAX_RUNNING)
    }
}

impl ThumbnailTasks {
    /// Counts up to `total` thumbnails server-wide and `per_org` per organization.
    #[must_use]
    pub fn with_limits(total: usize, per_org: usize) -> Self {
        Self {
            total: PendingTasks::with_limit(total),
            per_org: KeyedPendingTasks::with_limit(per_org),
        }
    }

    /// Counts one thumbnail for `org_id` against both bounds, until the returned value
    /// is dropped; `None` when either bound is full.
    pub fn start(&self, org_id: Uuid) -> Option<ThumbnailTask> {
        let per_org = self.per_org.start(org_id)?;
        let total = self.total.start()?;
        Some(ThumbnailTask {
            _total: total,
            _per_org: per_org,
        })
    }

    /// Waits until no thumbnail is running (every per-organization holder also holds a
    /// total slot, so the total reaching zero drains both).
    pub async fn wait(&self) {
        self.total.wait().await;
    }
}

/// One running thumbnail, holding a total slot and a per-organization slot.
pub struct ThumbnailTask {
    _total: PendingTask,
    _per_org: KeyedPendingTask<Uuid>,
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

    use uuid::Uuid;

    use super::{
        COMPLETE_MAX_RUNNING, COMPLETE_PER_PERSON_MAX_RUNNING, CompleteTasks, KeyedPendingTasks,
        MAX_RUNNING, PendingTasks, THUMBNAIL_PER_ORG_MAX_RUNNING, ThumbnailTasks,
    };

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

    #[test]
    fn complete_tasks_refuses_the_seventeenth_for_one_person_only() {
        let tasks = CompleteTasks::default();
        let person = (Uuid::now_v7(), Uuid::now_v7());
        let mut running: Vec<_> = (0..COMPLETE_PER_PERSON_MAX_RUNNING)
            .map(|_| tasks.start(person).unwrap())
            .collect();
        assert!(tasks.start(person).is_none(), "the 17th for one person");
        let other = (person.0, Uuid::now_v7());
        assert!(tasks.start(other).is_some(), "another person still starts");
        running.pop();
        assert!(tasks.start(person).is_some(), "a dropped slot starts again");
    }

    #[test]
    fn keyed_entries_leave_the_map_at_zero() {
        let tasks = KeyedPendingTasks::default();
        let person = (Uuid::now_v7(), Uuid::now_v7());
        let held = tasks.start(person).unwrap();
        assert_eq!(tasks.counts.lock().unwrap().len(), 1);
        drop(held);
        assert!(tasks.counts.lock().unwrap().is_empty());
        assert!(tasks.start(person).is_some());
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

    #[test]
    fn thumbnail_tasks_refuse_past_the_per_org_share_only() {
        let tasks = ThumbnailTasks::default();
        let org = Uuid::now_v7();
        let mut running: Vec<_> = (0..THUMBNAIL_PER_ORG_MAX_RUNNING)
            .map(|_| tasks.start(org).unwrap())
            .collect();
        assert!(
            tasks.start(org).is_none(),
            "past the per-org share for this organization"
        );
        let other = Uuid::now_v7();
        assert!(
            tasks.start(other).is_some(),
            "another organization still gets a place"
        );
        running.pop();
        assert!(tasks.start(org).is_some(), "a dropped slot starts again");
    }

    #[test]
    fn thumbnail_tasks_total_still_holds_across_organizations() {
        let tasks = ThumbnailTasks::with_limits(4, 2);
        let first = Uuid::now_v7();
        let second = Uuid::now_v7();
        let _held: Vec<_> = (0..2).map(|_| tasks.start(first).unwrap()).collect();
        let mut held_second: Vec<_> = (0..2).map(|_| tasks.start(second).unwrap()).collect();
        let third = Uuid::now_v7();
        assert!(
            tasks.start(third).is_none(),
            "the server-wide total refuses a third organization"
        );
        held_second.pop();
        assert!(
            tasks.start(third).is_some(),
            "a freed total slot starts again"
        );
    }

    #[test]
    fn a_refusal_by_the_total_leaves_no_place_taken_for_the_organization() {
        let tasks = ThumbnailTasks::with_limits(1, 1);
        let held = tasks.start(Uuid::now_v7()).unwrap();
        let refused = Uuid::now_v7();
        assert!(tasks.start(refused).is_none(), "the total is full");
        drop(held);
        assert!(
            tasks.start(refused).is_some(),
            "the refused start gave back the organization's one place"
        );
    }

    #[test]
    fn thumbnail_per_org_entries_leave_the_map_at_zero() {
        let tasks = ThumbnailTasks::with_limits(MAX_RUNNING, 1);
        let org = Uuid::now_v7();
        let held = tasks.start(org).unwrap();
        assert_eq!(tasks.per_org.counts.lock().unwrap().len(), 1);
        assert!(tasks.start(org).is_none(), "the one place is taken");
        drop(held);
        assert!(
            tasks.per_org.counts.lock().unwrap().is_empty(),
            "no entry of the organization stays in the map"
        );
        assert!(tasks.start(org).is_some());
    }

    #[tokio::test]
    async fn thumbnail_places_return_after_panic_and_abort() {
        // Limit one per organization: a leaked place would refuse the next start.
        let tasks = ThumbnailTasks::with_limits(MAX_RUNNING, 1);
        let org = Uuid::now_v7();
        let panicking = {
            let tasks = tasks.clone();
            tokio::spawn(async move {
                let _running = tasks.start(org).unwrap();
                panic!("thumbnail holder exploded");
            })
        };
        assert!(panicking.await.is_err_and(|err| err.is_panic()));
        tokio::time::timeout(Duration::from_secs(5), tasks.wait())
            .await
            .expect("a panicked thumbnail is no longer counted");
        assert!(
            tasks.per_org.counts.lock().unwrap().is_empty(),
            "the panicked task leaves no entry behind"
        );

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let aborting = {
            let tasks = tasks.clone();
            tokio::spawn(async move {
                let _running = tasks.start(org).unwrap();
                let _ = started_tx.send(());
                std::future::pending::<()>().await;
            })
        };
        started_rx.await.unwrap();
        assert!(tasks.start(org).is_none(), "the one place is taken");
        aborting.abort();
        let _ = aborting.await;
        assert!(
            tasks.start(org).is_some(),
            "an aborted thumbnail frees its place"
        );
    }
}
