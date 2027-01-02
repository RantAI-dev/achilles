//! Registrations of pictures on a Doc or Slide (`workspace_asset_images`): the rows a copy of
//! its source carries over. A registration is permission to fetch, not a use of the bytes:
//! `blob.reclaim` removes it with a blob that nothing else uses.

use sqlx::PgConnection;
use uuid::Uuid;

/// Gives a copy of a Doc or Slide the images of its source, in the copy's transaction. A blob
/// that `blob.reclaim` has just deleted is left out instead of failing the copy: the key share
/// lock, taken in id order, waits for that job and then skips the row.
pub(crate) async fn copy_registrations(
    conn: &mut PgConnection,
    org_id: Uuid,
    source_asset_id: Uuid,
    new_asset_id: Uuid,
    added_by: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH kept AS ( \
             SELECT b.id, i.width, i.height FROM workspace_asset_images i \
             JOIN blobs b ON b.org_id = i.org_id AND b.id = i.blob_id \
             WHERE i.org_id = $1 AND i.asset_id = $2 \
             ORDER BY b.id FOR KEY SHARE OF b) \
         INSERT INTO workspace_asset_images (org_id, asset_id, blob_id, width, height, added_by) \
         SELECT $1, $3, id, width, height, $4 FROM kept",
    )
    .bind(org_id)
    .bind(source_asset_id)
    .bind(new_asset_id)
    .bind(added_by)
    .execute(&mut *conn)
    .await?;
    Ok(())
}
