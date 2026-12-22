//! Duplicating an asset through the one registered duplicate hook for its kind.

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::AssetDuplicate;
use serde_json::json;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::create::create_asset;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::assets::view::{AccessContext, guest_copy_refused, load_view_with_access};
use crate::assets::{AssetView, NewAsset, valid_title};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::files::images::copy_registrations;
use crate::hooks::AssetCreateSource;

impl WorkspaceService {
    /// Duplicates one live asset the caller can view: a new row owned by the caller in
    /// the source Space (when they can edit there) or their My Drive, content copied by
    /// the registered hook, and the images of a Doc or Slide registered on the copy. No hook
    /// for the kind is `409 conflict`. A guest never copies
    /// into My Drive (`guest_copy_refused`, before the title check, the quota and the
    /// hook lookup): a Space source needs Space viewer and editor so the copy stays in
    /// the Space, a My Drive source needs ownership — the copy would otherwise stay in
    /// the organization after the guest's access ends.
    pub async fn duplicate_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        title: Option<String>,
    ) -> Result<AssetView, WorkspaceError> {
        // Viewer before the live lock: a trashed asset the caller cannot view is 404, not 409.
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // The organization is locked before the source row, the order every duplicate hook assumes.
        lock_organization_shared(&mut tx, caller.org_id).await?;
        // The row is locked without the live check, so the fresh judgments below
        // answer in precedence order: unseen after a revoke while waiting is 404,
        // never 409 for a trashed asset the caller can no longer view.
        let source = fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Share)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // Judged again under the source lock, on this transaction: the caller's live
        // membership and role, then viewer and active standing, before Trash. A
        // revocation, demotion or deactivation committed while this request waited
        // for the lock is what answers, and every check below runs as the live
        // caller; a deactivated caller who keeps a viewer grant is refused here,
        // never answered 409 for the trashed row.
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        let ctx = WorkspaceContext::new(&live, self.perm.as_ref(), &self.hooks);
        if !self
            .check_asset_on(&mut tx, &live, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !active {
            return Err(WorkspaceError::PermissionDenied);
        }
        if source.trashed_at.is_some() {
            return Err(WorkspaceError::AssetTrashed);
        }
        let dest_space = match source.space_id {
            Some(space_id)
                if self
                    .check_space_on(&mut tx, &live, space_id, "editor")
                    .await? =>
            {
                Some(space_id)
            }
            _ => None,
        };
        // A guest duplicating a Space asset also needs viewer on that Space, so an
        // editor-only guest never falls back to a My Drive copy (`guest_copy_refused`).
        let space_viewer = match (live.is_guest(), source.space_id) {
            (true, Some(space_id)) => {
                self.check_space_on(&mut tx, &live, space_id, "viewer")
                    .await?
            }
            _ => false,
        };
        // Before the title check and create_asset, so the refusal wins over 400 /title,
        // the quota guard and the missing-hook conflict.
        if guest_copy_refused(
            live.is_guest(),
            source.owner_id == live.user_id,
            source.space_id.is_some(),
            space_viewer,
            dest_space.is_some(),
        ) {
            return Err(WorkspaceError::PermissionDenied);
        }
        let title = match &title {
            Some(raw) => valid_title(raw)?,
            None => format!("Copy of {}", source.title)
                .chars()
                .take(255)
                .collect::<String>(),
        };
        let copy = create_asset(
            &mut tx,
            &ctx,
            NewAsset {
                kind: source.kind,
                title,
                space_id: dest_space,
                // A copy of an AI-excluded file stays excluded: duplicating never bypasses it.
                ai_excluded: source.ai_excluded,
                source: AssetCreateSource::Duplicate {
                    source_asset_id: asset_id,
                },
            },
        )
        .await?;
        // The hook is looked up only after create_asset, so the quota guard inside it refuses a
        // Form or Base duplicate in a full org with workspace_storage_limit_reached even while
        // those kinds have no duplicate hook. A missing hook still answers conflict here, and
        // returning the error rolls the new row, its tuples and its audit back.
        let Some(hook) = self.hooks.duplicate_hook_for(source.kind) else {
            return Err(WorkspaceError::Conflict(
                "This type of file cannot be copied yet.",
            ));
        };
        hook.duplicate(
            &mut tx,
            &AssetDuplicate {
                org_id: caller.org_id,
                source_asset_id: asset_id,
                new_asset_id: copy.id,
                kind: source.kind,
                actor: live.hook_actor(),
            },
        )
        .await?;
        if matches!(source.kind, AssetKind::Doc | AssetKind::Slide) {
            copy_registrations(&mut tx, caller.org_id, asset_id, copy.id, live.user_id).await?;
        }
        live.audit(
            &mut tx,
            "workspace.asset_duplicated",
            "asset",
            copy.id,
            json!({ "sourceAssetId": asset_id }),
        )
        .await?;
        // Loaded fresh on this transaction after the copy, as the live caller: a
        // Space granted while this request waited on the source lock is already
        // visible in the answer, and no second pool connection is needed.
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let view = load_view_with_access(&mut tx, &ctx, &access, &copy).await?;
        tx.commit().await?;
        // The hook may have written an asset.content_updated outbox row.
        self.wake_outbox();
        Ok(view)
    }
}
