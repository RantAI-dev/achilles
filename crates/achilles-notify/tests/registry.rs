//! W2-2 acceptance: the NotificationSource registry. Written by the lead before the build.

use std::sync::Arc;

use achilles_notify::{
    BoxFuture, NotificationRegistry, NotificationSource, RegistryError, SourceAction, SourceError,
    SourceEvent, TargetRef, Viewer,
};
use sqlx::PgConnection;

struct Fake {
    key: &'static str,
    types: &'static [&'static str],
}

impl NotificationSource for Fake {
    fn key(&self) -> &'static str {
        self.key
    }

    fn event_types(&self) -> &'static [&'static str] {
        self.types
    }

    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn visible<'a>(
        &'a self,
        _viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}

fn fake(key: &'static str, types: &'static [&'static str]) -> Arc<dyn NotificationSource> {
    Arc::new(Fake { key, types })
}

#[test]
fn a_duplicate_key_is_refused() {
    let registry = NotificationRegistry::new()
        .register(fake("chat", &["message.created"]))
        .map_err(|e| e.to_string());
    let Ok(registry) = registry else {
        return assert!(registry.is_ok());
    };
    let again = registry.register(fake("chat", &["message.buzzed"]));
    assert_eq!(again.err(), Some(RegistryError::DuplicateKey("chat")));
}

#[test]
fn a_key_that_is_not_snake_case_is_refused() {
    for key in ["", "Chat", "chat-dm", "1chat", "chat dm"] {
        let leaked: &'static str = Box::leak(key.to_owned().into_boxed_str());
        let result = NotificationRegistry::new().register(fake(leaked, &[]));
        assert_eq!(
            result.err(),
            Some(RegistryError::InvalidKey(leaked)),
            "key {key:?}"
        );
    }
}

#[test]
fn an_unknown_key_has_no_source() {
    let registry = NotificationRegistry::new().register(fake("chat", &["message.created"]));
    assert!(registry.as_ref().is_ok_and(|r| r.get("tasks").is_none()));
    assert!(registry.as_ref().is_ok_and(|r| r.get("chat").is_some()));
}

#[test]
fn event_types_are_the_sorted_union_and_sources_for_filters() {
    let registry = NotificationRegistry::new()
        .register(fake("chat", &["message.created", "conversation.read"]))
        .and_then(|r| r.register(fake("tasks", &["task.assigned", "message.created"])));
    let Ok(registry) = registry else {
        return assert!(registry.is_ok());
    };
    assert_eq!(
        registry.event_types(),
        vec!["conversation.read", "message.created", "task.assigned"]
    );
    let keys: Vec<&str> = registry
        .sources_for("message.created")
        .map(|s| s.key())
        .collect();
    assert_eq!(keys, vec!["chat", "tasks"]);
    assert_eq!(registry.sources_for("message.buzzed").count(), 0);
}
