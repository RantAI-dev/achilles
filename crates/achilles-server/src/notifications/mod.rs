//! Notification Center endpoints (`/v1/notifications*`, `/v1/notification-settings`),
//! chat notification source, and WebSocket publisher adapter.

mod calendar_source;
mod calls_source;
mod chat_reactions;
mod chat_source;
mod chat_threads;
mod docs_source;
mod handlers;
pub(crate) mod preview;
mod publisher;
mod types;
mod work_source;
mod workspace_source;

use std::sync::Arc;

use crate::body_limit::MAX_BODY_BYTES;
use achilles_auth::OrgRole;
use achilles_core::error::ApiError;
use achilles_notify::{Caller, NotificationPublisher, NotificationRegistry, NotificationService};
use axum::Router;
use axum::extract::{DefaultBodyLimit, FromRef, FromRequestParts};
use axum::http::request::Parts;
use sqlx::PgPool;

pub(crate) use calendar_source::CalendarNotificationSource;
pub(crate) use calls_source::CallsNotificationSource;
pub(crate) use chat_source::ChatNotificationSource;
pub(crate) use docs_source::DocsNotificationSource;
pub(crate) use publisher::GatewayNotificationPublisher;
pub(crate) use work_source::WorkNotificationSource;
pub(crate) use workspace_source::WorkspaceNotificationSource;

/// Constructs the work [`achilles_notify::NotificationSource`] for integration tests.
#[must_use]
pub fn work_source_for_test(pool: PgPool) -> Arc<dyn achilles_notify::NotificationSource> {
    Arc::new(WorkNotificationSource::new(pool))
}

/// Constructs the workspace [`achilles_notify::NotificationSource`] for integration tests.
#[must_use]
pub fn workspace_source_for_test(
    perm: Arc<dyn achilles_perm::PermissionService>,
    pool: PgPool,
) -> Arc<dyn achilles_notify::NotificationSource> {
    Arc::new(workspace_source::WorkspaceNotificationSource::new(
        perm, pool,
    ))
}

/// Constructs the calls [`achilles_notify::NotificationSource`] for integration tests.
#[must_use]
pub fn calls_source_for_test(
    perm: Arc<dyn achilles_perm::PermissionService>,
    pool: PgPool,
) -> Arc<dyn achilles_notify::NotificationSource> {
    Arc::new(CallsNotificationSource::new(perm, pool))
}

/// Constructs the chat [`achilles_notify::NotificationSource`] for integration tests.
#[must_use]
pub fn chat_source_for_test(
    perm: Arc<dyn achilles_perm::PermissionService>,
    pool: PgPool,
) -> Arc<dyn achilles_notify::NotificationSource> {
    Arc::new(ChatNotificationSource::new(perm, pool))
}

use crate::auth::{AuthState, Session};

/// Shared state for `/v1/notifications*` and `/v1/notification-settings`.
#[derive(Clone)]
pub struct NotificationsState {
    pub(crate) auth: AuthState,
    pool: PgPool,
    registry: Arc<NotificationRegistry>,
    publisher: Arc<dyn NotificationPublisher>,
}

impl NotificationsState {
    /// Creates [`NotificationsState`] sharing `pool`, `registry`, and `publisher`.
    #[must_use]
    pub fn new(
        auth: AuthState,
        pool: PgPool,
        registry: Arc<NotificationRegistry>,
        publisher: Arc<dyn NotificationPublisher>,
    ) -> Self {
        Self {
            auth,
            pool,
            registry,
            publisher,
        }
    }

    pub(crate) fn service(&self) -> NotificationService {
        NotificationService::new(
            self.pool.clone(),
            Arc::clone(&self.registry),
            Arc::clone(&self.publisher),
        )
    }
}

impl FromRef<NotificationsState> for AuthState {
    fn from_ref(state: &NotificationsState) -> Self {
        state.auth.clone()
    }
}

/// Authenticated notification caller extracted from the session cookie.
pub struct NotifyCaller(pub Caller);

impl FromRequestParts<NotificationsState> for NotifyCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &NotificationsState,
    ) -> Result<Self, Self::Rejection> {
        let session = Session::from_request_parts(parts, &state.auth).await?;
        Ok(Self(Caller {
            org_id: session.ctx.org_id,
            user_id: session.ctx.user_id,
            is_guest: session.ctx.org_role == OrgRole::Guest,
        }))
    }
}

/// All `/v1/notifications*` and `/v1/notification-settings` routes with a 16 KiB body limit.
pub(crate) fn router() -> Router<NotificationsState> {
    handlers::router().layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

/// OpenAPI paths and schemas for notification endpoints.
pub(crate) fn openapi() -> utoipa::openapi::OpenApi {
    use utoipa::OpenApi as _;
    handlers::NotificationsDoc::openapi()
}
