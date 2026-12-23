//! Browser thumbnails: the server holds the bytes on their own
//! route, checks permission before reading the body (the route does that), reserves quota
//! for the thumbnail blob, then commits it onto the version read before the upload. A failed
//! commit always runs the compensating transaction: release the reservation and schedule
//! the reclaim, so a changed asset never strands a reserved blob.

use achilles_blobs::lock_ready_blob;
use achilles_blobs::schedule_blob_reclaim;
use achilles_core::asset_kind::AssetKind;
use uuid::Uuid;

use super::from_blob_error;
use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::assets::view::{AccessContext, AssetView, load_view_with_access};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::storage::{apply_ref_delta, lock_org_storage, take_reservation};

const STALE_VERSION: &str = "This file has changed; upload the thumbnail again.";

/// What the caller may thumbnail, read before the thumbnail bytes are uploaded: the current
/// version the commit must still find current.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ThumbnailPrep {
    pub version_id: Uuid,
}

impl WorkspaceService {
    /// [`Self::prepare_thumbnail_at`] for a caller that names no version.
    pub async fn prepare_thumbnail(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<ThumbnailPrep, WorkspaceError> {
        self.prepare_thumbnail_at(caller, asset_id, None).await
    }

    /// Judges a thumbnail upload and reads the version it will land on: editor on the asset
    /// (404 when the caller cannot view it, 403 when viewer only), a live `file` asset whose
    /// current blob announced an image type, and `drawn_from`, the version the picture was
    /// drawn from, still current (else 409 `conflict`).
    pub async fn prepare_thumbnail_at(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        drawn_from: Option<Uuid>,
    ) -> Result<ThumbnailPrep, WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_asset(caller, asset_id, "editor").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let prep = sqlx::query_as::<_, (Option<Uuid>, Option<i32>, Option<String>)>(
            "SELECT v.id, v.version_number, b.detected_type \
             FROM workspace_assets a \
             LEFT JOIN workspace_file_versions v \
               ON v.org_id = a.org_id AND v.asset_id = a.id \
               AND v.id = a.current_file_version_id \
             LEFT JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
             WHERE a.org_id = $1 AND a.id = $2",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;

        if row.trashed_at.is_some() {
            return Err(WorkspaceError::AssetTrashed);
        }
        if row.kind != AssetKind::File {
            return Err(WorkspaceError::Conflict(
                "Only a live Drive file can have a thumbnail.",
            ));
        }
        let Some((Some(version_id), Some(version_number), detected_type)) = prep else {
            return Err(WorkspaceError::Conflict(
                "This file has no uploaded content yet.",
            ));
        };
        if !detected_type
            .as_deref()
            .is_some_and(|kind| kind.starts_with("image/"))
        {
            return Err(WorkspaceError::Conflict(
                "Thumbnails are only available for image files.",
            ));
        }
        // A browser tab of the previous release names no version. It may reach version 1
        // only, so its picture never lands on a later version it was not drawn from.
        let drawn_from_current = match drawn_from {
            Some(drawn_from) => drawn_from == version_id,
            None => version_number == 1,
        };
        if !drawn_from_current {
            return Err(WorkspaceError::Conflict(STALE_VERSION));
        }
        Ok(ThumbnailPrep { version_id })
    }

    /// Commits an uploaded thumbnail blob onto the version read by
    /// [`Self::prepare_thumbnail`]. When the commit transaction fails for any reason, the
    /// compensating transaction releases the thumbnail's reservation and schedules its
    /// reclaim before the error is returned.
    pub async fn commit_thumbnail(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        expected_version_id: Uuid,
        thumbnail_blob_id: Uuid,
    ) -> Result<AssetView, WorkspaceError> {
        // Only the access listings load before the transaction, so the locked section stays
        // short. The viewer and editor re-checks run inside the
        // transaction, on its own connection, after the asset row locks: a grant removed
        // while this commit waits for that row must refuse it, not slip through on the
        // answer from before the wait.
        let attempt = async {
            let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
            let access = AccessContext::load_from_pool(&self.pool, &ctx).await?;
            self.commit_thumbnail_tx(
                caller,
                asset_id,
                expected_version_id,
                thumbnail_blob_id,
                &ctx,
                &access,
            )
            .await
        };
        match attempt.await {
            Ok(view) => Ok(view),
            Err(err) => {
                if let Err(cause) = self
                    .compensate_thumbnail(caller.org_id, thumbnail_blob_id)
                    .await
                {
                    tracing::warn!(
                        org_id = %caller.org_id,
                        thumbnail_blob_id = %thumbnail_blob_id,
                        error = %cause,
                        "releasing a failed thumbnail upload failed"
                    );
                }
                Err(err)
            }
        }
    }

    async fn commit_thumbnail_tx(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        expected_version_id: Uuid,
        thumbnail_blob_id: Uuid,
        ctx: &WorkspaceContext<'_>,
        access: &AccessContext,
    ) -> Result<AssetView, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The organization row first, before the asset row below: an organization delete
        // takes it before cascading to the asset, so this order cannot deadlock with it.
        lock_organization_shared(&mut tx, caller.org_id).await?;

        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Update)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        if !self
            .check_asset_on(&mut tx, caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !self
            .check_asset_on(&mut tx, caller, asset_id, "editor")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        let current_version: Option<Uuid> = sqlx::query_scalar(
            "SELECT current_file_version_id FROM workspace_assets \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
        if row.trashed_at.is_some() {
            return Err(WorkspaceError::AssetTrashed);
        }
        if row.kind != AssetKind::File || current_version != Some(expected_version_id) {
            return Err(WorkspaceError::Conflict(STALE_VERSION));
        }
        let storage = lock_org_storage(&mut tx, caller.org_id).await?;
        let consumed = take_reservation(&mut tx, caller.org_id, thumbnail_blob_id).await?;
        let ready = lock_ready_blob(&mut tx, caller.org_id, thumbnail_blob_id)
            .await
            .map_err(from_blob_error)?;
        let previous: Option<Uuid> = sqlx::query_scalar(
            "SELECT thumbnail_blob_id FROM workspace_file_versions \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(expected_version_id)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
        // The thumbnail that is already set is already counted.
        if consumed.is_none() && previous != Some(thumbnail_blob_id) {
            self.require_room(&mut tx, caller.org_id, &storage, ready.size_bytes)
                .await?;
        }
        let previous_size = match previous {
            Some(previous_id) => {
                sqlx::query_scalar("SELECT size FROM blobs WHERE org_id = $1 AND id = $2")
                    .bind(caller.org_id)
                    .bind(previous_id)
                    .fetch_optional(&mut *tx)
                    .await?
                    .unwrap_or(0)
            }
            None => 0,
        };

        // Two blobs in one transaction are locked in id order, by their refs rows here. When
        // the new thumbnail is the one already set, neither blob moves: no delta at all.
        let mut deltas: Vec<(Uuid, i64, i32)> = Vec::new();
        if previous != Some(thumbnail_blob_id) {
            deltas.push((thumbnail_blob_id, ready.size_bytes, 1));
            if let Some(previous_id) = previous {
                deltas.push((previous_id, previous_size, -1));
            }
        }
        deltas.sort_by_key(|(blob_id, _, _)| *blob_id);
        for (blob_id, size_bytes, delta) in deltas {
            apply_ref_delta(&mut tx, caller.org_id, blob_id, size_bytes, delta, 0).await?;
        }

        let updated = sqlx::query(
            "UPDATE workspace_file_versions SET thumbnail_blob_id = $4, updated_at = now() \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(expected_version_id)
        .bind(thumbnail_blob_id)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(WorkspaceError::Conflict(STALE_VERSION));
        }

        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let view = load_view_with_access(&mut tx, ctx, access, &row).await?;
        tx.commit().await?;
        Ok(view)
    }

    /// The compensating transaction of a failed thumbnail commit: release the thumbnail's
    /// upload reservation (taking the org row only when one exists) and schedule the blob's
    /// reclaim, in one short committed transaction. An upload in parts that is not ready keeps
    /// its reservation.
    pub async fn compensate_thumbnail(
        &self,
        org_id: Uuid,
        thumbnail_blob_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The caller may name any blob as a thumbnail. Releasing an upload in parts that is not
        // ready would free the space it still needs. It only moves towards ready, and both the
        // release and the reclaim of a ready blob are allowed, so no lock is needed here.
        let running_upload: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM blobs WHERE org_id = $1 AND id = $2 \
             AND upload_kind = 'multipart' AND status <> 'ready')",
        )
        .bind(org_id)
        .bind(thumbnail_blob_id)
        .fetch_one(&mut *tx)
        .await?;
        if running_upload {
            return Ok(());
        }
        self.hooks
            .reservation_releaser()
            .release_pinned(&mut tx, org_id, &[thumbnail_blob_id])
            .await?;
        schedule_blob_reclaim(&mut tx, org_id, thumbnail_blob_id).await?;
        tx.commit().await?;
        Ok(())
    }
}
