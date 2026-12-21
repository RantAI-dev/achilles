//! Audited recovery of Spaces nobody can reach: legacy team Spaces whose team is gone and
//! private Spaces with no active manager. Only an org owner or admin may list or take over
//! such a Space, and a healthy private Space is never offered for takeover.

use achilles_auth::OrgRole;
use achilles_contacts::Page;
use achilles_perm::{ObjectRef, ObjectType, Relation, Tuple, TupleSubject, Userset};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::{
    Space, SpaceAccess, SpaceAccessRole, SpaceMemberRole, SpaceMemberState, SpaceVisibility,
    apply_space_tuples, fetch_member_states, fetch_space, parse_limit, space_state, to_space,
};
use crate::WorkspaceService;
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, decode_payload, encode_payload};
use crate::tuples::space_tuples;

/// One Space needing recovery, as the API lists it: no file titles, only the count of files.
#[derive(Clone, Debug)]
pub struct SpaceRecoveryCandidate {
    pub id: Uuid,
    pub name: String,
    pub visibility: SpaceVisibility,
    pub legacy_broken: bool,
    pub asset_count: i64,
}

/// One recovery list cursor: the last row's name (`k`) and id.
#[derive(Serialize, Deserialize)]
struct RecoveryCursor {
    v: u32,
    k: String,
    id: Uuid,
}

const NOT_ELIGIBLE: &str = "This Space does not need recovery.";

/// Whether one member row effectively manages a private Space and its person may still act:
/// a manager row, or a member row an org owner or admin holds, not a guest, not deactivated.
async fn member_is_active_manager(
    conn: &mut sqlx::PgConnection,
    org_id: Uuid,
    member: &SpaceMemberState,
) -> Result<bool, WorkspaceError> {
    if member.role != SpaceMemberRole::Manager && !member.org_admin {
        return Ok(false);
    }
    let membership = achilles_contacts::find_membership(&mut *conn, org_id, member.user_id).await?;
    Ok(membership.is_some_and(|found| {
        found.role != OrgRole::Guest
            && found.status != achilles_contacts::MembershipStatus::Deactivated
    }))
}

