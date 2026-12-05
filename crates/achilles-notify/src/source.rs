//! The `NotificationSource` contract (W2-2). A module adds notification kinds by implementing this
//! trait and registering it in [`crate::NotificationRegistry`] at boot; `achilles-notify` never
//! changes for a new kind.
//!
//! A source turns durable `outbox_events` rows into [`SourceAction`]s and answers whether a viewer
//! may still see the object a notification points at. Both answers fail closed: an `Err` is never
//! read as permission, and a draft always names exactly one recipient.

use std::future::Future;
use std::pin::Pin;
use std::time::SystemTime;

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// One `outbox_events` row, as the consumer hands it to a source.
#[derive(Clone, Debug, PartialEq)]
pub struct SourceEvent<'a> {
    pub id: Uuid,
    pub event_type: &'a str,
    pub org_id: Option<Uuid>,
    pub aggregate_type: &'a str,
    pub aggregate_id: Uuid,
    /// `target_org_id` and `target_user_id` of a row written for one user only.
    pub target: Option<Recipient>,
    pub payload: &'a Value,
    pub occurred_at: SystemTime,
}

/// The one user a notification belongs to, in the org whose socket topic receives it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Recipient {
    pub org_id: Uuid,
    pub user_id: Uuid,
}

/// The person reading notifications, from the session. `is_guest` picks the permission subject type.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Viewer {
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub is_guest: bool,
}

/// What a notification points at, e.g. `conversation:{id}` or `message:{id}` under `conversation:{parent}`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TargetRef {
    pub target_type: String,
    pub id: Uuid,
    pub parent_id: Option<Uuid>,
}

/// A notification a source wants created for one recipient.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Draft {
    pub recipient: Recipient,
    /// Lower snake_case, prefixed with the source key: `chat_dm`, `chat_mention`.
    pub kind: &'static str,
    pub actor_id: Option<Uuid>,
    pub target: TargetRef,
    /// At most 140 characters; `None` when there is nothing to preview.
    pub preview: Option<String>,
    /// While a notification with the same (recipient, source, kind, group key) is unread, the new
    /// event updates it instead of adding a row.
    pub group_key: Option<String>,
    /// Order of events inside the group (chat: the message `seq`). Events reach the consumer in
    /// transaction-id order, not commit order, so a bump applies its preview, actor and time only
    /// when its `group_seq` is higher than the stored one. Requires `group_key`.
    pub group_seq: Option<i64>,
    /// When true, the draft is dropped if any notification of this (recipient, source, kind,
    /// group key) exists, read or unread: one notification per group, ever (chat: one per message
    /// per reactor). Requires `group_key`.
    pub once: bool,
}

/// What one event asks the Notification Center to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SourceAction {
    Notify(Draft),
    /// Marks the recipient's unread notification in this group read, e.g. after the user read the
    /// conversation in chat. It closes the group only when the stored `group_seq` is at most
    /// `up_to_seq`, so an event the reader has not seen yet stays unread.
    MarkRead {
        recipient: Recipient,
        kind: &'static str,
        group_key: String,
        up_to_seq: i64,
    },
    /// Marks the recipient's unread notifications of `kind` whose target's `parent_id` is
    /// `parent_id` and whose `group_seq` is at most `up_to_seq` read, e.g. thread replies in a
    /// conversation the user read up to `up_to_seq`.
    MarkReadByParent {
        recipient: Recipient,
        kind: &'static str,
        parent_id: Uuid,
        up_to_seq: i64,
    },
    /// The recipient may have lost sight of some notifications (left or removed from a
    /// conversation). The consumer recounts the unread notifications the recipient can still see
    /// and sends `notification.restricted` with that count.
    Recount {
        recipient: Recipient,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum SourceError {
    /// The event payload does not have the shape this source expects.
    #[error("malformed {event_type} payload: {reason}")]
    Payload { event_type: String, reason: String },
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    /// Any other failure, including a permission engine error. Never treated as "visible".
    #[error("{0}")]
    Other(String),
}

pub trait NotificationSource: Send + Sync {
    /// Lower snake_case and unique in the registry, e.g. `chat`. Stored in `notifications.source`.
    fn key(&self) -> &'static str;

    /// The `outbox_events.event_type` values this source reads.
    fn event_types(&self) -> &'static [&'static str];

    /// Turns one event into actions. Runs inside the consumer's transaction, on `conn`; it must not
    /// commit. Every `Notify` draft is still checked by the consumer (active member, not the actor,
    /// [`Self::visible`]) before it is stored.
    fn on_event<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>>;

    /// For each target, whether `viewer` may see it now. The result has one entry per target, in
    /// order. A source that cannot tell returns `Err`, never `true`.
    fn visible<'a>(
        &'a self,
        viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>>;
}
