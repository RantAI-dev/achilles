//! Explicit members of a Space: listed, set and removed by role.

use achilles_auth::OrgRole;
use achilles_contacts::Page;
use serde_json::json;
use uuid::Uuid;

use super::{
    SpaceMember, SpaceMemberRole, SpaceMemberState, SpaceVisibility, apply_space_tuples,
    fetch_member_states, fetch_space, parse_limit, require_eligible, space_state,
};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, PageCursor, decode, encode};
use crate::tuples::space_tuples;

const LAST_MANAGER: &str = "Add another manager before you remove the last one.";

fn invalid_cursor() -> WorkspaceError {
    WorkspaceError::field("/cursor", "invalid", "Cursor is invalid.")
}

/// Only a private Space has member rows: the guard `set_space_member` judges
/// before the lock and again on the locked row.
fn check_member_role_fits_visibility(
    role: SpaceMemberRole,
    visibility: SpaceVisibility,
) -> Result<(), WorkspaceError> {
    if role == SpaceMemberRole::Member && visibility != SpaceVisibility::Private {
        return Err(WorkspaceError::field(
            "/role",
            "invalid",
            "Only a private Space has member rows.",
        ));
    }
    Ok(())
}

fn manager_count(members: &[SpaceMemberState]) -> usize {
    members
        .iter()
        .filter(|m| m.role == SpaceMemberRole::Manager)
        .count()
}