impl WorkspaceService {
    /// Lists the Spaces in the caller's org that need recovery, by name. Owner or admin
    /// only; a healthy private Space never appears, so its existence stays hidden.
    pub async fn list_space_recovery(
        &self,
        caller: &WorkspaceCaller,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<SpaceRecoveryCandidate>, WorkspaceError> {
        caller.require_org_admin()?;
        let limit = parse_limit(limit)?;
        let after: Option<RecoveryCursor> = match cursor {
            None => None,
            Some(raw) => {
                let page: RecoveryCursor = decode_payload(raw)?;
                if page.v != CURSOR_VERSION {
                    return Err(WorkspaceError::field(
                        "/cursor",
                        "invalid",
                        "Cursor is invalid.",
                    ));
                }
                Some(page)
            }
        };
        let (after_name, after_id) = match &after {
            Some(page) => (Some(page.k.clone()), Some(page.id)),
            None => (None, None),
        };
        let rows: Vec<(Uuid, String, String, Option<Uuid>, i64)> = sqlx::query_as(
            "SELECT s.id, s.name, s.visibility, s.team_id, \
             (SELECT count(*) FROM workspace_assets a \
              WHERE a.org_id = s.org_id AND a.space_id = s.id AND a.trashed_at IS NULL) \
             FROM workspace_spaces s \
             WHERE s.org_id = $1 AND (\
               (s.visibility = 'team' AND s.team_id IS NULL) \
               OR (s.visibility = 'private' AND NOT EXISTS (\
                 SELECT 1 FROM workspace_space_members m \
                 JOIN org_members om ON om.org_id = m.org_id AND om.user_id = m.user_id \
                 JOIN users u ON u.id = m.user_id \
                 WHERE m.org_id = s.org_id AND m.space_id = s.id \
                   AND (m.role = 'manager' OR m.org_admin) \
                   AND om.role <> 'guest' \
                   AND om.deactivated_at IS NULL \
                   AND u.status IN ('active', 'invited')))) \
             AND ($2::text IS NULL OR (s.name, s.id) > ($2::text, $3::uuid)) \
             ORDER BY s.name ASC, s.id ASC LIMIT $4",
        )
        .bind(caller.org_id)
        .bind(after_name)
        .bind(after_id)
        .bind(limit + 1)
        .fetch_all(&self.pool)
        .await?;
        let mut data: Vec<SpaceRecoveryCandidate> = rows
            .into_iter()
            .map(|(id, name, visibility_text, team_id, asset_count)| {
                let visibility =
                    SpaceVisibility::parse(&visibility_text).unwrap_or(SpaceVisibility::Private);
                SpaceRecoveryCandidate {
                    id,
                    name,
                    visibility,
                    legacy_broken: visibility == SpaceVisibility::Team && team_id.is_none(),
                    asset_count,
                }
            })
            .collect();
        let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
        let next_cursor = if data.len() > page_len {
            data.truncate(page_len);
            match data.last() {
                Some(last) => Some(encode_payload(&RecoveryCursor {
                    v: CURSOR_VERSION,
                    k: last.name.clone(),
                    id: last.id,
                })?),
                None => None,
            }
        } else {
            None
        };
        Ok(Page { data, next_cursor })
    }

    /// Takes over one locked Space: the caller becomes a direct manager and a legacy team
    /// Space becomes private, its stale team and org tuples rewritten through the diff.
    /// A Space that already has an active manager (and is not legacy-broken) is a conflict.
    pub async fn recover_space(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
    ) -> Result<Space, WorkspaceError> {
        caller.require_org_admin()?;
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let row = fetch_space(&mut *tx, caller.org_id, space_id, true)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let mut members = fetch_member_states(&mut *tx, caller.org_id, space_id).await?;
        let old_state = space_state(&row, members.clone());
        // Eligibility is judged again on the locked row: a Space repaired or given a
        // manager while this request waited answers with the conflict, never a takeover.
        let legacy_broken = row.visibility == SpaceVisibility::Team && row.team_id.is_none();
        let mut has_active_manager = false;
        for member in &members {
            if member_is_active_manager(&mut tx, caller.org_id, member).await? {
                has_active_manager = true;
                break;
            }
        }
        let eligible =
            legacy_broken || (row.visibility == SpaceVisibility::Private && !has_active_manager);
        if !eligible {
            return Err(WorkspaceError::Conflict(NOT_ELIGIBLE));
        }
        match members.iter_mut().find(|m| m.user_id == caller.user_id) {
            Some(found) => {
                found.role = SpaceMemberRole::Manager;
                found.org_admin = true;
            }
            None => members.push(SpaceMemberState {
                user_id: caller.user_id,
                role: SpaceMemberRole::Manager,
                org_admin: true,
            }),
        }
        let new_state = super::SpaceState {
            org_id: row.org_id,
            space_id: row.id,
            visibility: SpaceVisibility::Private,
            default_access: row.default_access,
            team_id: None,
            members,
        };
        sqlx::query(
            "UPDATE workspace_spaces \
             SET visibility = 'private', team_id = NULL, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(row.org_id)
        .bind(row.id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO workspace_space_members \
             (id, org_id, space_id, user_id, role, org_admin, added_by) \
             VALUES ($1, $2, $3, $4, 'manager', true, $5) \
             ON CONFLICT ON CONSTRAINT uq_workspace_space_members_org_id_space_id_user_id \
             DO UPDATE SET role = 'manager', org_admin = true, updated_at = now()",
        )
        .bind(Uuid::now_v7())
        .bind(row.org_id)
        .bind(row.id)
        .bind(caller.user_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
        // A legacy Space's team tuples name a team its row no longer names, so the
        // state diff cannot see them; read them from the tuple table and delete them
        // beside the diff, or the dead team would still grant through the stale rows.
        let mut old_tuples = space_tuples(&old_state);
        if legacy_broken {
            let stale: Vec<(String, Uuid, Option<String>)> = sqlx::query_as(
                "SELECT relation, subject_id, subject_relation FROM permission_tuples \
                 WHERE org_id = $1 AND object_type = 'space' AND object_id = $2 \
                   AND subject_type = 'team' AND relation IN ('member', 'manager')",
            )
            .bind(row.org_id)
            .bind(row.id)
            .fetch_all(&mut *tx)
            .await?;
            for (relation_name, team_id, subject_relation) in stale {
                if let (Some(space_ref), Some(team_ref), Some(relation), Some(subject)) = (
                    ObjectRef::new(ObjectType::new("space")?, row.id).ok(),
                    ObjectRef::new(ObjectType::new("team")?, team_id).ok(),
                    Relation::new(&relation_name).ok(),
                    subject_relation.and_then(|name| Relation::new(&name).ok()),
                ) {
                    old_tuples.push(Tuple {
                        object: space_ref,
                        relation,
                        subject: TupleSubject::Userset(Userset {
                            object: team_ref,
                            relation: subject,
                        }),
                    });
                }
            }
        }
        let deleted =
            apply_space_tuples(&mut tx, caller, &old_tuples, &space_tuples(&new_state)).await?;
        caller
            .audit(
                &mut tx,
                "workspace.space_recovered",
                "space",
                space_id,
                json!({
                    "fromVisibility": row.visibility.as_str(),
                    "legacyBroken": legacy_broken,
                }),
            )
            .await?;
        let updated = fetch_space(&mut *tx, caller.org_id, space_id, false)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let space = to_space(
            &updated,
            SpaceAccess {
                role: SpaceAccessRole::Manager,
                can_manage: true,
                can_create_assets: true,
            },
            caller.is_guest(),
        );
        tx.commit().await?;
        if deleted {
            self.wake_outbox();
        }
        Ok(space)
    }
}
