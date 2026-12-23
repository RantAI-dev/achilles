//! Asset lists: My Drive, shared with me, starred and one Space, each in its own module.

pub mod cursor;
pub mod my_drive;
pub mod query;
pub mod shared_with_me;
pub mod space;
pub mod starred;
pub mod trash;

use crate::WorkspaceService;
use crate::assets::AssetView;
pub use crate::assets::principals::principals;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::load_view;
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
pub use query::{AssetListQuery, AssetSort, AssetSortKey, View};
use sqlx::{Postgres, Transaction};

/// One page of assets with the cursor to the next page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetPage {
    pub data: Vec<AssetView>,
    pub next_cursor: Option<String>,
}

impl WorkspaceService {
    /// Lists the caller's assets in one view, keyset paged by the query's sort: every
    /// view but Trash lists only live assets, and Trash lists only trashed ones.
    pub async fn list_assets(
        &self,
        caller: &WorkspaceCaller,
        query: &AssetListQuery,
        cursor: Option<&str>,
    ) -> Result<AssetPage, WorkspaceError> {
        let mut tx = self.begin_snapshot().await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let page = match query.view {
            View::MyDrive => my_drive::list(&mut tx, &ctx, query, cursor).await?,
            View::SharedWithMe => shared_with_me::list(&mut tx, &ctx, query, cursor).await?,
            View::Starred => starred::list(&mut tx, &ctx, query, cursor).await?,
            View::Space => space::list(&mut tx, &ctx, query, cursor).await?,
            View::Trash => trash::list(&mut tx, &ctx, query, cursor).await?,
        };
        tx.commit().await?;
        Ok(page)
    }

    /// Fetches one asset the caller can view, trashed or not.
    pub async fn get_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: uuid::Uuid,
    ) -> Result<AssetView, WorkspaceError> {
        let mut tx = self.begin_snapshot().await?;
        if !self
            .check_asset_on(&mut tx, caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let view = load_view(&mut tx, &ctx, &row).await?;
        tx.commit().await?;
        Ok(view)
    }

    /// One snapshot for what the caller reaches and for the rows read with it. At READ
    /// COMMITTED a person removed from a chat in between still counts as in it while the later
    /// statement shows what came after. Read only: nothing under it may write or lock a row.
    async fn begin_snapshot(&self) -> Result<Transaction<'static, Postgres>, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }
}
