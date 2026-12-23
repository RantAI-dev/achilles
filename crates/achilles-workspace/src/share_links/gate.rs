//! Share locks on the rows whose writers replace the caller's access, taken before that access
//! is read, plus a fresh read of the caller's own membership row under its lock. A link change
//! or create first holds the asset row (and, for a change, the link row), then calls this, then
//! loads access: a removal that started earlier either already committed (the load below sees
//! it) or waits behind these locks until the change commits, because every removal path locks
//! its row first and never locks the asset or the link:
//!
//! - Space member set/remove and Space update (which may also change the Space's team): the
//!   `workspace_spaces` row `FOR NO KEY UPDATE` (`spaces::fetch_space` locked). `FOR SHARE`
//!   conflicts with it. An update never locks the team row — its foreign-key check takes
//!   `KEY SHARE`, which does not conflict with `FOR SHARE` — so it can finish while this gate
//!   waits, changing `team_id`; the re-read below then retries on the new team.
//! - Team member remove: the `teams` row `FOR UPDATE` (`lock_team_lead`).
//! - Group member remove: the `user_groups` row `FOR UPDATE` (`lock_group`), for each group a
//!   grant on this asset names.
//! - Chat leave, removal or dissolve: they delete the `conversation_members` row, so the gate
//!   takes the caller's own row `FOR KEY SHARE` for each chat a grant on this asset names.
//!   Marking read updates no key column and does not wait. Those paths hold the chat counter and
//!   the roster, and never wait on a Workspace row.
//! - Person deactivated or demoted: the caller's `org_members` row `FOR NO KEY UPDATE`
//!   (`find_membership_for_update`). The gate's `FOR SHARE` conflicts with it, and the role and
//!   state read under that lock replace the session's copy: gone or not active is refused, a
//!   changed role is the one the access check uses.
//!
//! Team deletion locks the team row, then its Spaces (`detach_team_space`): `teams` before
//! `workspace_spaces` is the canonical order, so the gate reads the Space's `team_id` without a
//! lock, locks the team `FOR SHARE`, then the Space `FOR SHARE`, and reads `team_id` again
//! under the lock. If it changed (a Space update landed in between), `ROLLBACK TO SAVEPOINT`
//! frees the team and Space locks just taken — the asset and link locks, taken before the
//! savepoint, stay held — and the section retries, at most three attempts, then answers with
//! the retryable database error. Team creation and Space creation only insert their rows (the
//! foreign-key `KEY SHARE` on a team does not conflict with `FOR SHARE`), and no service path
//! deletes a Space row today; a future one must keep `teams` before `workspace_spaces`. An
//! asset move locks the asset row first, then its destination Space `FOR SHARE`, and never the
//! team, so it serializes with the gate on the asset.
//!
//! A deleted direct grant needs no lock here: its writer locks the asset row first
//! (`lock_live_asset`), so it already serializes with the caller holding that lock.
//!
//! Order after the asset (and link): org_members, team, space, groups, chat roster rows by
//! `conversation_id`, the order the deactivation hand-over takes its rosters in. Each removal path holds
//! only its own row before writing tuples, and tuples are never locked by this gate, so a
//! change waiting here never waits on a removal that is itself waiting on the change.

use achilles_auth::OrgRole;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;

/// Attempts at the team-then-Space section before the gate answers with the retryable error.
const MAX_GATE_ATTEMPTS: u32 = 3;

