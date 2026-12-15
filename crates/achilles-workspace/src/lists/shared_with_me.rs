//! Shared with me: other people's assets granted directly to the caller's principals.

#![expect(clippy::todo, unused_variables, reason = "bodies land in slice D")]

use sqlx::PgConnection;

use crate::caller::WorkspaceContext;
use crate::error::WorkspaceError;
use crate::lists::AssetPage;
use crate::lists::query::AssetListQuery;

pub async fn list(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    query: &AssetListQuery,
    cursor: Option<&str>,
) -> Result<AssetPage, WorkspaceError> {
    todo!()
}
