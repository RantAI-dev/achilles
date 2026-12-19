//! Workspace Spaces, My Drive assets, stars and direct grants (docs/ARCHITECTURE.md).
//!
//! No HTTP here: the server maps [`WorkspaceError`] onto the error envelope through
//! `ApiError::from`. ADR-001: this crate reads only its own tables plus
//! `users.display_name`; it never reads `teams`. Membership questions go to perm or to
//! `achilles_contacts::find_membership`.

pub mod assets;
pub mod caller;
pub mod error;
pub mod files;
pub mod hooks;
pub mod lists;
pub mod settings;
pub mod share_links;
pub mod spaces;
pub mod storage;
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

/// Test seam around a user purge transaction's commit: replaces `tx.commit()` so a
/// test can lose the commit response while the transaction lands (the same seam
/// `achilles_blobs::BlobService::with_commit_seam_for_test` uses).
#[doc(hidden)]
pub type PurgeCommitSeam = Arc<
    dyn Fn(
            sqlx::Transaction<'static, sqlx::Postgres>,
        ) -> achilles_db::BoxFuture<'static, Result<(), sqlx::Error>>
        + Send
        + Sync,
>;

/// Workspace operations over PostgreSQL, the permission service and the storage hooks.
/// One method per HTTP operation, each in the module of the slice that owns it.
#[derive(Clone)]
pub struct WorkspaceService {
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    hooks: WorkspaceHooks,
    outbox_wake: Option<Arc<Notify>>,
    purge_commit_seam: Option<PurgeCommitSeam>,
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
            purge_commit_seam: None,
        }
    }

    /// Installs the purge commit seam used by the lost-commit-reply tests. Hidden:
    /// production wiring never sets it, and the real commit runs when it is absent.
    #[doc(hidden)]
    #[must_use]
    pub fn with_purge_commit_seam_for_test(mut self, seam: PurgeCommitSeam) -> Self {
        self.purge_commit_seam = Some(seam);
        self
    }

    /// Binds the shared outbox dispatcher wake, notified after a commit that deleted tuples.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    pub(crate) fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }
}
