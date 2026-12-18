//! Counted name interning for places, kept in this private module so no code
//! outside it can compare interned names without the counter. The stored
//! name field is private: callers get or give an `Arc<str>`, never compare
//! the names inside a table.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hash};
use std::sync::Arc;

#[cfg(any(test, feature = "test-support"))]
thread_local! {
    static INTERN_COMPARISONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Name comparisons intern performed on this thread, for the cost tests.
/// The counter covers every name comparison inside an intern table: the
/// place index roots and keys (commit) and the per-resolve shared names
/// (`Ctx::intern_name`). It does not cover `NominalPlace` equality, which
/// compares two claims rather than looking a name up in a table.
#[cfg(any(test, feature = "test-support"))]
pub fn intern_comparisons() -> usize {
    INTERN_COMPARISONS.with(std::cell::Cell::get)
}

/// Zeroes this thread's intern comparison count. Test support only.
#[cfg(any(test, feature = "test-support"))]
pub fn reset_intern_comparisons() {
    INTERN_COMPARISONS.with(|count| count.set(0));
}

fn count_intern_comparison() {
    #[cfg(any(test, feature = "test-support"))]
    INTERN_COMPARISONS.with(|count| count.set(count.get() + 1));
}

/// An interned root name or key. Its `Arc` stays private to this module, so
/// a lookup elsewhere can only go through `InternTable`.
#[derive(Debug, Clone)]
struct InternKey {
    name: Arc<str>,
}

impl PartialEq for InternKey {
    fn eq(&self, other: &Self) -> bool {
        count_intern_comparison();
        super::arc_eq(&self.name, &other.name)
    }
}

impl Eq for InternKey {}

impl Hash for InternKey {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.name.hash(state);
    }
}

/// One table of interned names: an index list plus a hash index into it.
/// Lookups hash the probe name and compare names only where the full hash
/// already matches, counting each such comparison, so a hit costs at least
/// one counted comparison and a miss costs none in the usual case. A scan
/// over the list in place of the hash index would count every element it
/// reads (see `InternKey::eq`) or, bypassing that equality, read zero on
/// the hit passes the cost tests assert on.
#[derive(Debug, Clone)]
pub(super) struct InternTable {
    list: Vec<InternKey>,
    hashes: Vec<u64>,
    buckets: Vec<Option<u32>>,
    state: RandomState,
}

impl Default for InternTable {
    fn default() -> Self {
        Self::new()
    }
}

impl InternTable {
    pub(super) fn new() -> Self {
        Self {
            list: Vec::new(),
            hashes: Vec::new(),
            buckets: vec![None; 16],
            state: RandomState::new(),
        }
    }

    /// The shared `Arc` stored at `index`, if any.
    pub(super) fn shared_at(&self, index: u32) -> Option<Arc<str>> {
        self.list
            .get(usize::try_from(index).ok()?)
            .map(|key| key.name.clone())
    }

    /// Interns an owned `Arc`, taking it by value so a hit needs no extra
    /// refcount: on a hit the probe is simply dropped, on a miss it moves
    /// into the table.
    pub(super) fn intern_arc(&mut self, name: Arc<str>) -> u32 {
        let hash = self.hash_of(name.as_ref());
        if let Some(index) = self.find_entry(hash, |stored| super::arc_eq(stored, &name)) {
            return index;
        }
        self.insert(hash, InternKey { name })
    }

    /// Interns a borrowed name, returning the one shared `Arc` for it in
    /// this table. A hit allocates nothing: the probe is only hashed.
    pub(super) fn intern_str(&mut self, name: &str) -> Arc<str> {
        let hash = self.hash_of(name);
        if let Some(index) = self.find_entry(hash, |stored| stored.as_ref() == name) {
            return self.shared_at(index).unwrap_or_else(|| Arc::from(name));
        }
        let shared: Arc<str> = Arc::from(name);
        self.insert(
            hash,
            InternKey {
                name: shared.clone(),
            },
        );
        shared
    }

    fn hash_of(&self, name: &str) -> u64 {
        self.state.hash_one(name)
    }

    /// The entry at `hash`'s probe chain whose name `matches` counts as a
    /// hit. Names are compared, and counted, only where the full stored
    /// hash equals the probe hash, so equal names always compare (and
    /// count) exactly once on the matching entry.
    fn find_entry(&self, hash: u64, matches: impl Fn(&Arc<str>) -> bool) -> Option<u32> {
        let capacity = self.buckets.len();
        if capacity == 0 {
            return None;
        }
        let mask = capacity - 1;
        let start = (hash as usize) & mask;
        for offset in 0..capacity {
            let slot = (start + offset) & mask;
            match self.buckets.get(slot) {
                Some(Some(index)) => {
                    let index = *index;
                    if self.hashes.get(usize::try_from(index).ok()?) == Some(&hash)
                        && let Some(key) = self.list.get(usize::try_from(index).ok()?)
                    {
                        count_intern_comparison();
                        if matches(&key.name) {
                            return Some(index);
                        }
                    }
                }
                Some(None) => return None,
                None => return None,
            }
        }
        None
    }

    /// Stores `key` at `hash`, whose absence the caller just verified, and
    /// returns its index. Grows the hash index first when the load would
    /// pass seven tenths, rehashing from the stored hashes alone.
    fn insert(&mut self, hash: u64, key: InternKey) -> u32 {
        if self.list.len().saturating_add(1).saturating_mul(10)
            >= self.buckets.len().saturating_mul(7)
        {
            self.grow();
        }
        let index = u32::try_from(self.list.len()).unwrap_or(u32::MAX);
        self.list.push(key);
        self.hashes.push(hash);
        if let Some(slot) = self.empty_slot(hash)
            && let Some(bucket) = self.buckets.get_mut(slot)
        {
            *bucket = Some(index);
        }
        index
    }

    fn empty_slot(&self, hash: u64) -> Option<usize> {
        let capacity = self.buckets.len();
        if capacity == 0 {
            return None;
        }
        let mask = capacity - 1;
        let start = (hash as usize) & mask;
        for offset in 0..capacity {
            let slot = (start + offset) & mask;
            match self.buckets.get(slot) {
                Some(None) => return Some(slot),
                Some(Some(_)) => {}
                None => return None,
            }
        }
        None
    }

    fn grow(&mut self) {
        let capacity = self.buckets.len().saturating_mul(2).max(16);
        let mut buckets = vec![None; capacity];
        let mask = capacity - 1;
        for (position, hash) in self.hashes.iter().enumerate() {
            let Ok(index) = u32::try_from(position) else {
                continue;
            };
            let start = (*hash as usize) & mask;
            for offset in 0..capacity {
                let slot = (start + offset) & mask;
                match buckets.get_mut(slot) {
                    Some(bucket @ None) => {
                        *bucket = Some(index);
                        break;
                    }
                    Some(Some(_)) => {}
                    None => break,
                }
            }
        }
        self.buckets = buckets;
    }
}
