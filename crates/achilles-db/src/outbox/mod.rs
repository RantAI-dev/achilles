//! The transactional outbox (W3-0a): the generic writer, the per-aggregate routing and the
//! dispatcher that publishes committed rows to sockets.
//!
//! A row's `delivery_mode` decides how the dispatcher delivers it: `aggregate` rows go to the
//! recipients the handler registered for their `aggregate_type` returns, `targeted` rows go to their
//! target only, and `consumer_only` rows reach no socket (only outbox consumers read them).

mod catch_panic;
mod dispatch;
mod router;
mod set_aside;
mod writer;

use std::time::SystemTime;

use serde_json::Value;
use uuid::Uuid;

pub use catch_panic::CatchUnwind;
pub use dispatch::{
    BatchOutcome, CLAIM_SQL, process_one_outbox_row, process_outbox_batch,
    process_outbox_batch_with, run_dispatcher,
};
pub use router::{
    ClaimedOutboxRow, Delivery, OutboxAggregateHandler, OutboxRouter, OutboxRouterError,
};
pub use set_aside::{Clock, SetAside};
pub use writer::{DeliveryMode, NewOutboxEvent, insert_outbox_event};

/// Domain event emitted to a user over the realtime gateway.
#[derive(Clone, Debug, PartialEq)]
pub struct RealtimeEvent {
    pub id: Uuid,
    pub event_type: String,
    pub occurred_at: SystemTime,
    pub tenant_id: Uuid,
    pub data: Value,
}

/// Sink for delivering domain events to a single `(org_id, user_id)` without coupling the outbox
/// to `achilles-realtime`.
pub trait Fanout: Send + Sync {
    /// Publishes `event` to every ready socket of `(org_id, user_id)`.
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: RealtimeEvent);
}

/// Errors from writing or dispatching outbox rows.
#[derive(Debug, thiserror::Error)]
pub enum OutboxError {
    #[error(transparent)]
    Db(#[from] sqlx::Error),
    /// A handler could not resolve or hydrate a row; the dispatcher retries it with backoff.
    #[error("outbox handler failed: {0}")]
    Handler(String),
    /// A handler or the `Fanout` panicked while the row was delivered; the dispatcher logs the
    /// panic message and retries the row like a handler error.
    #[error("outbox handler panicked: {0}")]
    HandlerPanicked(String),
    /// An `aggregate` row whose aggregate type has no handler; the dispatcher fails it closed.
    #[error("no outbox handler for aggregate type {0}")]
    UnknownAggregate(String),
    #[error("invalid outbox event: {0}")]
    InvalidEvent(&'static str),
}
