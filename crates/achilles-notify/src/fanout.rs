//! Live frames of one consumer batch. The consumer queues them inside its transaction, without a
//! count; after commit, each recipient's unread count is computed once and every frame of that
//! recipient gets it (docs/notifications.md, "Unread count follows visibility").

use std::collections::HashMap;
use std::time::SystemTime;

use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::count::visible_unread_count;
use crate::registry::NotificationRegistry;
use crate::source::{Recipient, SourceError, Viewer};
use crate::store;
use crate::types::{
    Notification, NotificationEvent, NotificationPublisher, NotificationReadEventData,
    NotificationRestrictedEventData, NotificationUpsertEventData,
};

/// The payload of a frame, before the unread count is known.
pub(crate) enum FrameBody {
    Upsert {
        event_type: &'static str,
        notification: Box<Notification>,
    },
    Read {
        ids: Option<Vec<String>>,
        up_to_occurred_at: Option<String>,
    },
    Restricted,
}

/// A frame waiting for commit. `viewer` is the recipient, with `is_guest` read from the active
/// membership inside the transaction.
pub(crate) struct PendingFrame {
    pub viewer: Viewer,
    pub body: FrameBody,
}

/// The recipient's viewer, or `None` when the user is not an active member of the org. A frame is
/// never sent to a user who is not an active member.
pub(crate) async fn active_viewer(
    conn: &mut PgConnection,
    recipient: Recipient,
) -> Result<Option<Viewer>, sqlx::Error> {
    let role = store::active_member_role(conn, recipient.org_id, recipient.user_id).await?;
    Ok(role.map(|role| Viewer {
        org_id: recipient.org_id,
        user_id: recipient.user_id,
        is_guest: role == "guest",
    }))
}

/// Queues a `notification.read` frame for the rows a source just closed. Nothing is queued when no
/// row closed, or when the recipient is not an active member.
pub(crate) async fn queue_read(
    conn: &mut PgConnection,
    frames: &mut Vec<PendingFrame>,
    recipient: Recipient,
    closed: Vec<Uuid>,
) -> Result<(), SourceError> {
    if closed.is_empty() {
        return Ok(());
    }
    let Some(viewer) = active_viewer(conn, recipient).await? else {
        return Ok(());
    };
    let ids: Vec<String> = closed.into_iter().map(|id| id.to_string()).collect();
    frames.push(PendingFrame {
        viewer,
        body: FrameBody::Read {
            ids: Some(ids),
            up_to_occurred_at: None,
        },
    });
    Ok(())
}

/// Counts once per recipient, then publishes the frames in queue order. A recipient whose count
/// fails loses this batch's frames; the rows themselves are already stored.
pub(crate) async fn publish_pending(
    pool: &PgPool,
    registry: &NotificationRegistry,
    publisher: &dyn NotificationPublisher,
    frames: Vec<PendingFrame>,
) {
    let mut counts: HashMap<Recipient, Option<i64>> = HashMap::new();
    for frame in &frames {
        let recipient = recipient_of(&frame.viewer);
        if counts.contains_key(&recipient) {
            continue;
        }
        let count = match visible_unread_count(pool, registry, &frame.viewer).await {
            Ok(count) => Some(count),
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "notification unread count failed; frames dropped for this recipient"
                );
                None
            }
        };
        counts.insert(recipient, count);
    }

    for frame in frames {
        let recipient = recipient_of(&frame.viewer);
        let Some(Some(unread_count)) = counts.get(&recipient).copied() else {
            continue;
        };
        match build_event(frame.body, unread_count, recipient.org_id) {
            Ok(event) => publisher.publish_to_user(recipient.org_id, recipient.user_id, event),
            Err(err) => {
                tracing::warn!(error = %err, "notification frame could not be encoded");
            }
        }
    }
}

fn recipient_of(viewer: &Viewer) -> Recipient {
    Recipient {
        org_id: viewer.org_id,
        user_id: viewer.user_id,
    }
}

fn build_event(
    body: FrameBody,
    unread_count: i64,
    org_id: Uuid,
) -> Result<NotificationEvent, serde_json::Error> {
    let (event_type, data) = match body {
        FrameBody::Upsert {
            event_type,
            notification,
        } => (
            event_type,
            serde_json::to_value(NotificationUpsertEventData {
                notification: *notification,
                unread_count,
            })?,
        ),
        FrameBody::Read {
            ids,
            up_to_occurred_at,
        } => (
            "notification.read",
            serde_json::to_value(NotificationReadEventData {
                ids,
                up_to_occurred_at,
                unread_count,
            })?,
        ),
        FrameBody::Restricted => (
            "notification.restricted",
            serde_json::to_value(NotificationRestrictedEventData { unread_count })?,
        ),
    };

    Ok(NotificationEvent {
        id: Uuid::now_v7(),
        event_type: event_type.to_owned(),
        occurred_at: SystemTime::now(),
        tenant_id: org_id,
        data,
    })
}
