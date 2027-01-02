//! Moving an asset to Trash and restoring it, with the storage ledger's live-wins partition
//! moved in the same transaction. Lock order: the organization row `FOR KEY SHARE`, the asset
//! row, on restore the Space row `FOR SHARE`, the org storage row, then the per-blob refs rows in
//! blob id order (the canonical order in `achilles_core::workspace_hooks`).

use std::collections::HashMap;

use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::moving::set_location;
use crate::assets::row::{
    AssetRowLock, fetch_asset_row, lock_live_asset, lock_organization_shared,
};
use crate::assets::view::{AssetView, load_view};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::storage::{RefDelta, apply_ref_deltas, lock_org_storage};

/// Every blob the asset's versions reference, as `(blob_id, size_bytes, count)` in blob id
/// order: `blob_id` of every version plus each non-null `thumbnail_blob_id`, counted when a
/// version shares a blob with another. Sizes come from `blobs`, the ledger's insert fallback.
pub(crate) async fn asset_blob_refs(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
) -> Result<Vec<(Uuid, i64, i32)>, WorkspaceError> {
    let mut by_blob: HashMap<Uuid, (i64, i32)> = HashMap::new();
    let contents: Vec<(Uuid, i64, i64)> = sqlx::query_as(
        "SELECT v.blob_id, b.size, count(*) \
         FROM workspace_file_versions v \
         JOIN blobs b ON b.org_id = v.org_id AND b.id = v.blob_id \
         WHERE v.org_id = $1 AND v.asset_id = $2 \
         GROUP BY v.blob_id, b.size",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_all(&mut *conn)
    .await?;
    for (blob_id, size, count) in contents {
        add_ref(&mut by_blob, blob_id, size, count);
    }
    let thumbnails: Vec<(Uuid, i64, i64)> = sqlx::query_as(
        "SELECT v.thumbnail_blob_id, b.size, count(*) \
         FROM workspace_file_versions v \
         JOIN blobs b ON b.org_id = v.org_id AND b.id = v.thumbnail_blob_id \
         WHERE v.org_id = $1 AND v.asset_id = $2 AND v.thumbnail_blob_id IS NOT NULL \
         GROUP BY v.thumbnail_blob_id, b.size",
    )
    .bind(org_id)
    .bind(asset_id)
    .fetch_all(&mut *conn)
    .await?;
    for (blob_id, size, count) in thumbnails {
        add_ref(&mut by_blob, blob_id, size, count);
    }
    let mut refs: Vec<(Uuid, i64, i32)> = by_blob
        .into_iter()
        .map(|(blob_id, (size, count))| (blob_id, size, count))
        .collect();
    refs.sort_by_key(|(blob_id, _, _)| *blob_id);
    Ok(refs)
}

fn add_ref(by_blob: &mut HashMap<Uuid, (i64, i32)>, blob_id: Uuid, size: i64, count: i64) {
    let entry = by_blob.entry(blob_id).or_insert((size, 0));
    entry.1 = entry
        .1
        .saturating_add(i32::try_from(count).unwrap_or(i32::MAX));
}

impl WorkspaceService {
    /// Whether `caller` may trash or restore `row`: its owner, or a manager of its Space.
    /// In My Drive only the owner ever qualifies; a direct editor grant does not. A guest
    /// owner qualifies only with viewer standing on the asset (through the Space or a
    /// direct grant in a Space, a direct viewer tuple in My Drive): a revoked guest copy
    /// stays in the Space's Trash for its managers, and a member turned guest holds no
    /// guest viewer tuple on a pre-demotion My Drive asset, so Empty Trash and purge
    /// judge the same standing here.
    pub(crate) async fn may_trash_on(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        row: &AssetRow,
    ) -> Result<bool, WorkspaceError> {
        if row.owner_id == caller.user_id {
            if caller.is_guest() {
                return self.check_asset_on(conn, caller, row.id, "viewer").await;
            }
            return Ok(true);
        }
        match row.space_id {
            Some(space_id) => self.check_space_on(conn, caller, space_id, "manager").await,
            None => Ok(false),
        }
    }

    /// Moves one live asset to Trash, auditing `asset_trashed`. `trashed_at` and a `purge_at`
    /// thirty days out are set and every version blob's references shift from live to trashed
    /// in the same transaction; a blob a live duplicate still references keeps its bytes in
    /// `active_blob_bytes`. Already trashed is `409 asset_trashed`, judged by the live lock.
    #[tracing::instrument(
        name = "workspace.asset_trash",
        skip(self, caller),
        fields(asset_id = %asset_id)
    )]
    pub async fn trash_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<AssetView, WorkspaceError> {
        // Viewer before the lock: an asset the caller cannot view is 404, never 409.
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        lock_organization_shared(&mut tx, caller.org_id).await?;
        let row = lock_live_asset(&mut tx, caller.org_id, asset_id).await?;
        // Judged again under the row lock, as the live caller, for the same
        // reason as in purge: a demotion or deactivation committed while this
        // request waited for the row is what answers.
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        if !active {
            return Err(WorkspaceError::PermissionDenied);
        }
        if !self.may_trash_on(&mut tx, &live, &row).await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        lock_org_storage(&mut tx, caller.org_id).await?;
        let refs = asset_blob_refs(&mut tx, caller.org_id, asset_id).await?;
        let deltas: Vec<RefDelta> = refs
            .into_iter()
            .map(|(blob_id, size_bytes, count)| RefDelta {
                blob_id,
                size_bytes,
                live: -count,
                trashed: count,
            })
            .collect();
        apply_ref_deltas(&mut tx, caller.org_id, &deltas).await?;
        sqlx::query(
            "UPDATE workspace_assets \
             SET trashed_at = now(), purge_at = now() + interval '30 days', updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .execute(&mut *tx)
        .await?;
        // Trashing deletes no tuple, so no `permission.revoked` row covers it: this row frames
        // everyone with access so an open preview closes at once. The dispatcher claims it only
        // after this transaction commits.
        achilles_db::outbox::insert_outbox_event(
            &mut tx,
            &achilles_db::outbox::NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: Some(caller.org_id),
                event_type: "asset.trashed".to_owned(),
                aggregate_type: "asset_access".to_owned(),
                aggregate_id: asset_id,
                delivery_mode: achilles_db::outbox::DeliveryMode::Aggregate,
                target: None,
                payload: json!({
                    "assetId": asset_id.to_string(),
                    "orgId": caller.org_id.to_string(),
                    "spaceId": row.space_id,
                }),
            },
        )
        .await
        .map_err(|err| match err {
            achilles_db::outbox::OutboxError::Db(db) => WorkspaceError::Database(db),
            other => WorkspaceError::Database(sqlx::Error::Protocol(other.to_string())),
        })?;
        // A link-only viewer keeps the link's view past a trash unless a
        // `share_link.revoked` row ends it in this same transaction; the link itself stays
        // live, so a restore reopens it. The dispatcher claims both after the commit.
        crate::share_links::write_revoked_for_trash(&mut tx, caller.org_id, asset_id).await?;
        caller
            .audit(
                &mut tx,
                "workspace.asset_trashed",
                "asset",
                asset_id,
                json!({ "assetId": asset_id, "spaceId": row.space_id }),
            )
            .await?;
        let updated = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let view = load_view(&mut tx, &ctx, &updated).await?;
        tx.commit().await?;
        // The `asset.trashed` row above landed with the commit: wake the dispatcher so the
        // frames go out now instead of at its next poll.
        self.wake_outbox();
        Ok(view)
    }

    /// Restores one trashed asset, auditing `asset_restored`. Clears `trashed_at` and
    /// `purge_at` and shifts every version blob's references back to live; quota never blocks
    /// a restore. When the asset's Space no longer exists the asset falls back to the owner's
    /// My Drive through the same `set_location` a move uses. Not trashed is `409 conflict`.
    /// A kind the hooks close refuses after the trash permission, before the storage lock.
    #[tracing::instrument(
        name = "workspace.asset_restore",
        skip(self, caller),
        fields(asset_id = %asset_id)
    )]
    pub async fn restore_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<AssetView, WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        lock_organization_shared(&mut tx, caller.org_id).await?;
        let row = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Update)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        if row.trashed_at.is_none() {
            return Err(WorkspaceError::Conflict("This asset is not in Trash."));
        }
        // The Space row is shared-locked before the manager judgment: FOR SHARE
        // conflicts with a membership removal's FOR NO KEY UPDATE on the same
        // row, so a removal committed while this request waited for the lock is
        // already in place when may_trash_on judges the caller below.
        // A Space deleted while the asset sat in Trash (the delete lands in a later slice)
        // leaves `space_id` pointing at nothing; the asset returns to the owner's My Drive,
        // so only the non-guest owner may restore it even if stale Space tuples remain.
        let fell_back = match row.space_id {
            Some(space_id) => {
                let locked: Option<Uuid> = sqlx::query_scalar(
                    "SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR SHARE",
                )
                .bind(caller.org_id)
                .bind(space_id)
                .fetch_optional(&mut *tx)
                .await?;
                locked.is_none()
            }
            None => false,
        };
        // The live caller answers here too: a demotion or deactivation committed
        // while this request waited for the asset or Space lock is what answers,
        // so fell_back and may_trash_on judge the current role, not the stale one.
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        if !active {
            return Err(WorkspaceError::PermissionDenied);
        }
        if (fell_back && (row.owner_id != caller.user_id || live.is_guest()))
            || !self.may_trash_on(&mut tx, &live, &row).await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        if self.hooks.is_closed(row.kind) {
            return Err(WorkspaceError::KindClosed);
        }
        lock_org_storage(&mut tx, caller.org_id).await?;
        let refs = asset_blob_refs(&mut tx, caller.org_id, asset_id).await?;
        let deltas: Vec<RefDelta> = refs
            .into_iter()
            .map(|(blob_id, size_bytes, count)| RefDelta {
                blob_id,
                size_bytes,
                live: count,
                trashed: -count,
            })
            .collect();
        apply_ref_deltas(&mut tx, caller.org_id, &deltas).await?;
        sqlx::query(
            "UPDATE workspace_assets \
             SET trashed_at = NULL, purge_at = NULL, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .execute(&mut *tx)
        .await?;
        let current = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::None)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let updated = if fell_back {
            set_location(&mut tx, &ctx, &current, None).await?
        } else {
            current
        };
        caller
            .audit(
                &mut tx,
                "workspace.asset_restored",
                "asset",
                asset_id,
                json!({
                    "assetId": asset_id,
                    "spaceId": row.space_id,
                    "fellBackToMyDrive": fell_back,
                }),
            )
            .await?;
        let view = load_view(&mut tx, &ctx, &updated).await?;
        tx.commit().await?;
        if fell_back {
            // The fallback deleted the old parent tuple, which emitted `permission.revoked`.
            self.wake_outbox();
        }
        Ok(view)
    }
}
