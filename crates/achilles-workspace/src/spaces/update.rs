//! Reading and patching Spaces, and listing the Spaces a caller can view.

use achilles_contacts::Page;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::{
    SPACE_LIST_ASC_SQL, SPACE_LIST_DESC_SQL, Space, SpaceAccess, SpaceAccessRole, SpaceMemberRole,
    SpaceMemberState, SpaceRowTuple, SpaceVisibility, UpdateSpace, apply_space_tuples,
    check_team_names_team_space, derived_access, fetch_member_states, fetch_space, map_team_fk,
    parse_limit, space_row_of, space_state, to_space, valid_description, valid_name,
};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, decode_payload, encode_payload};
use crate::settings::read_policy;
use crate::tuples::space_tuples;

/// One Space list cursor: the sort it was minted for (`s`), and the last row's name (`k`) and
/// id. A replay under another sort is a `400` on `/cursor`.
#[derive(Serialize, Deserialize)]
struct SpaceListCursor {
    v: u32,
    s: String,
    k: String,
    id: Uuid,
}

impl WorkspaceService {
    /// Lists the Spaces the caller can view, ordered by name (or reverse name), paged by
    /// the `{"v":1,"s":"name","k":"<name>","id":"<uuid>"}` cursor.
    pub async fn list_spaces(
        &self,
        caller: &WorkspaceCaller,
        limit: Option<&str>,
        cursor: Option<&str>,
        sort: Option<&str>,
    ) -> Result<Page<Space>, WorkspaceError> {
        let limit = parse_limit(limit)?;
        let descending = match sort {
            None | Some("name") => false,
            Some("-name") => true,
            Some(_) => {
                return Err(WorkspaceError::field(
                    "/sort",
                    "invalid",
                    "Sort must be name or -name.",
                ));
            }
        };
        let sort_name = if descending { "-name" } else { "name" };
        let after: Option<SpaceListCursor> = match cursor {
            None => None,
            Some(raw) => {
                let page: SpaceListCursor = decode_payload(raw)?;
                if page.v != CURSOR_VERSION || page.s != sort_name {
                    return Err(WorkspaceError::field(
                        "/cursor",
                        "invalid",
                        "Cursor is invalid.",
                    ));
                }
                Some(page)
            }
        };
        let viewable = self.list_space_ids(caller, "viewer").await?;
        let managers = self.list_space_ids(caller, "manager").await?;
        let editors = self.list_space_ids(caller, "editor").await?;
        let (after_name, after_id) = match &after {
            Some(page) => (Some(page.k.clone()), Some(page.id)),
            None => (None, None),
        };
        let rows: Vec<SpaceRowTuple> = if descending {
            sqlx::query_as::<_, SpaceRowTuple>(SPACE_LIST_DESC_SQL)
                .bind(caller.org_id)
                .bind(&viewable)
                .bind(after_name)
                .bind(after_id)
                .bind(limit + 1)
                .fetch_all(&self.pool)
                .await?
        } else {
            sqlx::query_as::<_, SpaceRowTuple>(SPACE_LIST_ASC_SQL)
                .bind(caller.org_id)
                .bind(&viewable)
                .bind(after_name)
                .bind(after_id)
                .bind(limit + 1)
                .fetch_all(&self.pool)
                .await?
        };
        let mut rows: Vec<super::SpaceRow> = rows.into_iter().map(space_row_of).collect();
        let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
        let next_cursor = if rows.len() > page_len {
            rows.truncate(page_len);
            rows.last().map(|row| {
                encode_payload(&SpaceListCursor {
                    v: CURSOR_VERSION,
                    s: sort_name.to_owned(),
                    k: row.name.clone(),
                    id: row.id,
                })
            })
        } else {
            None
        };
        let guest = caller.is_guest();
        let data: Vec<Space> = rows
            .iter()
            .map(|row| {
                to_space(
                    row,
                    Self::access_from_lists(row.id, &managers, &editors),
                    guest,
                )
            })
            .collect();
        let next_cursor = match next_cursor {
            Some(Ok(encoded)) => Some(encoded),
            Some(Err(err)) => return Err(err),
            None => None,
        };
        Ok(Page { data, next_cursor })
    }

