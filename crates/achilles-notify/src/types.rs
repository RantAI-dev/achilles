//! Domain types, caller identity, preview trimming, and live publisher trait for `achilles-notify`.

use std::time::SystemTime;

use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

pub const MAX_PREVIEW_CHARS: usize = 140;

/// Authenticated notification caller, constructed from the HTTP session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caller {
    pub org_id: Uuid,
    pub user_id: Uuid,
    pub is_guest: bool,
}

impl Caller {
    #[must_use]
    pub const fn viewer(self) -> crate::Viewer {
        crate::Viewer {
            org_id: self.org_id,
            user_id: self.user_id,
            is_guest: self.is_guest,
        }
    }
}

/// Target object pointed to by a stored notification.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTarget {
    #[serde(rename = "type")]
    pub target_type: String,
    pub id: String,
    pub parent_id: Option<String>,
}

/// Notification view returned by list endpoints and live WebSocket frames.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notification {
    pub id: String,
    pub recipient_id: String,
    pub kind: String,
    pub source: String,
    pub actor_id: Option<String>,
    pub target: Option<NotificationTarget>,
    pub preview: Option<String>,
    pub count: i32,
    pub is_read: bool,
    pub read_at: Option<String>,
    pub is_silent: bool,
    pub is_restricted: bool,
    pub occurred_at: String,
    pub created_at: String,
}

/// Keyset page wrapper.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_cursor: Option<String>,
}

impl<T> Page<T> {
    /// Converts every element in the page.
    pub fn map<U>(self, mut f: impl FnMut(T) -> U) -> Page<U> {
        Page {
            data: self.data.into_iter().map(&mut f).collect(),
            next_cursor: self.next_cursor,
        }
    }
}

/// Raw query parameters for `GET /v1/notifications`.
#[derive(Clone, Debug, Default)]
pub struct ListParams {
    pub limit: Option<String>,
    pub cursor: Option<String>,
    pub unread_only: Option<String>,
}

/// Per-user, per-org Do Not Disturb settings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotificationSettings {
    pub is_dnd_enabled: bool,
    pub dnd_ends_at: Option<String>,
    pub is_dnd_active: bool,
}

/// Live notification event delivered to a user's active WebSocket connections after commit.
#[derive(Clone, Debug, PartialEq)]
pub struct NotificationEvent {
    pub id: Uuid,
    pub event_type: String,
    pub occurred_at: SystemTime,
    pub tenant_id: Uuid,
    pub data: Value,
}

/// Sink for delivering live notification events to `(org_id, user_id)` without coupling
/// `achilles-notify` to `achilles-realtime`.
pub trait NotificationPublisher: Send + Sync {
    /// Publishes `event` to every ready socket of `(org_id, user_id)`.
    fn publish_to_user(&self, org_id: Uuid, user_id: Uuid, event: NotificationEvent);
}

/// Payload for `notification.created` and `notification.updated`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationUpsertEventData {
    pub notification: Notification,
    pub unread_count: i64,
}

/// Payload for `notification.read`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationReadEventData {
    pub ids: Option<Vec<String>>,
    pub up_to_occurred_at: Option<String>,
    pub unread_count: i64,
}

/// Payload for `notification.restricted`: the badge count only.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationRestrictedEventData {
    pub unread_count: i64,
}

/// Trims leading/trailing whitespace and truncates to at most 140 Unicode scalar values.
/// Returns `None` when the trimmed string is empty.
#[must_use]
pub fn trim_preview(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_PREVIEW_CHARS).collect())
}

#[cfg(test)]
#[allow(clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn trim_preview_trims_cuts_at_140_chars_and_returns_none_when_empty() {
        assert_eq!(trim_preview(""), None);
        assert_eq!(trim_preview("   \n\t  "), None);
        assert_eq!(
            trim_preview("  hello world  "),
            Some("hello world".to_owned())
        );

        let accented = format!("   {}   ", "é".repeat(200));
        let cut = trim_preview(&accented).expect("non-empty");
        assert_eq!(cut.chars().count(), 140);
        assert_eq!(cut, "é".repeat(140));
    }
}
