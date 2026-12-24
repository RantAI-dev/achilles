//! What a file has that the document leaves out, counted under the keys the client translates.

use std::collections::BTreeMap;

use crate::payload::Dropped;

#[derive(Debug, Default)]
pub(super) struct Counter(BTreeMap<&'static str, u64>);

impl Counter {
    pub(super) fn add(&mut self, feature: &'static str) {
        self.add_all(feature, 1);
    }

    pub(super) fn add_all(&mut self, feature: &'static str, count: u64) {
        if count > 0 {
            let total = self.0.entry(feature).or_default();
            *total = total.saturating_add(count);
        }
    }

    /// Each feature once, ordered by its key.
    pub(super) fn list(self) -> Vec<Dropped> {
        self.0
            .into_iter()
            .map(|(feature, count)| Dropped::new(feature, count))
            .collect()
    }
}
