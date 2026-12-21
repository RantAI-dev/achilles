//! Audited recovery of Spaces nobody can reach: legacy team Spaces whose team is gone and
//! private Spaces with no active manager. Only an org owner or admin may list or take over
//! such a Space, and a healthy private Space is never offered for takeover.

use achilles_auth::OrgRole;
use achilles_contacts::{MembershipStatus, Page};
use achilles_perm::{
    ObjectRef, ObjectType, Relation, Subject, SubjectType, Tuple, TupleSubject, Userset,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use super::{
    Space, SpaceAccess, SpaceAccessRole, SpaceMemberRole, SpaceMemberState, SpaceVisibility,
    apply_space_tuples, fetch_member_states, fetch_space, fetch_space_for_update, parse_limit,
    to_space,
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

/// The only cursor scope this list mints or accepts, so a cursor from another list
/// (the Spaces list, say) is refused instead of paging recovery by a foreign key.
const RECOVERY_CURSOR_SCOPE: &str = "space_recovery";

/// One recovery list cursor: its scope, the last row's name (`k`) and id.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RecoveryCursor {
    v: u32,
    scope: String,
    k: String,
    id: Uuid,
}

const NOT_ELIGIBLE: &str = "This Space does not need recovery.";

/// Whether an active non-guest person holds a direct manager tuple on this Space. Judged
/// from `permission_tuples` — the authority every Workspace check reads — not from member
/// rows, which can diverge from the tuples in either direction. Invited and deactivated
/// people hold no usable standing, so only a strictly active person counts.
const ACTIVE_MANAGER_TUPLE_SQL: &str = "\
    SELECT EXISTS( \
      SELECT 1 FROM permission_tuples pt \
      JOIN org_members om ON om.org_id = pt.org_id AND om.user_id = pt.subject_id \
      JOIN users u ON u.id = pt.subject_id \
      WHERE pt.org_id = $1 AND pt.object_type = 'space' AND pt.object_id = $2 \
        AND pt.relation = 'manager' AND pt.subject_type = 'user' \
        AND pt.subject_relation IS NULL \
        AND om.role <> 'guest' AND om.deactivated_at IS NULL AND u.status = 'active')";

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
                if page.v != CURSOR_VERSION
                    || page.scope != RECOVERY_CURSOR_SCOPE
                    || page.k.is_empty()
                {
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
                 SELECT 1 FROM permission_tuples pt \
                 JOIN org_members om ON om.org_id = pt.org_id AND om.user_id = pt.subject_id \
                 JOIN users u ON u.id = pt.subject_id \
                 WHERE pt.org_id = s.org_id AND pt.object_type = 'space' AND pt.object_id = s.id \
                   AND pt.relation = 'manager' AND pt.subject_type = 'user' \
                   AND pt.subject_relation IS NULL \
                   AND om.role <> 'guest' AND om.deactivated_at IS NULL \
                   AND u.status = 'active'))) \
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
                    scope: RECOVERY_CURSOR_SCOPE.to_owned(),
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
        let row = fetch_space_for_update(&mut *tx, caller.org_id, space_id)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        // The caller's standing is judged again under the lock, on this transaction:
        // a demotion or deactivation committed while this request waited for the row
        // refuses here, where the committed membership is what answers.
        let caller_membership =
            achilles_contacts::find_membership(&mut *tx, caller.org_id, caller.user_id).await?;
        let caller_is_active_admin = caller_membership.is_some_and(|found| {
            matches!(found.role, OrgRole::Owner | OrgRole::Admin)
                && found.status == MembershipStatus::Active
        });
        if !caller_is_active_admin {
            return Err(WorkspaceError::PermissionDenied);
        }
        let mut members = fetch_member_states(&mut *tx, caller.org_id, space_id).await?;
        // Eligibility is judged again on the locked row and its tuples: a Space repaired
        // or given a manager while this request waited answers with the conflict.
        let legacy_broken = row.visibility == SpaceVisibility::Team && row.team_id.is_none();
        let has_active_manager: bool = sqlx::query_scalar(ACTIVE_MANAGER_TUPLE_SQL)
            .bind(caller.org_id)
            .bind(space_id)
            .fetch_one(&mut *tx)
            .await?;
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
             SET visibility = 'private', team_id = NULL, is_team_default = false, \
                 updated_at = now() \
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
        // Diff against the Space's actual permission_tuples rows rather than synthesizing
        // old_tuples from workspace_space_members: that writes any missing manager tuple
        // (even when the recovering admin already held a diverged member row) and removes
        // any stale team/org tuples from a legacy broken Space in one pass.
        let existing_rows: Vec<(String, String, Uuid, Option<String>)> = sqlx::query_as(
            "SELECT relation, subject_type, subject_id, subject_relation \
             FROM permission_tuples \
             WHERE org_id = $1 AND object_type = 'space' AND object_id = $2",
        )
        .bind(row.org_id)
        .bind(row.id)
        .fetch_all(&mut *tx)
        .await?;
        let space_ref = ObjectRef::new(ObjectType::new("space")?, row.id)?;
        let mut old_tuples: Vec<Tuple> = Vec::with_capacity(existing_rows.len());
        for (relation_name, subject_type, subject_id, subject_relation) in existing_rows {
            let Ok(relation) = Relation::new(&relation_name) else {
                continue;
            };
            let subject = match subject_relation {
                Some(rel_name) => {
                    match (ObjectType::new(&subject_type), Relation::new(&rel_name)) {
                        (Ok(obj_type), Ok(sub_rel)) => {
                            ObjectRef::new(obj_type, subject_id).ok().map(|object| {
                                TupleSubject::Userset(Userset {
                                    object,
                                    relation: sub_rel,
                                })
                            })
                        }
                        _ => None,
                    }
                }
                None => match SubjectType::parse(&subject_type) {
                    Some(kind) => Subject::new(kind, subject_id)
                        .ok()
                        .map(TupleSubject::Subject),
                    None => ObjectType::new(&subject_type)
                        .ok()
                        .and_then(|obj_type| ObjectRef::new(obj_type, subject_id).ok())
                        .map(TupleSubject::Object),
                },
            };
            if let Some(subject) = subject {
                old_tuples.push(Tuple {
                    object: space_ref.clone(),
                    relation,
                    subject,
                });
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
