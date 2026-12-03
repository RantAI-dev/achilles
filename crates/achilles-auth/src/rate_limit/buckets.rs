//! The limiter's bucket store: each key's window, plus an index ordered by window start, so the
//! bucket to evict at the cap is found in O(log n) instead of a scan of every key under the lock.

use std::collections::{BTreeSet, HashMap};
use std::hash::Hash;
use std::time::Instant;

/// One key's current window and the failures counted in it.
#[derive(Clone, Copy, Debug)]
pub(super) struct Entry {
    pub(super) window_start: Instant,
    pub(super) failures: u32,
}

#[derive(Debug)]
pub(super) struct Buckets<K> {
    entries: HashMap<K, Entry>,
    /// Exactly one `(window_start, key)` per entry, kept in step by every method that writes.
    by_start: BTreeSet<(Instant, K)>,
}

impl<K: Copy + Eq + Hash + Ord> Buckets<K> {
    pub(super) fn new() -> Self {
        Self {
            entries: HashMap::new(),
            by_start: BTreeSet::new(),
        }
    }

    pub(super) fn get(&self, key: &K) -> Option<Entry> {
        self.entries.get(key).copied()
    }

    /// Sets the failure count of an existing key without moving its window.
    pub(super) fn set_failures(&mut self, key: &K, failures: u32) {
        if let Some(entry) = self.entries.get_mut(key) {
            entry.failures = failures;
        }
    }

    /// Starts a fresh window at `now` with one failure, replacing the key's old window if any.
    /// A key that is new while the store holds `max_keys` first evicts the oldest window, which
    /// is also the first to expire.
    pub(super) fn start_window(&mut self, key: K, now: Instant, max_keys: usize) {
        if !self.entries.contains_key(&key) {
            while self.entries.len() >= max_keys {
                let Some((_, oldest)) = self.by_start.pop_first() else {
                    break;
                };
                self.entries.remove(&oldest);
            }
        }
        let fresh = Entry {
            window_start: now,
            failures: 1,
        };
        if let Some(old) = self.entries.insert(key, fresh) {
            self.by_start.remove(&(old.window_start, key));
        }
        self.by_start.insert((now, key));
    }

    pub(super) fn remove(&mut self, key: &K) {
        if let Some(old) = self.entries.remove(key) {
            self.by_start.remove(&(old.window_start, *key));
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn the_index_holds_exactly_one_row_per_entry() {
        let mut buckets = Buckets::new();
        let start = Instant::now();
        buckets.start_window(1_u32, start, 2);
        buckets.start_window(1, start + Duration::from_secs(1), 2);
        buckets.start_window(2, start, 2);
        assert_eq!(
            buckets.by_start.len(),
            2,
            "a renewed window replaces its row"
        );
        buckets.start_window(3, start + Duration::from_secs(2), 2);
        assert!(buckets.get(&2).is_none(), "the oldest window was evicted");
        buckets.remove(&1);
        assert_eq!(buckets.entries.len(), 1);
        assert_eq!(buckets.by_start.len(), 1);
        assert_eq!(buckets.get(&3).unwrap().failures, 1);
    }
}
