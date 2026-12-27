//! What a file has that the deck leaves out, counted by its key.

use std::collections::BTreeMap;

use achilles_office::Dropped;

pub(crate) use crate::dropped::*;

#[derive(Debug, Default)]
pub(crate) struct Counter(BTreeMap<&'static str, u64>);

impl Counter {
    pub(crate) fn add(&mut self, feature: &'static str) {
        self.add_all(feature, 1);
    }

    pub(crate) fn add_all(&mut self, feature: &'static str, count: u64) {
        if count > 0 {
            *self.0.entry(feature).or_default() += count;
        }
    }

    /// Each feature once, ordered by its key.
    pub(crate) fn list(self) -> Vec<Dropped> {
        let entries = self.0.into_iter();
        entries
            .map(|(key, count)| Dropped::new(key, count))
            .collect()
    }
}