impl WorkspaceService {
    /// Takes the organization lock, the asset row `FOR SHARE` and [`lock_access_inputs`] in the
    /// caller's transaction, then judges the view: unseen is `NotFound`, and after it an
    /// inactive caller is `PermissionDenied`. Returns the caller with the role read under the
    /// lock, and the row, which may be trashed.
    pub(crate) async fn lock_viewed_asset(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(WorkspaceCaller, AssetRow), WorkspaceError> {
        self.lock_viewed_asset_with(conn, caller, asset_id, AssetRowLock::Share)
            .await
    }

    /// [`Self::lock_viewed_asset`] with the asset row lock the caller's write needs.
    pub(crate) async fn lock_viewed_asset_with(
        &self,
        conn: &mut PgConnection,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        lock: AssetRowLock,
    ) -> Result<(WorkspaceCaller, AssetRow), WorkspaceError> {
        lock_organization_shared(conn, caller.org_id).await?;
        // Locked without the live check: a caller who lost the view while waiting is told
        // `NotFound`, never that the asset is in Trash.
        let row = fetch_asset_row(&mut *conn, caller.org_id, asset_id, lock)
            .await?
            .ok_or(WorkspaceError::NotFound)?;
        let role = match lock_access_inputs(conn, caller.org_id, caller.user_id, &row).await {
            Ok(role) => role,
            Err(WorkspaceError::PermissionDenied) => {
                // No view access outranks inactive membership.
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
        let caller = WorkspaceCaller {
            role,
            ..caller.clone()
        };
        if !self
            .check_asset_on(conn, &caller, asset_id, "viewer")
            .await?
        {
            return Err(WorkspaceError::NotFound);
        }
        Ok((caller, row))
    }
}

/// Takes the share locks named above on `conn`, in the caller's transaction, and returns the
/// caller's org role as read from the locked `org_members` row. The caller holds the asset row
/// lock (and the link row lock, for a change) already. A missing membership, or one that is not
/// active, is `PermissionDenied`: refused as for a person without access. A missing Space or
/// team row locks nothing: the access read that follows decides, as today.
pub(crate) async fn lock_access_inputs(
    conn: &mut PgConnection,
    org_id: Uuid,
    caller_user_id: Uuid,
    asset: &AssetRow,
) -> Result<OrgRole, WorkspaceError> {
    let fresh_role = lock_caller_membership(conn, org_id, caller_user_id).await?;
    if let Some(space_id) = asset.space_id {
        lock_team_then_space(conn, org_id, space_id).await?;
    }
    let groups: Vec<Uuid> = sqlx::query_scalar(
        "SELECT subject_id FROM workspace_asset_grants \
         WHERE org_id = $1 AND asset_id = $2 AND subject_type = 'group' ORDER BY subject_id",
    )
    .bind(org_id)
    .bind(asset.id)
    .fetch_all(&mut *conn)
    .await?;
    if !groups.is_empty() {
        sqlx::query(
            "SELECT id FROM user_groups WHERE org_id = $1 AND id = ANY($2) ORDER BY id FOR SHARE",
        )
        .bind(org_id)
        .bind(&groups)
        .fetch_all(&mut *conn)
        .await?;
    }
    lock_caller_roster_rows(conn, org_id, caller_user_id, asset.id).await?;
    Ok(fresh_role)
}

/// Locks the caller's roster row in every chat granted on the asset, so a leave waits for the
/// write that was judged by it. One statement, ordered: two writers lock in one order.
async fn lock_caller_roster_rows(
    conn: &mut PgConnection,
    org_id: Uuid,
    caller_user_id: Uuid,
    asset_id: Uuid,
) -> Result<(), WorkspaceError> {
    sqlx::query(
        "SELECT conversation_id FROM conversation_members \
         WHERE org_id = $1 AND user_id = $2 AND conversation_id IN ( \
             SELECT subject_id FROM workspace_asset_grants \
             WHERE org_id = $1 AND asset_id = $3 AND subject_type = 'conversation') \
         ORDER BY conversation_id ASC FOR KEY SHARE",
    )
    .bind(org_id)
    .bind(caller_user_id)
    .bind(asset_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(())
}

/// Locks the caller's membership row `FOR SHARE` and reads its role and state under the lock.
/// The deactivation write takes the same row `FOR NO KEY UPDATE`, so it either committed before
/// this read (and the read sees it) or waits until the caller's transaction ends.
pub(crate) async fn lock_caller_membership(
    conn: &mut PgConnection,
    org_id: Uuid,
    caller_user_id: Uuid,
) -> Result<OrgRole, WorkspaceError> {
    let row: Option<(String, bool, String)> = sqlx::query_as(
        "SELECT om.role, om.deactivated_at IS NOT NULL, u.status \
         FROM org_members om JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 AND om.user_id = $2 FOR SHARE OF om",
    )
    .bind(org_id)
    .bind(caller_user_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((role, deactivated, user_status)) = row else {
        return Err(WorkspaceError::PermissionDenied);
    };
    if deactivated || user_status != "active" {
        return Err(WorkspaceError::PermissionDenied);
    }
    match role.as_str() {
        "owner" => Ok(OrgRole::Owner),
        "admin" => Ok(OrgRole::Admin),
        "member" => Ok(OrgRole::Member),
        "guest" => Ok(OrgRole::Guest),
        // The CHECK constraint makes an unknown role unreachable; refuse it as a missing one.
        _ => Err(WorkspaceError::PermissionDenied),
    }
}

/// Locks the Space's team, then the Space, both `FOR SHARE`, in the canonical order. The first
/// `team_id` read takes no lock (locking the Space first is what deadlocked with a team
/// deletion); the second is read by the locking query itself, so it is the locked row's value.
/// A mismatch frees this attempt's locks by rolling back to the savepoint and retries.
async fn lock_team_then_space(
    conn: &mut PgConnection,
    org_id: Uuid,
    space_id: Uuid,
) -> Result<(), WorkspaceError> {
    for _attempt in 0..MAX_GATE_ATTEMPTS {
        sqlx::query("SAVEPOINT share_link_gate")
            .execute(&mut *conn)
            .await?;
        let wanted: Option<Option<Uuid>> = sqlx::query_scalar(
            "SELECT team_id FROM workspace_spaces WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(space_id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(Some(team_id)) = wanted {
            sqlx::query("SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 FOR SHARE")
                .bind(org_id)
                .bind(team_id)
                .fetch_optional(&mut *conn)
                .await?;
        }
        let locked: Option<Option<Uuid>> = sqlx::query_scalar(
            "SELECT team_id FROM workspace_spaces \
             WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(org_id)
        .bind(space_id)
        .fetch_optional(&mut *conn)
        .await?;
        if locked == wanted {
            sqlx::query("RELEASE SAVEPOINT share_link_gate")
                .execute(&mut *conn)
                .await?;
            return Ok(());
        }
        // The Space's team changed while waiting: this attempt locked the wrong team (or none).
        // Rolling back to the savepoint frees exactly those locks; the asset and link locks,
        // taken before it, stay held.
        sqlx::query("ROLLBACK TO SAVEPOINT share_link_gate")
            .execute(&mut *conn)
            .await?;
        sqlx::query("RELEASE SAVEPOINT share_link_gate")
            .execute(&mut *conn)
            .await?;
    }
    Err(WorkspaceError::Database(sqlx::Error::Protocol(
        "share link gate: the Space team changed while locking".to_owned(),
    )))
}
