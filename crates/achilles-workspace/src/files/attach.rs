//! Attaching a ready blob as version 1 of a new Drive file asset:
//! once per blob, consuming its upload reservation when it has one, and judging the org quota
//! under the org row lock when it does not.

use achilles_blobs::lock_ready_blob;
use achilles_core::asset_kind::AssetKind;
use serde_json::json;
use uuid::Uuid;

use super::from_blob_error;
use crate::WorkspaceService;
use crate::assets::create::create_asset;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::assets::view::{AccessContext, AssetView, load_view_with_access};
use crate::assets::{NewAsset, valid_title};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateSource;
use crate::storage::{apply_ref_delta, lock_org_storage, take_reservation};

impl WorkspaceService {
    /// Attaches `blob_id` as a new file asset owned by `caller`, in My Drive or in a Space
    /// they can edit. The title defaults to the blob's filename. One transaction: the asset
    /// create first (it locks the Space and checks edit), then the org row, then the blob
    /// checks under that lock, so two concurrent attaches of one blob give one 201 and one
    /// 409, never two versions.
    pub async fn attach_file(
        &self,
        caller: &WorkspaceCaller,
        blob_id: Uuid,
        title: Option<String>,
        space_id: Option<Uuid>,
    ) -> Result<AssetView, WorkspaceError> {
        // My Drive is members only, exactly as at upload-init: without this, a guest could
        // upload through the plain blob route and land the file here instead. A Space attach
        // is still judged by the Space editor check in create_asset.
        if space_id.is_none() {
            caller.require_not_guest()?;
        }
        let title = match title {
            Some(raw) => valid_title(&raw)?,
            None => match self.blob_filename(caller, blob_id).await? {
                Some(filename) => {
                    valid_title(&filename).unwrap_or_else(|_| "Untitled file".to_owned())
                }
                // The authoritative check inside the transaction answers 404 for a blob that
                // is absent or another person's; this placeholder only keeps the insert valid
                // until that check rolls the transaction back.
                None => "Untitled file".to_owned(),
            },
        };

        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        // The access context is loaded before the transaction opens, on the one pooled
        // connection load_from_pool takes and returns: its permission listings run on that
        // connection, and after lock_org_storage this request must need no further
        // connection. With a small pool, nine attaches waiting on the org row would
        // otherwise hold every connection while the holder waited for one to load its view,
        // until the acquire timeout failed it.
        let access = AccessContext::load_from_pool(&self.pool, &ctx).await?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The organization row first, before the Space or asset row create_asset locks: an
        // organization delete takes it before cascading to those rows.
        lock_organization_shared(&mut tx, caller.org_id).await?;
        let copy = create_asset(
            &mut tx,
            &ctx,
            NewAsset {
                kind: AssetKind::File,
                title,
                space_id,
                ai_excluded: false,
                source: AssetCreateSource::New,
            },
        )
        .await?;

        let storage = lock_org_storage(&mut tx, caller.org_id).await?;

        // Another org's blob and another person's blob read exactly like an unknown id.
        let uploaded_by: Option<Option<Uuid>> =
            sqlx::query_scalar("SELECT uploaded_by FROM blobs WHERE org_id = $1 AND id = $2")
                .bind(caller.org_id)
                .bind(blob_id)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(uploaded_by) = uploaded_by else {
            return Err(WorkspaceError::NotFound);
        };
        if uploaded_by != Some(caller.user_id) {
            return Err(WorkspaceError::NotFound);
        }

        // Checked after the org row is locked: the winner's refs row is visible here, so a
        // concurrent attach of the same blob is refused before it can write a second version.
        let already_attached: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM workspace_blob_refs \
             WHERE org_id = $1 AND blob_id = $2) \
             OR EXISTS (SELECT 1 FROM crdt_snapshot_blob_pins \
             WHERE org_id = $1 AND blob_id = $2)",
        )
        .bind(caller.org_id)
        .bind(blob_id)
        .fetch_one(&mut *tx)
        .await?;
        if already_attached {
            return Err(WorkspaceError::Conflict(
                "This upload has already been added to Drive.",
            ));
        }

        // An import deletes its source when it ends, so the source never becomes a file. Read
        // under the same storage lock the import is queued under.
        let importing: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM office_import_jobs \
             WHERE org_id = $1 AND active_source_blob_id = $2)",
        )
        .bind(caller.org_id)
        .bind(blob_id)
        .fetch_one(&mut *tx)
        .await?;
        if importing {
            return Err(WorkspaceError::Conflict("This upload is being imported."));
        }

        let consumed = take_reservation(&mut tx, caller.org_id, blob_id).await?;

        let ready = lock_ready_blob(&mut tx, caller.org_id, blob_id)
            .await
            .map_err(from_blob_error)?;

        if consumed.is_none() {
            // No reservation was consumed (a plain /v1/blobs upload, or an expired one):
            // the blob counts now, so the full org quota decides under the org lock.
            self.require_room(&mut tx, caller.org_id, &storage, ready.size_bytes)
                .await?;
        }

        apply_ref_delta(&mut tx, caller.org_id, blob_id, ready.size_bytes, 1, 0).await?;

        let version_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO workspace_file_versions \
             (id, org_id, asset_id, version_number, blob_id, is_pinned, created_by) \
             VALUES ($1, $2, $3, 1, $4, false, $5)",
        )
        .bind(version_id)
        .bind(caller.org_id)
        .bind(copy.id)
        .bind(blob_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE workspace_assets SET current_file_version_id = $3, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(copy.id)
        .bind(version_id)
        .execute(&mut *tx)
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.file_version_created",
                "asset",
                copy.id,
                json!({
                    "versionNumber": 1,
                    "blobId": blob_id,
                    "sizeBytes": ready.size_bytes,
                }),
            )
            .await?;

        let row = fetch_asset_row(&mut *tx, caller.org_id, copy.id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &row).await?;
        tx.commit().await?;
        Ok(view)
    }

    /// The filename a title-less attach starts from, readable only for the caller's own blob
    /// in their org; the transaction re-checks both under the org lock.
    async fn blob_filename(
        &self,
        caller: &WorkspaceCaller,
        blob_id: Uuid,
    ) -> Result<Option<String>, WorkspaceError> {
        let filename: Option<String> = sqlx::query_scalar(
            "SELECT filename FROM blobs \
             WHERE org_id = $1 AND id = $2 AND uploaded_by = $3",
        )
        .bind(caller.org_id)
        .bind(blob_id)
        .bind(caller.user_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(filename)
    }
}
