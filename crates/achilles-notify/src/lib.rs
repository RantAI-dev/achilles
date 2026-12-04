//! Notification Center (W2-2): the `NotificationSource` registry, the outbox consumer that turns
//! source events into per-recipient notifications, DND settings, and the read path.

mod registry;
mod source;

pub use registry::{NotificationRegistry, RegistryError};
pub use source::{
    BoxFuture, Draft, NotificationSource, Recipient, SourceAction, SourceError, SourceEvent,
    TargetRef, Viewer,
};
