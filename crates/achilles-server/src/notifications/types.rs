//! Wire DTOs and OpenAPI schemas for `/v1/notifications*` and `/v1/notification-settings`.

use achilles_notify::{Notification, NotificationSettings, NotificationTarget, Page};
use serde::{Deserialize, Serialize};

/// Object referenced by a notification (`conversation` or `message`).
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationTargetResponse {
    #[serde(rename = "type")]
    pub target_type: String,
    pub id: String,
    #[schema(required = true)]
    pub parent_id: Option<String>,
}

impl From<NotificationTarget> for NotificationTargetResponse {
    fn from(target: NotificationTarget) -> Self {
        Self {
            target_type: target.target_type,
            id: target.id,
            parent_id: target.parent_id,
        }
    }
}

/// Notification item returned by list endpoints.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationResponse {
    pub id: String,
    pub recipient_id: String,
    pub kind: String,
    pub source: String,
    #[schema(required = true)]
    pub actor_id: Option<String>,
    #[schema(required = true)]
    pub target: Option<NotificationTargetResponse>,
    #[schema(required = true)]
    pub preview: Option<String>,
    pub count: i32,
    pub is_read: bool,
    #[schema(required = true)]
    pub read_at: Option<String>,
    pub is_silent: bool,
    pub is_restricted: bool,
    pub occurred_at: String,
    pub created_at: String,
}

impl From<Notification> for NotificationResponse {
    fn from(n: Notification) -> Self {
        Self {
            id: n.id,
            recipient_id: n.recipient_id,
            kind: n.kind,
            source: n.source,
            actor_id: n.actor_id,
            target: n.target.map(NotificationTargetResponse::from),
            preview: n.preview,
            count: n.count,
            is_read: n.is_read,
            read_at: n.read_at,
            is_silent: n.is_silent,
            is_restricted: n.is_restricted,
            occurred_at: n.occurred_at,
            created_at: n.created_at,
        }
    }
}

/// Keyset page of notifications.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationPageResponse {
    pub data: Vec<NotificationResponse>,
    #[schema(required = true)]
    pub next_cursor: Option<String>,
}

impl From<Page<Notification>> for NotificationPageResponse {
    fn from(page: Page<Notification>) -> Self {
        Self {
            data: page
                .data
                .into_iter()
                .map(NotificationResponse::from)
                .collect(),
            next_cursor: page.next_cursor,
        }
    }
}

/// Unread count response for `GET /v1/notifications/unread-count` and `POST /v1/notifications/read-all`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnreadCountResponse {
    pub unread_count: i64,
}

/// Request body for `POST /v1/notifications/read-all`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) struct ReadAllNotificationsRequest {
    #[schema(required = true)]
    pub up_to_occurred_at: Option<String>,
}

/// Do Not Disturb settings for the authenticated user in their current organization.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotificationSettingsResponse {
    pub is_dnd_enabled: bool,
    #[schema(required = true)]
    pub dnd_ends_at: Option<String>,
    pub is_dnd_active: bool,
}

impl From<NotificationSettings> for NotificationSettingsResponse {
    fn from(settings: NotificationSettings) -> Self {
        Self {
            is_dnd_enabled: settings.is_dnd_enabled,
            dnd_ends_at: settings.dnd_ends_at,
            is_dnd_active: settings.is_dnd_active,
        }
    }
}

/// Request body for `PUT /v1/notification-settings`.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[allow(dead_code, reason = "used for OpenAPI schema generation")]
pub(crate) struct UpdateNotificationSettingsRequest {
    pub is_dnd_enabled: bool,
    #[schema(required = true)]
    pub dnd_ends_at: Option<String>,
}
