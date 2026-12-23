//! What a reader left out of a file, counted by the feature key the client knows.

use std::collections::BTreeMap;

use achilles_office::Dropped;

#[derive(Debug, Default)]
pub(crate) struct LeftOut(BTreeMap<&'static str, u64>);

impl LeftOut {
    pub(crate) fn add(&mut self, feature: &'static str, count: u64) {
        if count > 0 {
            let held = self.0.entry(feature).or_default();
            *held = held.saturating_add(count);
        }
    }

    pub(crate) fn into_list(self) -> Vec<Dropped> {
        let features = self.0.into_iter();
        features
            .map(|(feature, count)| Dropped::new(feature, count))
            .collect()
    }
}
