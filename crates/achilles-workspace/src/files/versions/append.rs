//! The write of a new current version, and the answer to it.

use sqlx::PgConnection;
use uuid::Uuid;

use super::view::{FileVersion, load_version};
use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::{AssetView, load_view};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// The content of a new version. The blobs' references are the caller's to count.
pub(super) struct NewVersion<'a> {
    pub blob_id: Uuid,
    pub thumbnail_blob_id: Option<Uuid>,
    /// The blob the caller uploaded, by which the same POST again finds its version.
    pub uploaded_blob_id: Option<Uuid>,
    pub filename: Option<&'a str>,
    pub restored_from_version: Option<i32>,
}

/// Writes the file's next version, not pinned, made by the caller, and makes it current. The
/// caller holds the asset row, so no number is taken twice. Returns its id and number.
pub(super) async fn append_version(
    conn: &mut PgConnection,
    caller: &WorkspaceCaller,
    asset_id: Uuid,
    version: NewVersion<'_>,
) -> Result<(Uuid, i32), WorkspaceError> {
    let version_id = Uuid::now_v7();
    let number: i32 = sqlx::query_scalar(
        "INSERT INTO workspace_file_versions \
         (id, org_id, asset_id, version_number, blob_id, thumbnail_blob_id, is_pinned, \
          created_by, uploaded_blob_id, filename, restored_from_version) \
         SELECT $1, $2, $3, coalesce(max(version_number), 0) + 1, $4, $5, false, $6, $7, $8, $9 \
         FROM workspace_file_versions WHERE org_id = $2 AND asset_id = $3 \
         RETURNING version_number",
    )
    .bind(version_id)
    .bind(caller.org_id)
    .bind(asset_id)
    .bind(version.blob_id)
    .bind(version.thumbnail_blob_id)
    .bind(caller.user_id)
    .bind(version.uploaded_blob_id)
    .bind(version.filename)
    .bind(version.restored_from_version)
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = $3, updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(asset_id)
    .bind(version_id)
    .execute(&mut *conn)
    .await?;
    Ok((version_id, number))
}

impl WorkspaceService {
    /// The file and one of its versions as they read inside the writing transaction.
    pub(super) async fn file_and_version(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        version_id: Uuid,
    ) -> Result<(AssetView, FileVersion), WorkspaceError> {
        let row = fetch_asset_row(&mut *conn, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let asset = load_view(conn, &ctx, &row).await?;
        let version = load_version(conn, caller.org_id, asset_id, version_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        Ok((asset, version))
    }
}
