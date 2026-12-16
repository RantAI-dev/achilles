//! Workspace `NotificationSource` implementation (`key = "workspace"`), for direct asset grants.
//!
//! Consumes `workspace.asset_shared` (`consumer_only`). The real source lands with the W4-2b
//! notifications; until then it yields nothing and sees nothing.

use std::sync::Arc;

use achilles_notify::{
    BoxFuture, NotificationSource, SourceAction, SourceError, SourceEvent, TargetRef, Viewer,
};
use achilles_perm::PermissionService;
use sqlx::{PgConnection, PgPool};

/// Notification source for direct asset grants.
pub(crate) struct WorkspaceNotificationSource;

impl WorkspaceNotificationSource {
    pub(crate) fn new(_perm: Arc<dyn PermissionService>, _pool: PgPool) -> Self {
        Self
    }
}

impl NotificationSource for WorkspaceNotificationSource {
    fn key(&self) -> &'static str {
        "workspace"
    }

    fn event_types(&self) -> &'static [&'static str] {
        &["workspace.asset_shared"]
    }

    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move { Ok(Vec::new()) })
    }

    fn visible<'a>(
        &'a self,
        _viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move { Ok(vec![false; targets.len()]) })
    }
}
