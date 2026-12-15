//! Computing the `Asset` JSON fields (`access`, `space`, `isStarred`) once per request:
//! three shallow Space listings plus the caller's principals, never a per-row check.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice C")]

use std::collections::HashSet;

use achilles_core::asset_kind::AssetKind;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::AssetRow;
use crate::assets::grants::AssetRole;
use crate::assets::principals::Principals;
use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;

/// What one request learned about the caller: the Spaces they view, edit and manage,
/// and the principals a grant may name for them.
pub struct AccessContext {
    pub caller_user_id: Uuid,
    pub caller_is_guest: bool,
    pub viewer_space_ids: HashSet<Uuid>,
    pub editor_space_ids: HashSet<Uuid>,
    pub manager_space_ids: HashSet<Uuid>,
    pub principals: Principals,
}

impl AccessContext {
    /// Loads the context with three `list_objects_shallow` calls on `space` (viewer,
    /// editor, manager) plus `principals`, once per request.
    pub async fn load(
        conn: &mut PgConnection,
        ctx: &WorkspaceContext<'_>,
    ) -> Result<AccessContext, WorkspaceError> {
        todo!()
    }
}

/// The caller's role on one asset, as the API shows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetAccessRole {
    Owner,
    Editor,
    Commenter,
    Viewer,
}

impl AssetAccessRole {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Editor => "editor",
            Self::Commenter => "commenter",
            Self::Viewer => "viewer",
        }
    }
}

/// The caller's actions on one asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AssetAccess {
    pub role: AssetAccessRole,
    pub can_rename: bool,
    pub can_move: bool,
    pub can_share: bool,
    pub can_duplicate: bool,
}

/// The Space an asset sits in, when the caller may view that Space.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetSpace {
    pub id: Uuid,
    pub name: String,
}

/// One asset as the API returns it, already judged for this caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetView {
    pub id: Uuid,
    pub kind: AssetKind,
    pub title: String,
    pub owner_id: Uuid,
    pub owner_display_name: String,
    pub space: Option<AssetSpace>,
    pub is_starred: bool,
    pub created_at: String,
    pub updated_at: String,
    pub trashed_at: Option<String>,
    pub purge_at: Option<String>,
    pub access: AssetAccess,
}

/// Computes one asset's view from the request context, its row, the caller's direct
/// grant role on it (if any) and whether the caller starred it.
pub fn asset_view(
    ctx: &AccessContext,
    row: &AssetRow,
    grant_role: Option<AssetRole>,
    starred: bool,
) -> AssetView {
    todo!()
}
