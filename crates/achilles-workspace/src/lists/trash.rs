//! Trash: the caller's restorable trashed assets (their own anywhere, plus any Space
//! they manage), newest `trashed_at` first.

use sqlx::PgConnection;

use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;
use crate::lists::AssetPage;
use crate::lists::query::{AssetListQuery, View, run_list};

pub async fn list(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    query: &AssetListQuery,
    cursor: Option<&str>,
) -> Result<AssetPage, WorkspaceError> {
    run_list(conn, ctx, query, cursor, View::Trash).await
}
