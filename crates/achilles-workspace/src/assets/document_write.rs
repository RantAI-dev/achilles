//! Locked document write gate and batch role check for document comments and mentions.
//! Takes locks in canonical order (organization, asset, access inputs) before judging
//! view access, membership standing, Trash state and required role.

use std::collections::HashSet;

use achilles_core::asset_kind::AssetKind;
use achilles_perm::{ObjectType, OrgId, Relation, Subject, SubjectType};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::grants::AssetRole;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Locked document write context returned by [`WorkspaceService::lock_document_write`].
#[derive(Clone, Debug)]
pub struct DocumentWriteAccess {
    /// The caller refreshed with the org role locked in `org_members`.
    pub caller: WorkspaceCaller,
    /// The locked `workspace_assets` row (`AssetKind::Doc`, not trashed).
    pub asset: AssetRow,
    /// The caller's highest role on the document under the locked access inputs.
    pub role: AssetRole,
}

impl WorkspaceService {
    /// Locks the organization (`FOR KEY SHARE`), the document asset (`FOR SHARE`), and the
    /// caller's access inputs on `conn`, then judges the caller in the order of answers:
    /// missing, unviewable, or non-doc asset (`NotFound`); inactive membership
    /// (`PermissionDenied`); trashed asset (`AssetTrashed`, for a viewer too); insufficient
    /// `required_role` (`PermissionDenied`).
    pub async fn lock_document_write(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        required_role: AssetRole,
    ) -> Result<DocumentWriteAccess, WorkspaceError> {
        lock_organization_shared(conn, caller.org_id).await?;
        let row = fetch_asset_row(&mut *conn, caller.org_id, asset_id, AssetRowLock::Share)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        if row.kind != AssetKind::Doc {
            return Err(WorkspaceError::NotFound);
        }
        let fresh_role = match crate::share_links::gate::lock_access_inputs(
            conn,
            caller.org_id,
            caller.user_id,
            &row,
        )
        .await
        {
            Ok(role) => role,
            Err(WorkspaceError::PermissionDenied) => {
                // No view access outranks inactive membership, so a deactivated outsider
                // receives NotFound rather than PermissionDenied.
                if !self
                    .check_asset_on(conn, caller, asset_id, "viewer")
                    .await?
                {
                    return Err(WorkspaceError::NotFound);
                }
                return Err(WorkspaceError::PermissionDenied);
            }
            Err(err) => return Err(err),
        };
        let fresh_caller = WorkspaceCaller {
            role: fresh_role,
            ..caller.clone()
        };
        if !self
            .check_asset_on(conn, &fresh_caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if row.trashed_at.is_some() {
            return Err(WorkspaceError::AssetTrashed);
        }
        let role = if self
            .check_asset_on(conn, &fresh_caller, asset_id, "editor")
            .await?
        {
            AssetRole::Editor
        } else if self
            .check_asset_on(conn, &fresh_caller, asset_id, "commenter")
            .await?
        {
            AssetRole::Commenter
        } else {
            AssetRole::Viewer
        };
        if role < required_role {
            return Err(WorkspaceError::PermissionDenied);
        }
        Ok(DocumentWriteAccess {
            caller: fresh_caller,
            asset: row,
            role,
        })
    }

    /// Returns the subset of `user_ids` who hold an active membership in `org_id` and at least
    /// `required_role` on `asset_id`, checked on `conn`.
    pub async fn document_role_holders(
        &self,
        conn: &mut PgConnection,
        org_id: Uuid,
        asset_id: Uuid,
        required_role: AssetRole,
        user_ids: &[Uuid],
    ) -> Result<HashSet<Uuid>, WorkspaceError> {
        if user_ids.is_empty() {
            return Ok(HashSet::new());
        }
        let rows: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT om.user_id, om.role \
             FROM org_members om \
             JOIN users u ON u.id = om.user_id \
             WHERE om.org_id = $1 \
               AND om.user_id = ANY($2) \
               AND om.deactivated_at IS NULL \
               AND u.status = 'active'",
        )
        .bind(org_id)
        .bind(user_ids)
        .fetch_all(&mut *conn)
        .await?;

        let org = OrgId::new(org_id)?;
        let object = self.asset_object(asset_id)?;
        let relation = Relation::new(required_role.as_str())?;
        let _ = ObjectType::new("asset")?;
        let mut holders = HashSet::with_capacity(rows.len());
        for (user_id, role_str) in rows {
            let kind = if role_str == "guest" {
                SubjectType::Guest
            } else {
                SubjectType::User
            };
            let subject = Subject::new(kind, user_id)?;
            if self
                .perm
                .check_on(&mut *conn, org, &subject, &relation, &object)
                .await?
            {
                holders.insert(user_id);
            }
        }
        Ok(holders)
    }
}