impl WorkspaceService {
    /// Lists a Space's explicit members (managers first, then display name), paged by the
    /// `{"v":1,"k":["manager"|"member","<displayName>"],"id":"<userId>"}` cursor.
    pub async fn list_space_members(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<SpaceMember>, WorkspaceError> {
        if !self.check_space(caller, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let limit = parse_limit(limit)?;
        let after: Option<PageCursor<Vec<String>>> = match cursor {
            None => None,
            Some(raw) => Some(decode(raw)?),
        };
        let (after_rank, after_name, after_id) = match &after {
            Some(page) => {
                let (rank, name) = match page.k.as_slice() {
                    [role, name] if role == "manager" => (0_i32, name),
                    [role, name] if role == "member" => (1_i32, name),
                    _ => return Err(invalid_cursor()),
                };
                (Some(rank), Some(name.clone()), Some(page.id))
            }
            None => (None, None, None),
        };
        let rows: Vec<(Uuid, String, String)> = sqlx::query_as(
            "SELECT m.user_id, u.display_name, m.role \
             FROM workspace_space_members m \
             JOIN users u ON u.id = m.user_id \
             WHERE m.org_id = $1 AND m.space_id = $2 \
               AND ($3::int IS NULL OR (CASE WHEN m.role = 'manager' THEN 0 ELSE 1 END, \
                     u.display_name, m.user_id) > ($3::int, $4::text, $5::uuid)) \
             ORDER BY CASE WHEN m.role = 'manager' THEN 0 ELSE 1 END ASC, \
                      u.display_name ASC, m.user_id ASC \
             LIMIT $6",
        )
        .bind(caller.org_id)
        .bind(space_id)
        .bind(after_rank)
        .bind(after_name)
        .bind(after_id)
        .bind(limit + 1)
        .fetch_all(&self.pool)
        .await?;
        let mut data: Vec<SpaceMember> = rows
            .into_iter()
            .map(|(user_id, display_name, role)| SpaceMember {
                user_id,
                display_name,
                role: SpaceMemberRole::parse(&role).unwrap_or(SpaceMemberRole::Member),
            })
            .collect();
        let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
        let next_cursor = if data.len() > page_len {
            data.truncate(page_len);
            let last = data.last().ok_or_else(invalid_cursor)?;
            Some(encode(&PageCursor {
                v: CURSOR_VERSION,
                k: vec![last.role.as_str().to_owned(), last.display_name.clone()],
                id: last.user_id,
            })?)
        } else {
            None
        };
        Ok(Page { data, next_cursor })
    }

    /// Sets one member's role on a Space the caller manages, rewriting tuples through
    /// the diff.
    pub async fn set_space_member(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        role: SpaceMemberRole,
    ) -> Result<SpaceMember, WorkspaceError> {
        if !self.check_space(caller, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_space(caller, space_id, "manager").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        let existing = fetch_space(&self.pool, caller.org_id, space_id, false)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        check_member_role_fits_visibility(role, existing.visibility)?;
        let membership = require_eligible(
            &self.pool,
            caller.org_id,
            user_id,
            "/userId",
            "Member must be an active or invited non-guest member of this organization.",
        )
        .await?;
        let org_admin = matches!(membership.role, OrgRole::Owner | OrgRole::Admin);

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = fetch_space(&mut *tx, caller.org_id, space_id, true)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // Re-judged under the Space lock on this transaction, as in `update_space`:
        // a manager removal committed before the lock was granted refuses here.
        if !self
            .check_space_on(&mut tx, caller, space_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        if !self
            .check_space_on(&mut tx, caller, space_id, "manager")
            .await?
        {
            return Err(WorkspaceError::PermissionDenied);
        }
        // The visibility guard above read the unlocked row: a visibility change
        // committed before this lock was granted answers here, on the locked row.
        check_member_role_fits_visibility(role, row.visibility)?;
        let mut members = fetch_member_states(&mut *tx, caller.org_id, space_id).await?;
        let old_state = space_state(&row, members.clone());
        if row.visibility == SpaceVisibility::Private
            && role == SpaceMemberRole::Member
            && members
                .iter()
                .any(|m| m.user_id == user_id && m.role == SpaceMemberRole::Manager)
            && manager_count(&members) == 1
        {
            return Err(WorkspaceError::Conflict(LAST_MANAGER));
        }
        sqlx::query(
            "INSERT INTO workspace_space_members \
             (id, org_id, space_id, user_id, role, org_admin, added_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) \
             ON CONFLICT ON CONSTRAINT uq_workspace_space_members_org_id_space_id_user_id \
             DO UPDATE SET role = EXCLUDED.role, org_admin = EXCLUDED.org_admin, \
                 updated_at = now()",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(space_id)
        .bind(user_id)
        .bind(role.as_str())
        .bind(org_admin)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
        match members.iter_mut().find(|m| m.user_id == user_id) {
            Some(state) => {
                state.role = role;
                state.org_admin = org_admin;
            }
            None => members.push(SpaceMemberState {
                user_id,
                role,
                org_admin,
            }),
        }
        let new_state = space_state(&row, members);
        let deleted = apply_space_tuples(
            &mut tx,
            caller,
            &space_tuples(&old_state),
            &space_tuples(&new_state),
        )
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.space_member_set",
                "space",
                space_id,
                json!({ "userId": user_id.to_string(), "role": role.as_str() }),
            )
            .await?;
        let display_name: String =
            sqlx::query_scalar("SELECT display_name FROM users WHERE id = $1")
                .bind(user_id)
                .fetch_one(&mut *tx)
                .await?;
        let member = SpaceMember {
            user_id,
            display_name,
            role,
        };
        tx.commit().await?;
        if deleted {
            self.wake_outbox();
        }
        Ok(member)
    }

    /// Removes one explicit member: by a manager, or by the member themself.
    pub async fn remove_space_member(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        if caller.user_id != user_id && !self.check_space(caller, space_id, "manager").await? {
            if self.check_space(caller, space_id, "viewer").await? {
                return Err(WorkspaceError::PermissionDenied);
            }
            return Err(WorkspaceError::NotFound);
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = fetch_space(&mut *tx, caller.org_id, space_id, true)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // Removing another member still needs the manager role under the Space
        // lock, judged on this transaction exactly as the pre-lock check judged
        // it: a removal committed before the lock was granted refuses here.
        // Removing oneself needs no manager role, before or after the lock.
        if caller.user_id != user_id
            && !self
                .check_space_on(&mut tx, caller, space_id, "manager")
                .await?
        {
            if self
                .check_space_on(&mut tx, caller, space_id, "viewer")
                .await?
            {
                return Err(WorkspaceError::PermissionDenied);
            }
            return Err(WorkspaceError::NotFound);
        }
        let members = fetch_member_states(&mut *tx, caller.org_id, space_id).await?;
        let old_state = space_state(&row, members.clone());
        let target = members
            .iter()
            .find(|m| m.user_id == user_id)
            .ok_or(WorkspaceError::NotFound)?;
        if row.visibility == SpaceVisibility::Private
            && target.role == SpaceMemberRole::Manager
            && manager_count(&members) == 1
        {
            return Err(WorkspaceError::Conflict(LAST_MANAGER));
        }
        sqlx::query(
            "DELETE FROM workspace_space_members \
             WHERE org_id = $1 AND space_id = $2 AND user_id = $3",
        )
        .bind(caller.org_id)
        .bind(space_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        let remaining: Vec<SpaceMemberState> = members
            .into_iter()
            .filter(|m| m.user_id != user_id)
            .collect();
        let new_state = space_state(&row, remaining);
        let deleted = apply_space_tuples(
            &mut tx,
            caller,
            &space_tuples(&old_state),
            &space_tuples(&new_state),
        )
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.space_member_removed",
                "space",
                space_id,
                json!({ "userId": user_id.to_string() }),
            )
            .await?;
        tx.commit().await?;
        if deleted {
            self.wake_outbox();
        }
        Ok(())
    }
}
