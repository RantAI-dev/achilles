//! Creating a Space under the org's creation policy.

use std::collections::BTreeSet;

use achilles_auth::OrgRole;
use achilles_perm::PgTupleWriter;
use serde_json::json;
use uuid::Uuid;

use super::{
    CreateSpace, DefaultAccess, Space, SpaceIcon, SpaceMemberRole, SpaceMemberState, SpaceState,
    SpaceVisibility, check_team_names_team_space, derived_access, fetch_space, map_team_fk,
    require_eligible, to_space, valid_description, valid_name,
};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::settings::read_policy;
use crate::tuples::space_tuples;

fn org_admin_role(role: OrgRole) -> bool {
    matches!(role, OrgRole::Owner | OrgRole::Admin)
}

impl WorkspaceService {
    /// Creates a Space the caller may create under the org policy, with its member rows
    /// and permission tuples, in one transaction.
    pub async fn create_space(
        &self,
        caller: &WorkspaceCaller,
        input: CreateSpace,
    ) -> Result<Space, WorkspaceError> {
        caller.require_not_guest()?;
        let name = valid_name(&input.name)?;
        let description = valid_description(input.description.as_deref().unwrap_or(""))?;
        if input.visibility == SpaceVisibility::Team && input.team_id.is_none() {
            return Err(WorkspaceError::field(
                "/teamId",
                "invalid",
                "A team Space needs a team.",
            ));
        }
        check_team_names_team_space(input.visibility, input.team_id)?;
        if !input.member_ids.is_empty() && input.visibility != SpaceVisibility::Private {
            return Err(WorkspaceError::field(
                "/memberIds",
                "invalid",
                "Only a private Space lists members.",
            ));
        }
        let policy = read_policy(&self.pool, caller.org_id).await?;
        if !self.caller_can_create(caller, policy).await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        let mut team_lead = false;
        if input.visibility == SpaceVisibility::Team
            && let Some(team_id) = input.team_id
            && !caller.is_org_admin()
        {
            if !self.check_team(caller, team_id, "lead").await? {
                return Err(WorkspaceError::PermissionDenied);
            }
            team_lead = true;
        }

        // Every named manager and member is looked up once; a person named twice is a
        // manager (managers are read first), and duplicates keep their first row.
        let mut seen: BTreeSet<Uuid> = BTreeSet::new();
        let mut members: Vec<SpaceMemberState> = Vec::new();
        for (index, user_id) in input.manager_ids.iter().enumerate() {
            let membership = require_eligible(
                &self.pool,
                caller.org_id,
                *user_id,
                &format!("/managerIds/{index}"),
                "Manager must be an active or invited non-guest member of this organization.",
            )
            .await?;
            if seen.insert(*user_id) {
                members.push(SpaceMemberState {
                    user_id: *user_id,
                    role: SpaceMemberRole::Manager,
                    org_admin: org_admin_role(membership.role),
                });
            }
        }
        for (index, user_id) in input.member_ids.iter().enumerate() {
            let membership = require_eligible(
                &self.pool,
                caller.org_id,
                *user_id,
                &format!("/memberIds/{index}"),
                "Member must be an active or invited non-guest member of this organization.",
            )
            .await?;
            if seen.insert(*user_id) {
                members.push(SpaceMemberState {
                    user_id: *user_id,
                    role: SpaceMemberRole::Member,
                    org_admin: org_admin_role(membership.role),
                });
            }
        }
        // The creator of a private Space manages it unless already named a manager.
        if input.visibility == SpaceVisibility::Private
            && !members
                .iter()
                .any(|m| m.user_id == caller.user_id && m.role == SpaceMemberRole::Manager)
        {
            members.retain(|m| m.user_id != caller.user_id);
            members.push(SpaceMemberState {
                user_id: caller.user_id,
                role: SpaceMemberRole::Manager,
                org_admin: caller.is_org_admin(),
            });
        }

        let default_access = input.default_access.unwrap_or(match input.visibility {
            SpaceVisibility::Company => DefaultAccess::View,
            _ => DefaultAccess::Edit,
        });
        let icon = input
            .icon
            .unwrap_or_else(|| SpaceIcon::default_for(input.visibility));
        let space_id = Uuid::now_v7();
        let state = SpaceState {
            org_id: caller.org_id,
            space_id,
            visibility: input.visibility,
            default_access,
            team_id: input.team_id,
            members: members.clone(),
        };

        let mut tx = achilles_db::begin_request(&self.pool).await?;
        // Same canonical order as the Space PATCH: a named team is KEY SHAREd before
        // the INSERT's own foreign-key check would take it. A missing team reads
        // nothing here and the INSERT answers exactly as before.
        if let Some(team_id) = input.team_id {
            sqlx::query("SELECT id FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE")
                .bind(caller.org_id)
                .bind(team_id)
                .execute(&mut *tx)
                .await?;
        }
        // A Team Space rejudges standing under that lock, on this transaction: a
        // lead transfer or admin demotion committed while this request waited for
        // the team row is what answers, so an outgoing lead cannot create the
        // Space after losing lead standing. The KEY SHARE above conflicts with
        // the transfer's team row lock, so the two serialize here.
        if input.visibility == SpaceVisibility::Team
            && let Some(team_id) = input.team_id
        {
            let membership =
                achilles_contacts::find_membership(&mut *tx, caller.org_id, caller.user_id).await?;
            let admin_live = membership.as_ref().is_some_and(|found| {
                matches!(found.role, OrgRole::Owner | OrgRole::Admin)
                    && found.status == achilles_contacts::MembershipStatus::Active
            });
            if !admin_live {
                let live = match &membership {
                    Some(found) => WorkspaceCaller {
                        role: found.role,
                        ..caller.clone()
                    },
                    None => caller.clone(),
                };
                if !self.check_team_on(&mut tx, &live, team_id, "lead").await? {
                    return Err(WorkspaceError::PermissionDenied);
                }
                team_lead = true;
            }
        }
        sqlx::query(
            "INSERT INTO workspace_spaces \
             (id, org_id, name, description, visibility, default_access, team_id, \
              is_team_default, icon, created_by) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9)",
        )
        .bind(space_id)
        .bind(caller.org_id)
        .bind(&name)
        .bind(&description)
        .bind(input.visibility.as_str())
        .bind(default_access.as_str())
        .bind(input.team_id)
        .bind(icon.as_str())
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await
        .map_err(map_team_fk)?;
        for member in &members {
            sqlx::query(
                "INSERT INTO workspace_space_members \
                 (id, org_id, space_id, user_id, role, org_admin, added_by) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(space_id)
            .bind(member.user_id)
            .bind(member.role.as_str())
            .bind(member.org_admin)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;
        }
        PgTupleWriter::write(
            &mut tx,
            caller.org()?,
            &caller.audit_context()?,
            &space_tuples(&state),
        )
        .await?;
        caller
            .audit(
                &mut tx,
                "workspace.space_created",
                "space",
                space_id,
                json!({
                    "visibility": input.visibility.as_str(),
                    "teamId": input.team_id,
                }),
            )
            .await?;
        let row = fetch_space(&mut *tx, caller.org_id, space_id, false)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let space = to_space(
            &row,
            derived_access(&state, caller, team_lead, false),
            caller.is_guest(),
        );
        tx.commit().await?;
        Ok(space)
    }
}
