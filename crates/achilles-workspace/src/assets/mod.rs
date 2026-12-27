//! Assets: rows in My Drive or in a Space, owned by one person, shared by direct grants.

pub mod ai_exclusion;
pub mod create;
pub mod document_access;
pub mod document_write;
pub mod duplicate;
mod export;
mod for_chat;
pub mod grants;
pub mod moving;
pub mod principals;
pub mod purge;
pub mod purge_page;
pub mod rename;
pub mod row;
pub mod sharing;
pub mod stars;
pub mod trash;
pub mod trash_summary;
mod versions;
pub mod view;

use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

use crate::error::WorkspaceError;

pub use create::{create_asset, create_asset_with_id};
pub use document_access::DocumentAccessInfo;
pub use document_write::DocumentWriteAccess;
pub use export::ExportImage;
pub use grants::{AssetRole, GrantSubject, set_principal_role};
pub use moving::set_location;
pub use principals::Principals;
pub use row::{lock_live_asset, lock_live_asset_shared};
pub use sharing::{
    AssetGrant, CreateGrant, GrantList, GrantSubjectType, GrantSubjectView, GrantTarget, GrantWrite,
};
pub use trash_summary::register_job_handlers;
pub use view::{AccessContext, AssetView, SpaceScope, asset_view};

/// One row of `workspace_assets` with the names list and get queries join in.
/// `space_name` is set only when the caller may view the Space; timestamps are
/// preformatted UTC strings (`trashed_at` and `purge_at` are null or formatted).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetRow {
    pub id: Uuid,
    pub org_id: Uuid,
    pub kind: AssetKind,
    pub title: String,
    pub owner_id: Uuid,
    pub owner_display_name: String,
    pub space_id: Option<Uuid>,
    pub space_name: Option<String>,
    pub trashed_at: Option<String>,
    pub purge_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub ai_excluded: bool,
}

/// Input to the HTTP asset create: a new empty asset in My Drive or in a Space.
#[derive(Clone, Debug)]
pub struct CreateAssetInput {
    pub kind: AssetKind,
    pub title: String,
    pub space_id: Option<Uuid>,
}

/// A trimmed asset title: 1 to 255 characters, no control characters. Anything else is a
/// field error on `/title`, shared by create, rename, duplicate and create from a chat.
pub fn valid_title(raw: &str) -> Result<String, WorkspaceError> {
    let title = raw.trim();
    let length = title.chars().count();
    if length == 0 || length > 255 || title.chars().any(char::is_control) {
        return Err(WorkspaceError::field(
            "/title",
            "invalid",
            "Title must be between 1 and 255 characters.",
        ));
    }
    Ok(title.to_owned())
}

/// What `assets::create_asset` inserts, with where the create comes from.
#[derive(Clone, Debug)]
pub struct NewAsset {
    pub kind: AssetKind,
    pub title: String,
    pub space_id: Option<Uuid>,
    pub ai_excluded: bool,
    pub source: crate::hooks::AssetCreateSource,
}
