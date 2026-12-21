//! Permanently deleting an empty Space: a manager-only delete judged under the Space row
//! lock, with every tuple revoked through the tuple writer before the row goes.

use achilles_auth::OrgRole;
use achilles_contacts::MembershipStatus;
use achilles_perm::PgTupleWriter;
use serde_json::json;
use uuid::Uuid;

use super::{existing_space_tuples, fetch_space_for_update};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

impl WorkspaceService {
    /// Deletes one empty Space the caller manages. A hidden Space answers `404`, a
    /// visible one the caller does not manage `403`, judged again under
    /// `workspace_spaces FOR UPDATE` so a removal committed while this request waited
    /// for the lock refuses here. A team-default, non-empty (Trash included) or
    /// legally held Space answers its own `409`.
    pub async fn delete_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        // Authorize on committed tuples first: unseen is 404, seen-but-unmanaged is 403.
        if !self.check_space(caller, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_space(caller, space_id, "manager").await? {
            return Err(WorkspaceError::PermissionDenied);
        }

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // FOR UPDATE, never FOR NO KEY UPDATE: asset creation takes FOR SHARE on this
        // row, and only the stronger lock serializes a create racing this delete, so
        // an asset can neither appear in a deleted Space nor lose its Space silently.
        let row = fetch_space_for_update(&mut *tx, caller.org_id, space_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // The checks above ran before this lock: standing committed while this request
        // waited is judged here, on this transaction, in the same viewer-404-then-
        // denied-403 precedence as the pre-lock checks.
        if !self
            .check_space_on(&mut tx, caller, space_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        let membership =
            achilles_contacts::find_membership(&mut *tx, caller.org_id, caller.user_id).await?;
        let caller_is_active = membership.is_some_and(|found| {
            found.role != OrgRole::Guest && found.status == MembershipStatus::Active
        });
        if !caller_is_active {
            return Err(WorkspaceError::PermissionDenied);
        }
        if !self
            .check_space_on(&mut tx, caller, space_id, "manager")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }

        // Conflict checks, in the wire's precedence order, after authorization passes.
        // The team link is read without a lock beside the stored flag: either one
        // naming this Space as a default keeps it undeletable.
        let linked_as_default: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM teams \
             WHERE org_id = $1 AND default_space_id = $2)",
        )
        .bind(caller.org_id)
        .bind(space_id)
        .fetch_one(&mut *tx)
        .await?;
        if row.is_team_default || linked_as_default {
            return Err(WorkspaceError::SpaceTeamDefault);
        }
        // Every asset row counts, trashed and held alike: an empty Space means zero
        // rows in `workspace_assets` for this Space.
        let has_assets: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM workspace_assets \
             WHERE org_id = $1 AND space_id = $2)",
        )
        .bind(caller.org_id)
        .bind(space_id)
        .fetch_one(&mut *tx)
        .await?;
        if has_assets {
            return Err(WorkspaceError::SpaceNotEmpty);
        }
        let held = self
            .hooks
            .legal_hold_guard()
            .held(&mut tx, caller.org_id, "space", &[space_id])
            .await?;
        if !held.is_empty() {
            return Err(WorkspaceError::SpaceLegalHold);
        }

        // Revoke against the table's own rows, so every tuple on this Space — member,
        // team, org and guest alike — emits its `permission.revoked` outbox event.
        let existing = existing_space_tuples(&mut *tx, caller.org_id, space_id).await?;
        let revoked = !existing.is_empty();
        if revoked {
            PgTupleWriter::delete(&mut tx, caller.org()?, &caller.audit_context()?, &existing)
                .await?;
        }
        sqlx::query("DELETE FROM workspace_space_members WHERE org_id = $1 AND space_id = $2")
            .bind(caller.org_id)
            .bind(space_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM workspace_spaces WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(space_id)
            .execute(&mut *tx)
            .await?;
        caller
            .audit(
                &mut tx,
                "workspace.space_deleted",
                "space",
                space_id,
                json!({ "visibility": row.visibility.as_str(), "name": row.name }),
            )
            .await?;
        tx.commit().await?;
        if revoked {
            self.wake_outbox();
        }
        Ok(())
    }
}
