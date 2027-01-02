//! Workspace Spaces, My Drive assets, stars and direct grants (docs/ARCHITECTURE.md).
//!
//! No HTTP here: the server maps [`WorkspaceError`] onto the error envelope through
//! `ApiError::from`. ADR-001: this crate reads only its own tables plus
//! `users.display_name`. Membership questions go to perm or to
//! `achilles_contacts::find_membership`. The exceptions are the access locks in
//! `share_links/gate.rs`, and the name of a chat that holds a grant (`assets/sharing/read.rs`).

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
use uuid::Uuid;

use crate::assets::{AssetGrant, AssetRole};

pub use caller::{WorkspaceCaller, WorkspaceContext};
pub use error::WorkspaceError;
pub use hooks::{
    AssetCreateGuard, AssetCreateRefusal, AssetCreateRequest, AssetCreateSource,
    NoopAssetCreateGuard, WorkspaceHooks, WorkspaceHooksBuilder, WorkspaceHooksError,
};
pub use settings::{SpaceCreationPolicy, WorkspaceSettings};
pub use team_space::PgTeamSpaceProvisioner;

/// Test seam around a Workspace transaction's commit (a user purge, a remove-all grant
/// removal): replaces `tx.commit()` so a test can lose the commit reply after it lands,
/// fail it, or spend time in it. Hidden: production wiring never sets it, and the real
/// commit runs when it is absent.
#[doc(hidden)]
pub type CommitSeam = Arc<
    dyn Fn(
            sqlx::Transaction<'static, sqlx::Postgres>,
        ) -> achilles_db::BoxFuture<'static, Result<(), sqlx::Error>>
        + Send
        + Sync,
>;

/// Told the asset and the direct grant that was just created, raised or lowered. It runs inside
/// the request, so it must neither wait nor fail.
pub type ChangedGrantListener = Arc<dyn Fn(Uuid, &AssetGrant) + Send + Sync>;

/// Workspace operations over PostgreSQL, the permission service and the storage hooks.
/// One method per HTTP operation, each in the module of the slice that owns it.
#[derive(Clone)]
pub struct WorkspaceService {
    pool: PgPool,
    perm: Arc<dyn PermissionService>,
    hooks: WorkspaceHooks,
    outbox_wake: Option<Arc<Notify>>,
    changed_grant_listener: Option<ChangedGrantListener>,
    commit_seam: Option<CommitSeam>,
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
            changed_grant_listener: None,
            commit_seam: None,
        }
    }

    /// Installs the commit seam used by the commit-outcome tests (see [`CommitSeam`]).
    /// Hidden: production wiring never sets it.
    #[doc(hidden)]
    #[must_use]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.commit_seam = Some(seam);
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

    /// Binds the listener for direct grants whose role changed.
    #[must_use]
    pub fn with_changed_grant_listener(mut self, listener: ChangedGrantListener) -> Self {
        self.changed_grant_listener = Some(listener);
        self
    }

    /// The registered hooks, for callers that judge a kind before they call the service.
    #[must_use]
    pub fn hooks(&self) -> &WorkspaceHooks {
        &self.hooks
    }

    /// Call after the commit, or the listener may read the old role. `previous` is `None` for a
    /// new grant and for a stored role that does not parse.
    pub(crate) fn tell_changed_grant(
        &self,
        asset_id: Uuid,
        previous: Option<AssetRole>,
        grant: &AssetGrant,
    ) {
        if previous != Some(grant.role)
            && let Some(listener) = &self.changed_grant_listener
        {
            listener(asset_id, grant);
        }
    }
}
