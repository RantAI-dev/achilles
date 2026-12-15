//! Workspace Spaces, My Drive assets, stars and direct grants (docs/ARCHITECTURE.md).
//!
//! No HTTP here: the server maps [`WorkspaceError`] onto the error envelope through
//! `ApiError::from`. ADR-001: this crate reads only its own tables plus
//! `users.display_name`; it never reads `teams`. Membership questions go to perm or to
//! `achilles_contacts::find_membership`.

pub mod assets;
pub mod caller;
pub mod error;
pub mod hooks;
pub mod lists;
pub mod settings;
pub mod spaces;
pub mod team_space;
pub mod tuples;

use std::sync::Arc;

use achilles_perm::PermissionService;
use sqlx::PgPool;
use tokio::sync::Notify;

pub use caller::{WorkspaceCaller, WorkspaceContext};
pub use error::WorkspaceError;
pub use hooks::{
    AssetCreateGuard, AssetCreateRefusal, AssetCreateRequest, AssetCreateSource,
    NoopAssetCreateGuard, WorkspaceHooks, WorkspaceHooksBuilder, WorkspaceHooksError,
};
pub use settings::{SpaceCreationPolicy, WorkspaceSettings};
pub use team_space::PgTeamSpaceProvisioner;

/// Workspace operations over PostgreSQL, the permission service and the storage hooks.
/// One method per HTTP operation, each in the module of the slice that owns it.
#[derive(Clone)]
pub struct WorkspaceService {
    #[expect(dead_code, reason = "read by slices B to D; the bodies are todo!()")]
    pool: PgPool,
    #[expect(dead_code, reason = "read by slices B to D; the bodies are todo!()")]
    perm: Arc<dyn PermissionService>,
    #[expect(dead_code, reason = "read by slices B to D; the bodies are todo!()")]
    hooks: WorkspaceHooks,
    outbox_wake: Option<Arc<Notify>>,
}

impl std::fmt::Debug for WorkspaceService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceService").finish_non_exhaustive()
    }
}

impl WorkspaceService {
    #[must_use]
    pub fn new(pool: PgPool, perm: Arc<dyn PermissionService>, hooks: WorkspaceHooks) -> Self {
        Self {
            pool,
            perm,
            hooks,
            outbox_wake: None,
        }
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    #[expect(dead_code, reason = "called by slice B after commit")]
    pub(crate) fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }
}
