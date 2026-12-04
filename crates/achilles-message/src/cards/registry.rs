//! Maps a `cardType` to the handler that creates and acts on it.

use std::collections::HashMap;
use std::sync::Arc;

use thiserror::Error;

use super::{CardHandler, PollCardHandler};

/// Why [`CardRegistry::register`] refused a handler.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum CardRegistryError {
    /// Another handler already owns this `cardType`.
    #[error("card type already registered: {0}")]
    Duplicate(String),
    /// The `cardType` does not match `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`.
    #[error("invalid card type name: {0}")]
    InvalidName(String),
}

/// Handlers keyed by `cardType`. Empty until [`CardRegistry::with_builtins`] or a `register` call.
#[derive(Clone, Default)]
pub struct CardRegistry {
    handlers: HashMap<&'static str, Arc<dyn CardHandler>>,
}

impl CardRegistry {
    /// Creates an empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a registry with the built-in card types (`chat.poll`).
    #[must_use]
    pub fn with_builtins() -> Self {
        let mut registry = Self::new();
        let registered = registry.register(Arc::new(PollCardHandler));
        // The built-in name is a constant and the registry is empty, so this cannot fail.
        debug_assert!(registered.is_ok(), "built-in card type names are valid");
        registry
    }

    /// Adds `handler` under its `card_type()`. A duplicate or badly named type is an error, and the
    /// registry is left unchanged.
    pub fn register(&mut self, handler: Arc<dyn CardHandler>) -> Result<(), CardRegistryError> {
        let card_type = handler.card_type();
        if !is_valid_card_type(card_type) {
            return Err(CardRegistryError::InvalidName(card_type.to_owned()));
        }
        if self.handlers.contains_key(card_type) {
            return Err(CardRegistryError::Duplicate(card_type.to_owned()));
        }
        self.handlers.insert(card_type, handler);
        Ok(())
    }

    /// The handler for `card_type`, if one is registered.
    #[must_use]
    pub fn get(&self, card_type: &str) -> Option<Arc<dyn CardHandler>> {
        self.handlers.get(card_type).cloned()
    }
}

/// Checks `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$` without a regex: at least two dot-separated
/// segments, each starting with an ASCII lower-case letter and holding only lower-case letters,
/// digits and underscores.
pub(crate) fn is_valid_card_type(name: &str) -> bool {
    let segments: Vec<&str> = name.split('.').collect();
    segments.len() >= 2 && segments.iter().all(|segment| is_valid_segment(segment))
}

fn is_valid_segment(segment: &str) -> bool {
    let mut chars = segment.chars();
    match chars.next() {
        Some(first) if first.is_ascii_lowercase() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::cards::{CardActionContext, CardActionInput};
    use crate::cards::{CardCreateContext, CardCreated, CardError, CardOutcome};
    use achilles_auth::BoxFuture;
    use serde_json::Value;
    use sqlx::PgConnection;

    struct Stub(&'static str);

    impl CardHandler for Stub {
        fn card_type(&self) -> &'static str {
            self.0
        }

        fn create(
            &self,
            _ctx: &CardCreateContext,
            _input: &Value,
        ) -> Result<CardCreated, CardError> {
            Err(CardError::Forbidden)
        }

        fn act<'a>(
            &'a self,
            _conn: &'a mut PgConnection,
            _ctx: &'a CardActionContext,
            _state: &'a Value,
            _action: &'a CardActionInput,
        ) -> BoxFuture<'a, Result<CardOutcome, CardError>> {
            Box::pin(async { Ok(CardOutcome::Unchanged) })
        }
    }

    #[test]
    fn register_then_get_returns_the_handler() {
        let mut registry = CardRegistry::new();
        registry.register(Arc::new(Stub("chat.poll"))).unwrap();
        let found = registry.get("chat.poll").expect("registered");
        assert_eq!(found.card_type(), "chat.poll");
        assert!(registry.get("chat.other").is_none());
    }

    #[test]
    fn duplicate_registration_is_refused_and_keeps_the_first() {
        let mut registry = CardRegistry::new();
        registry.register(Arc::new(Stub("chat.poll"))).unwrap();
        let err = registry
            .register(Arc::new(Stub("chat.poll")))
            .expect_err("duplicate");
        assert_eq!(err, CardRegistryError::Duplicate("chat.poll".to_owned()));
        assert!(registry.get("chat.poll").is_some());
    }

    #[test]
    fn invalid_names_are_refused() {
        for name in [
            "poll",
            "chat",
            "Chat.poll",
            "chat..poll",
            "chat.",
            ".poll",
            "chat.1poll",
            "chat.poll-x",
            "chat.poll.",
            "",
        ] {
            let mut registry = CardRegistry::new();
            let err = registry.register(Arc::new(Stub(name))).expect_err(name);
            assert_eq!(err, CardRegistryError::InvalidName(name.to_owned()));
            assert!(registry.get(name).is_none());
        }
    }

    #[test]
    fn valid_names_are_accepted() {
        for name in ["chat.poll", "ext.group_card", "a.b.c2", "chat.poll_v2"] {
            assert!(is_valid_card_type(name), "{name}");
        }
    }
}
