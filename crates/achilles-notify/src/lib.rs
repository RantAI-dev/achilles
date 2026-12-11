//! Notification Center (W2-2): the `NotificationSource` registry, the outbox consumer that turns
//! source events into per-recipient notifications, DND settings, and the read path.

mod consumer;
mod count;
mod cursor;
mod error;
mod fanout;
mod pending;
mod registry;
mod retry;
mod service;
mod settings;
mod source;
mod store;
mod time;
mod types;

pub use consumer::{
    CHECK_LAG_SQL, ROWS_HELD_SQL, fetch_outbox_batch_sql, poll_once, run_consumer,
    run_consumer_every,
};
pub use error::NotifyError;
pub use registry::{NotificationRegistry, RegistryError};
pub use retry::is_retry;
pub use service::NotificationService;
pub use settings::{dnd_active_user_ids, is_dnd_active};
pub use source::{
    BoxFuture, Draft, NotificationSource, Recipient, SourceAction, SourceError, SourceEvent,
    TargetRef, Viewer,
};
pub use time::ParsedInstant;
pub use types::{
    Caller, ListParams, Notification, NotificationEvent, NotificationPublisher,
    NotificationSettings, NotificationTarget, Page, trim_preview,
};