    /// Fetches one Space the caller can view; `NotFound` otherwise.
    pub async fn get_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
    ) -> Result<Space, WorkspaceError> {
        if !self.check_space(caller, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let row = fetch_space(&self.pool, caller.org_id, space_id, false)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let access = self.space_access(caller, space_id).await?;
        Ok(to_space(&row, access, caller.is_guest()))
    }

    /// Patches a Space the caller manages, rewriting its tuples through the diff in the
    /// same transaction.
    pub async fn update_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        input: UpdateSpace,
    ) -> Result<Space, WorkspaceError> {
        // Authorize on committed tuples first: unseen is 404, seen-but-unmanaged is 403.
        if !self.check_space(caller, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_space(caller, space_id, "manager").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        let name = match &input.name {
            Some(raw) => Some(valid_name(raw)?),
            None => None,
        };
        let description = match &input.description {
            Some(raw) => Some(valid_description(raw)?),
            None => None,
        };

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // Canonical order is teams before workspace_spaces: when the input names a
        // team, take KEY SHARE on that team row before the Space lock below, so this
        // PATCH cannot deadlock against a team write holding the team and reaching
        // for the Space. A missing team reads nothing here and the UPDATE's foreign
        // key answers exactly as before.
        if let Some(Some(team_id)) = input.team_id {
            sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE")
                .bind(caller.org_id)
                .bind(team_id)
                .execute(&mut *tx)
                .await?;
        }
        let row = fetch_space(&mut *tx, caller.org_id, space_id, true)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // The checks above ran before this lock: a manager removal committed while
        // this request waited for the row (or before it asked for it) is judged
        // here, on this transaction, so the committed removal is what answers.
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
        let mut members = fetch_member_states(&mut *tx, caller.org_id, space_id).await?;
        let old_state = space_state(&row, members.clone());

        let new_visibility = input.visibility.unwrap_or(row.visibility);
        let new_team_id = match input.team_id {
            Some(team_id) => team_id,
            // Leaving `team` visibility without a teamId clears the team.
            None if row.visibility == SpaceVisibility::Team
                && new_visibility != SpaceVisibility::Team =>
            {
                None
            }
            None => row.team_id,
        };
        let visibility_changed = new_visibility != row.visibility;
        let team_changed = new_team_id != row.team_id;
        if row.is_team_default && (visibility_changed || team_changed) {
            return Err(WorkspaceError::Conflict(
                "This Space belongs to a team. Change it from the team.",
            ));
        }
        if input.visibility.is_some() || input.team_id.is_some() {
            if new_visibility == SpaceVisibility::Team && new_team_id.is_none() {
                return Err(WorkspaceError::field(
                    "/teamId",
                    "invalid",
                    "A team Space needs a team.",
                ));
            }
            check_team_names_team_space(new_visibility, new_team_id)?;
        }
        if visibility_changed || team_changed {
            let policy = read_policy(&mut *tx, caller.org_id).await?;
            if !self.caller_can_create_on(&mut tx, caller, policy).await? {
                return Err(WorkspaceError::PermissionDenied);
            }
            if new_visibility == SpaceVisibility::Team
                && let Some(team_id) = new_team_id
                && !caller.is_org_admin()
                && !self.check_team_on(&mut tx, caller, team_id, "lead").await?
            {
                return Err(WorkspaceError::PermissionDenied);
            }
        }

        let new_name = name.unwrap_or_else(|| row.name.clone());
        let new_description = description.unwrap_or_else(|| row.description.clone());
        let new_icon = input.icon.unwrap_or(row.icon);
        let new_default_access = input.default_access.unwrap_or(row.default_access);
        let mut fields: Vec<&str> = Vec::new();
        if new_name != row.name {
            fields.push("name");
        }
        if new_description != row.description {
            fields.push("description");
        }
        if new_icon != row.icon {
            fields.push("icon");
        }
        if new_default_access != row.default_access {
            fields.push("defaultAccess");
        }
        if visibility_changed {
            fields.push("visibility");
        }
        if team_changed {
            fields.push("teamId");
        }
        if fields.is_empty() {
            // Nothing changed and the caller was verified a manager above.
            let space = to_space(
                &row,
                SpaceAccess {
                    role: SpaceAccessRole::Manager,
                    can_manage: true,
                    can_create_assets: true,
                },
                caller.is_guest(),
            );
            tx.commit().await?;
            return Ok(space);
        }

        let leaving_private = row.visibility == SpaceVisibility::Private
            && new_visibility != SpaceVisibility::Private;
        let entering_private = row.visibility != SpaceVisibility::Private
            && new_visibility == SpaceVisibility::Private;
        let mut caller_added = false;
        if leaving_private {
            members.clear();
        } else if entering_private && !members.iter().any(|m| m.role == SpaceMemberRole::Manager) {
            members.push(SpaceMemberState {
                user_id: caller.user_id,
                role: SpaceMemberRole::Manager,
                org_admin: caller.is_org_admin(),
            });
            caller_added = true;
        }
        let new_state = crate::spaces::SpaceState {
            org_id: row.org_id,
            space_id: row.id,
            visibility: new_visibility,
            default_access: new_default_access,
            team_id: new_team_id,
            members: members.clone(),
        };

        sqlx::query(
            "UPDATE workspace_spaces \
             SET name = $1, description = $2, visibility = $3, default_access = $4, \
                 team_id = $5, icon = $6, updated_at = now() \
             WHERE org_id = $7 AND id = $8",
        )
        .bind(&new_name)
        .bind(&new_description)
        .bind(new_visibility.as_str())
        .bind(new_default_access.as_str())
        .bind(new_team_id)
        .bind(new_icon.as_str())
        .bind(row.org_id)
        .bind(row.id)
        .execute(&mut *tx)
        .await
        .map_err(map_team_fk)?;
        if leaving_private {
            sqlx::query("DELETE FROM workspace_space_members WHERE org_id = $1 AND space_id = $2")
                .bind(row.org_id)
                .bind(row.id)
                .execute(&mut *tx)
                .await?;
        } else if caller_added {
            sqlx::query(
                "INSERT INTO workspace_space_members \
                 (id, org_id, space_id, user_id, role, org_admin, added_by) \
                 VALUES ($1, $2, $3, $4, 'manager', $5, $6)",
            )
            .bind(Uuid::now_v7())
            .bind(row.org_id)
            .bind(row.id)
            .bind(caller.user_id)
            .bind(caller.is_org_admin())
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;
        }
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
                "workspace.space_updated",
                "space",
                space_id,
                json!({ "fields": fields }),
            )
            .await?;
        let updated = fetch_space(&mut *tx, caller.org_id, space_id, false)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let (team_lead, team_member) = match (new_visibility, new_team_id) {
            (SpaceVisibility::Team, Some(team_id)) => (
                self.check_team_on(&mut tx, caller, team_id, "lead").await?,
                self.check_team_on(&mut tx, caller, team_id, "member")
                    .await?,
            ),
            _ => (false, false),
        };
        let space = to_space(
            &updated,
            derived_access(&new_state, caller, team_lead, team_member),
            caller.is_guest(),
        );
        tx.commit().await?;
        if deleted {
            self.wake_outbox();
        }
        Ok(space)
    }
}
