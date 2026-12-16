//! Direct grants on one asset over HTTP: list, create, change and remove (W4-2b, PR A).
//!
//! Contract only: each body returns an error until the implementation lands. The acceptance tests
//! in `tests/acceptance/sharing.rs` define what each method must do. The one writer of
//! `workspace_asset_grants` stays `assets::grants::set_principal_role`.

use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::grants::AssetRole;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Who a grant names, as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GrantSubjectType {
    User,
    Guest,
    Group,
}

impl GrantSubjectType {
    /// The spelling the API sends.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Guest => "guest",
            Self::Group => "group",
        }
    }
}

/// The subject of one grant. `email` is set for a user or guest and is `None` for a group.
/// `display_name` is `None` when the subject no longer resolves in the org.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantSubjectView {
    pub subject_type: GrantSubjectType,
    pub id: Uuid,
    pub display_name: Option<String>,
    pub email: Option<String>,
}

/// One direct grant as the API returns it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetGrant {
    pub id: Uuid,
    pub subject: GrantSubjectView,
    pub role: AssetRole,
    /// `None` once the granting person's account is gone.
    pub granted_by: Option<Uuid>,
    pub created_at: String,
}

/// Who a new grant names: one email address, or one user group of the caller's org.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GrantTarget {
    Email(String),
    Group(Uuid),
}

/// Input to `create_grant`. `notify: false` writes no notification (PR B).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateGrant {
    pub target: GrantTarget,
    pub role: AssetRole,
    pub notify: bool,
}

/// What `create_grant` did: `created` is false when the subject already held a grant, whose role
/// was set instead (HTTP 200 rather than 201).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantWrite {
    pub grant: AssetGrant,
    pub created: bool,
}

/// One page of grants, newest first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GrantList {
    pub data: Vec<AssetGrant>,
    pub next_cursor: Option<String>,
}

/// The stand-in error of the contract. A database-class error that no test expects, so a test
/// that reaches a stub fails on its own assertion.
fn not_built() -> WorkspaceError {
    WorkspaceError::Database(sqlx::Error::Protocol(
        "asset sharing is not built yet".to_owned(),
    ))
}

impl WorkspaceService {
    /// Lists the direct grants on one asset the caller may share: `canShare` only.
    pub async fn list_grants(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        limit: i64,
        cursor: Option<&str>,
    ) -> Result<GrantList, WorkspaceError> {
        let _ = (self, caller, asset_id, limit, cursor);
        Err(not_built())
    }

    /// Grants `input.role` on one asset to the email's person or to the group, or sets the role
    /// of the grant the subject already holds.
    pub async fn create_grant(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        input: CreateGrant,
    ) -> Result<GrantWrite, WorkspaceError> {
        let _ = (self, caller, asset_id, input);
        Err(not_built())
    }

    /// Sets the role of one grant on the asset.
    pub async fn update_grant(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        grant_id: Uuid,
        role: AssetRole,
    ) -> Result<AssetGrant, WorkspaceError> {
        let _ = (self, caller, asset_id, grant_id, role);
        Err(not_built())
    }

    /// Removes one grant on the asset. A grantee may remove their own user grant.
    pub async fn delete_grant(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        grant_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let _ = (self, caller, asset_id, grant_id);
        Err(not_built())
    }
}
