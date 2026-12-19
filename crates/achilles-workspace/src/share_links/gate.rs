//! Share locks on the rows whose writers replace the caller's access, taken before that access
//! is read. A link change or create first holds the asset row (and, for a change, the link row),
//! then calls this, then loads access: a removal that started earlier either already committed
//! (the load below sees it) or waits behind these locks until the change commits, because every
//! removal path locks its row first and never locks the asset or the link:
//!
//! - Space member set/remove: the `workspace_spaces` row `FOR NO KEY UPDATE`
//!   (`spaces::fetch_space` locked). `FOR SHARE` conflicts with it.
//! - Team member remove: the `teams` row `FOR UPDATE` (`lock_team_lead`); the asset's Space may
//!   name the team.
//! - Group member remove: the `user_groups` row `FOR UPDATE` (`lock_group`), for each group a
//!   grant on this asset names.
//! - Person deactivated: the caller's `org_members` row `FOR NO KEY UPDATE`
//!   (`find_membership_for_update`).
//!
//! A deleted direct grant needs no lock here: its writer locks the asset row first
//! (`lock_live_asset`), so it already serializes with the caller holding that lock.
//!
//! Order after the asset (and link): org_members, space, team, groups. Each removal path holds
//! only its own row before writing tuples, and tuples are never locked by this gate, so a change
//! waiting here never waits on a removal that is itself waiting on the change.

use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::AssetRow;
use crate::error::WorkspaceError;

/// Takes the share locks named above on `conn`, in the caller's transaction. The caller holds
/// the asset row lock (and the link row lock, for a change) already. A missing row locks
/// nothing: the access read that follows decides, as today.
pub(super) async fn lock_access_inputs(
    conn: &mut PgConnection,
    org_id: Uuid,
    caller_user_id: Uuid,
    asset: &AssetRow,
) -> Result<(), WorkspaceError> {
    sqlx::query("SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2 FOR SHARE")
        .bind(org_id)
        .bind(caller_user_id)
        .fetch_optional(&mut *conn)
        .await?;
    if let Some(space_id) = asset.space_id {
        let team_id: Option<Uuid> = sqlx::query_scalar(
            "SELECT team_id FROM workspace_spaces \
             WHERE org_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(org_id)
        .bind(space_id)
        .fetch_optional(&mut *conn)
        .await?
        .flatten();
        if let Some(team_id) = team_id {
            sqlx::query("SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 FOR SHARE")
                .bind(org_id)
                .bind(team_id)
                .fetch_optional(&mut *conn)
                .await?;
        }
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
    Ok(())
}
