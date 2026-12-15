//! Asset lists: My Drive, shared with me, starred and one Space, each in its own module.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice D")]

pub mod cursor;
pub mod my_drive;
pub mod query;
pub mod shared_with_me;
pub mod space;
pub mod starred;

use crate::WorkspaceService;
use crate::assets::AssetView;
pub use crate::assets::principals::principals;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
pub use query::{AssetListQuery, AssetSort, AssetSortKey, View};

/// One page of assets with the cursor to the next page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetPage {
    pub data: Vec<AssetView>,
    pub next_cursor: Option<String>,
}

impl WorkspaceService {
    /// Lists the caller's assets in one view, trashed assets excluded, keyset paged by
    /// the query's sort.
    pub async fn list_assets(
        &self,
        caller: &WorkspaceCaller,
        query: &AssetListQuery,
        cursor: Option<&str>,
    ) -> Result<AssetPage, WorkspaceError> {
        todo!()
    }

    /// Fetches one asset the caller can view, trashed or not.
    pub async fn get_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: uuid::Uuid,
    ) -> Result<AssetView, WorkspaceError> {
        todo!()
    }
}
