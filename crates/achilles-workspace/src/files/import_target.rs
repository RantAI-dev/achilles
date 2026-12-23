//! The workspace side of an import's settlement: whether the person who started it may still add
//! there, and the asset it becomes. Both run on the settlement transaction's connection, long after
//! the request that was allowed, so the membership and the Space are read again.

use achilles_core::asset_kind::AssetKind;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::create::create_asset;
use crate::assets::{AssetRow, NewAsset};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::hooks::AssetCreateSource;
use crate::share_links::gate::lock_caller_membership;

impl WorkspaceService {
    /// Judges the person as they are now, an active member, editor of the Space and no guest
    /// without one, and returns them with their current role. The membership row and then the
    /// Space are locked `FOR SHARE`, so a deactivation or a lower role either committed before
    /// this read or waits until the asset is committed.
    ///
    /// The caller holds the organization and has not locked the storage row or the job yet:
    /// organization, membership, Space, storage, job. Whoever replaces a membership holds that
    /// row and never waits for a Space, the storage row or an import job.
    pub async fn lock_import_target(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        space_id: Option<Uuid>,
    ) -> Result<WorkspaceCaller, WorkspaceError> {
        let role = lock_caller_membership(conn, caller.org_id, caller.user_id).await?;
        let live = WorkspaceCaller {
            role,
            ..caller.clone()
        };
        let Some(space_id) = space_id else {
            live.require_not_guest()?;
            return Ok(live);
        };
        let locked: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM workspace_spaces WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(live.org_id)
        .bind(space_id)
        .fetch_optional(&mut *conn)
        .await?;
        if locked.is_none() || !self.check_space_on(conn, &live, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_space_on(conn, &live, space_id, "editor").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        Ok(live)
    }

    /// The empty asset an import fills, created by the person [`Self::lock_import_target`]
    /// returned, with the owner tuples and the audit row of any new asset.
    pub async fn create_imported_asset(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        kind: AssetKind,
        title: String,
        space_id: Option<Uuid>,
    ) -> Result<AssetRow, WorkspaceError> {
        let context = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        create_asset(
            conn,
            &context,
            NewAsset {
                kind,
                title,
                space_id,
                ai_excluded: false,
                source: AssetCreateSource::New,
            },
        )
        .await
    }
}
