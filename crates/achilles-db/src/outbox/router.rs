//! Per-aggregate routing for `aggregate` outbox rows.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::{DeliveryMode, OutboxError};
use crate::BoxFuture;

/// One claimed row, as the dispatcher read it. Its row lock is held until the dispatcher commits.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaimedOutboxRow {
    pub id: Uuid,
    pub org_id: Option<Uuid>,
    pub event_type: String,
    pub aggregate_type: String,
    pub aggregate_id: Uuid,
    pub delivery_mode: DeliveryMode,
    pub target: Option<(Uuid, Uuid)>,
    pub payload: Value,
    pub attempts: i32,
    pub created_at_ms: i64,
    /// The seq of the message's thread root, for a chat event about one message (W2-13).
    pub thread_seq: Option<i64>,
    /// The `thread_seq` of the message a chat message quotes (W2-17).
    pub quoted_thread_seq: Option<i64>,
}

/// One frame for one user: the dispatcher wraps `data` in a [`super::RealtimeEvent`].
#[derive(Clone, Debug, PartialEq)]
pub struct Delivery {
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub data: Value,
}

/// Picks the recipients and the per-recipient data of the `aggregate` rows of one aggregate type.
pub trait OutboxAggregateHandler: Send + Sync {
    fn aggregate_type(&self) -> &'static str;

    /// Whether the dispatcher runs `deliveries` inside a per-row savepoint for this row. The
    /// choice is per row: return `false` only for rows whose handler runs no SQL at all — a
    /// savepoint begin+commit costs two round trips per row, which dominates a large backlog,
    /// but without one a handler SQL error aborts the batch transaction after earlier rows
    /// were already published, so the retry publishes them a second time. Everything that
    /// queries keeps the savepoint (the default).
    fn in_savepoint(&self, _row: &ClaimedOutboxRow) -> bool {
        true
    }

    /// Runs inside the dispatcher's transaction, which holds the row's lock.
    fn deliveries<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        row: &'a ClaimedOutboxRow,
    ) -> BoxFuture<'a, Result<Vec<Delivery>, OutboxError>>;
}

/// A second handler for an aggregate type that already has one.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("outbox handler for aggregate type {0} is already registered")]
pub struct OutboxRouterError(pub String);

/// The handlers the dispatcher routes `aggregate` rows by, filled at boot.
#[derive(Clone, Default)]
pub struct OutboxRouter {
    handlers: HashMap<&'static str, Arc<dyn OutboxAggregateHandler>>,
}

impl std::fmt::Debug for OutboxRouter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut types: Vec<&str> = self.handlers.keys().copied().collect();
        types.sort_unstable();
        f.debug_struct("OutboxRouter")
            .field("aggregate_types", &types)
            .finish()
    }
}

impl OutboxRouter {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds `handler`, refusing a second one for the same aggregate type.
    pub fn register(
        mut self,
        handler: Arc<dyn OutboxAggregateHandler>,
    ) -> Result<Self, OutboxRouterError> {
        let key = handler.aggregate_type();
        if self.handlers.contains_key(key) {
            return Err(OutboxRouterError(key.to_owned()));
        }
        self.handlers.insert(key, handler);
        Ok(self)
    }

    #[must_use]
    pub fn handler(&self, aggregate_type: &str) -> Option<&Arc<dyn OutboxAggregateHandler>> {
        self.handlers.get(aggregate_type)
    }
}
