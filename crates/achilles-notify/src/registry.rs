//! The set of [`NotificationSource`]s the server registered at boot.

use std::collections::BTreeSet;
use std::sync::Arc;

use crate::source::NotificationSource;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum RegistryError {
    #[error("notification source key {0:?} is registered twice")]
    DuplicateKey(&'static str),
    #[error("notification source key {0:?} is not lower snake_case")]
    InvalidKey(&'static str),
}

#[derive(Clone, Default)]
pub struct NotificationRegistry {
    sources: Vec<Arc<dyn NotificationSource>>,
}

impl NotificationRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds `source`. Fails on a key that is already registered or is not lower snake_case.
    pub fn register(mut self, source: Arc<dyn NotificationSource>) -> Result<Self, RegistryError> {
        let key = source.key();
        if !is_snake_case(key) {
            return Err(RegistryError::InvalidKey(key));
        }
        if self.get(key).is_some() {
            return Err(RegistryError::DuplicateKey(key));
        }
        self.sources.push(source);
        Ok(self)
    }

    /// The source stored under `key`. `None` makes a stored notification restricted (fail closed).
    #[must_use]
    pub fn get(&self, key: &str) -> Option<&Arc<dyn NotificationSource>> {
        self.sources.iter().find(|s| s.key() == key)
    }

    /// Every source that reads `event_type`, in registration order.
    pub fn sources_for<'a>(
        &'a self,
        event_type: &'a str,
    ) -> impl Iterator<Item = &'a Arc<dyn NotificationSource>> + 'a {
        self.sources
            .iter()
            .filter(move |s| s.event_types().contains(&event_type))
    }

    /// Every event type some source reads, sorted and without repeats.
    #[must_use]
    pub fn event_types(&self) -> Vec<&'static str> {
        let set: BTreeSet<&'static str> = self
            .sources
            .iter()
            .flat_map(|s| s.event_types().iter().copied())
            .collect();
        set.into_iter().collect()
    }
}

fn is_snake_case(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some('a'..='z')) && chars.all(|c| c.is_ascii_lowercase() || c == '_')
}
