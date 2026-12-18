//! Permanent purge of one trashed asset, Empty Trash, and the manual purge behind
//! `DELETE /v1/workspace/assets/{assetId}`. One asset per transaction, in the canonical lock
//! order of `achilles_core::workspace_hooks`: the organization row `FOR KEY SHARE`, the asset
//! row `FOR UPDATE`, the purge hooks, then the org storage row and the per-blob refs rows in
//! blob id order.

use std::collections::HashSet;

use achilles_audit::{Actor, ActorType, AuditEvent, Outcome};
use achilles_core::workspace_hooks::HookActor;
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::WorkspaceHooks;
use crate::WorkspaceService;
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::assets::trash::asset_blob_refs;
use crate::assets::view::AccessContext;
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::storage::{apply_ref_delta, lock_org_storage, retry_retryable};

/// Why a trashed asset is being purged permanently.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PurgeReason {
    /// One asset deleted by its owner or a Space manager.
    Manual,
    /// One asset of an Empty Trash call.
    EmptyTrash,
    /// One asset whose thirty days in Trash ran out, purged by the hourly job.
    Expired,
}

impl PurgeReason {
    /// The audit and metric spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::EmptyTrash => "empty_trash",
            Self::Expired => "expired",
        }
    }
}

/// What a purge of one asset came to. `Held`, `NotTrashed` and `Gone` write nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PurgeOutcome {
    /// The asset is gone; `freed_bytes` left the org's counted bytes.
    Purged { freed_bytes: i64 },
    /// A legal hold covers the asset.
    Held,
    /// The asset is live.
    NotTrashed,
    /// The org or the asset is already gone.
    Gone,
}

/// What one Empty Trash call did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EmptyTrashOutcome {
    pub purged_count: usize,
    pub skipped_held_count: usize,
    pub failed_count: usize,
    pub has_more: bool,
}

/// Candidates whose legal holds one Empty Trash walk asks about at a time.
const EMPTY_TRASH_GUARD_PAGE: usize = 100;

/// The audit actor a hook actor records as: the user or guest, or the system for a job.
fn audit_actor(actor: &HookActor) -> Result<Actor, WorkspaceError> {
    Ok(match actor.user_id {
        Some(user_id) => {
            let kind = if actor.is_guest {
                ActorType::Guest
            } else {
                ActorType::User
            };
            Actor::new(kind, user_id)?
        }
        None => Actor::system(),
    })
}

/// The purge metric events: one per asset, with the trigger that purged it.
pub(crate) fn log_outcome(reason: PurgeReason, outcome: &PurgeOutcome) {
    match outcome {
        PurgeOutcome::Purged { .. } => tracing::info!(
            metric = "workspace_trash_purged",
            trigger = reason.as_str(),
            count = 1,
            "workspace trash purge finished"
        ),
        PurgeOutcome::Held => tracing::info!(
            metric = "workspace_trash_purge_held",
            trigger = reason.as_str(),
            count = 1,
            "workspace trash purge held"
        ),
        PurgeOutcome::NotTrashed | PurgeOutcome::Gone => {}
    }
}

/// Purges one trashed asset inside the caller's transaction, which this never begins or
/// commits. The purge hooks run before the org storage row locks, as the canonical order
/// requires; a hook error is `WorkspaceError::Hook`, so the caller rolls the asset back.
#[tracing::instrument(
    name = "workspace.asset.purge",
    skip(conn, hooks, actor),
    fields(asset_id = %asset_id, org_id = %org_id, reason = %reason.as_str())
)]
pub async fn purge_trashed_asset(
    conn: &mut PgConnection,
    hooks: &WorkspaceHooks,
    org_id: Uuid,
    asset_id: Uuid,
    actor: &HookActor,
    reason: PurgeReason,
) -> Result<PurgeOutcome, WorkspaceError> {
    if !crate::storage::lock_organization_row(conn, org_id).await? {
        return Ok(PurgeOutcome::Gone);
    }
    let Some(row) = fetch_asset_row(&mut *conn, org_id, asset_id, AssetRowLock::Update).await?
    else {
        return Ok(PurgeOutcome::Gone);
    };
    if row.trashed_at.is_none() {
        return Ok(PurgeOutcome::NotTrashed);
    }
    let held = hooks
        .legal_hold_guard()
        .held(conn, org_id, "asset", &[asset_id])
        .await?;
    if !held.is_empty() {
        return Ok(PurgeOutcome::Held);
    }
    for hook in hooks.purge_hooks() {
        if let Err(err) = hook.purge_asset(conn, org_id, asset_id, row.kind).await {
            return Err(WorkspaceError::Hook(err));
        }
    }
    let before = lock_org_storage(conn, org_id).await?;
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = NULL, updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(asset_id)
    .execute(&mut *conn)
    .await?;
    for (blob_id, size, count) in asset_blob_refs(conn, org_id, asset_id).await? {
        for _ in 0..count {
            apply_ref_delta(conn, org_id, blob_id, size, 0, -1).await?;
        }
    }
    let after: (i64, i64) = sqlx::query_as(
        "SELECT active_blob_bytes, trashed_blob_bytes FROM workspace_org_storage \
         WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_one(&mut *conn)
    .await?;
    let freed_bytes =
        (before.active_blob_bytes + before.trashed_blob_bytes).saturating_sub(after.0 + after.1);
    for delete in [
        "DELETE FROM workspace_file_versions WHERE org_id = $1 AND asset_id = $2",
        "DELETE FROM workspace_asset_grants WHERE org_id = $1 AND asset_id = $2",
        "DELETE FROM workspace_asset_stars WHERE org_id = $1 AND asset_id = $2",
        "DELETE FROM workspace_share_links WHERE org_id = $1 AND asset_id = $2",
        "DELETE FROM permission_tuples WHERE org_id = $1 \
         AND ((object_type = 'asset' AND object_id = $2) \
              OR (subject_type = 'asset' AND subject_id = $2))",
        "DELETE FROM workspace_assets WHERE org_id = $1 AND id = $2",
    ] {
        sqlx::query(delete)
            .bind(org_id)
            .bind(asset_id)
            .execute(&mut *conn)
            .await?;
    }
    let event = AuditEvent {
        org_id: Some(org_id),
        actor: audit_actor(actor)?,
        request_id: actor.request_id.clone(),
        action: "workspace.asset_purged".to_owned(),
        object_type: Some("asset".to_owned()),
        object_id: Some(asset_id),
        outcome: Outcome::Succeeded,
        metadata: json!({
            "assetId": asset_id,
            "kind": row.kind.as_str(),
            "reason": reason.as_str(),
            "freedBytes": freed_bytes,
        }),
    };
    achilles_audit::record(conn, &event).await?;
    Ok(PurgeOutcome::Purged { freed_bytes })
}

/// Purges one asset in its own committed transaction, retrying a retryable error at most
/// three times on a fresh transaction.
pub async fn purge_committed(
    pool: &PgPool,
    hooks: &WorkspaceHooks,
    org_id: Uuid,
    asset_id: Uuid,
    actor: &HookActor,
    reason: PurgeReason,
) -> Result<PurgeOutcome, WorkspaceError> {
    let outcome =
        retry_retryable(|| purge_once(pool, hooks, org_id, asset_id, actor, reason)).await?;
    log_outcome(reason, &outcome);
    Ok(outcome)
}

/// One attempt of [`purge_committed`]: the purge and its commit, so nothing after the commit
/// can fail the attempt.
async fn purge_once(
    pool: &PgPool,
    hooks: &WorkspaceHooks,
    org_id: Uuid,
    asset_id: Uuid,
    actor: &HookActor,
    reason: PurgeReason,
) -> Result<PurgeOutcome, WorkspaceError> {
    let mut tx = achilles_db::begin_request(pool).await?;
    let outcome = purge_trashed_asset(&mut tx, hooks, org_id, asset_id, actor, reason).await?;
    tx.commit().await?;
    Ok(outcome)
}

impl WorkspaceService {
    /// Permanently deletes one trashed asset the caller may purge: its owner, or a manager
    /// of its Space, exactly who may trash and restore it. An asset the caller cannot view
    /// is `404 not_found`, a live one `409 conflict`, a held one `409 asset_legal_hold`.
    #[tracing::instrument(
        name = "workspace.asset_purge",
        skip(self, caller),
        fields(asset_id = %asset_id)
    )]
    pub async fn purge_asset(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        if !self.check_asset(caller, asset_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        let outcome = retry_retryable(|| async move {
            self.purge_once_for(caller, asset_id, PurgeReason::Manual)
                .await
        })
        .await?;
        log_outcome(PurgeReason::Manual, &outcome);
        match outcome {
            PurgeOutcome::Purged { .. } => Ok(()),
            PurgeOutcome::Held => Err(WorkspaceError::AssetLegalHold),
            PurgeOutcome::NotTrashed => {
                Err(WorkspaceError::Conflict("This asset is not in Trash."))
            }
            PurgeOutcome::Gone => Err(WorkspaceError::NotFound),
        }
    }

    /// One user-initiated purge attempt: the Trash permission judged on the locked row, then
    /// the purge in the same transaction, so a right lost since the caller listed the asset
    /// still refuses here. The organization locks first, as in `purge_trashed_asset`; the
    /// permission read takes no lock on `workspace_org_storage` or any later row.
    async fn purge_once_for(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        reason: PurgeReason,
    ) -> Result<PurgeOutcome, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        lock_organization_shared(&mut tx, caller.org_id).await?;
        // A row gone since the listing is Gone, not an error: Empty Trash counts it
        // nowhere, and the single purge still maps Gone to 404 not_found.
        let Some(row) =
            fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Update).await?
        else {
            return Ok(PurgeOutcome::Gone);
        };
        if !self.may_trash_on(&mut tx, caller, &row).await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        let actor = caller.hook_actor();
        let outcome = purge_trashed_asset(
            &mut tx,
            &self.hooks,
            caller.org_id,
            asset_id,
            &actor,
            reason,
        )
        .await?;
        tx.commit().await?;
        Ok(outcome)
    }

    /// Empties the caller's Trash: at most `limit` purge attempts over exactly the set and
    /// order the Trash view lists for the caller (their own assets, plus any in a Space they
    /// manage, newest `trashed_at` first), one transaction per asset. Held assets are asked
    /// about a page at a time and skipped without spending an attempt, so they never starve
    /// the purgeable ones behind them; a failed asset spends its attempt, is logged, and the
    /// walk continues. The caller's right is re-judged on each locked row, so an asset whose
    /// right was lost since the listing is skipped counted nowhere. `has_more` stays true
    /// while purgeable trashed assets remain unattempted.
    #[tracing::instrument(
        name = "workspace.trash_empty",
        skip(self, caller),
        fields(limit = %limit)
    )]
    pub async fn empty_trash(
        &self,
        caller: &WorkspaceCaller,
        limit: usize,
    ) -> Result<EmptyTrashOutcome, WorkspaceError> {
        let candidates: Vec<Uuid> = {
            let mut tx = achilles_db::begin_request(&self.pool).await?;
            let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
            let access = AccessContext::load(&mut tx, &ctx).await?;
            let manageable: Vec<Uuid> = access.manager_space_ids.iter().copied().collect();
            let ids: Vec<Uuid> = sqlx::query_scalar(
                "SELECT a.id FROM workspace_assets a \
                 WHERE a.org_id = $1 AND a.trashed_at IS NOT NULL \
                   AND (a.owner_id = $2 OR a.space_id = ANY($3)) \
                 ORDER BY a.trashed_at DESC, a.id DESC",
            )
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(&manageable)
            .fetch_all(&mut *tx)
            .await?;
            tx.commit().await?;
            ids
        };
        let mut outcome = EmptyTrashOutcome::default();
        let mut index = 0_usize;
        let mut attempted = 0_usize;
        while index < candidates.len() && attempted < limit {
            let end = (index + EMPTY_TRASH_GUARD_PAGE).min(candidates.len());
            let page = candidates.get(index..end).unwrap_or(&[]);
            let held_ids: HashSet<Uuid> = {
                let mut tx = achilles_db::begin_request(&self.pool).await?;
                let held = self
                    .hooks
                    .legal_hold_guard()
                    .held(&mut tx, caller.org_id, "asset", page)
                    .await?;
                tx.commit().await?;
                held.into_iter().collect()
            };
            for &asset_id in page {
                if attempted >= limit {
                    break;
                }
                if held_ids.contains(&asset_id) {
                    log_outcome(PurgeReason::EmptyTrash, &PurgeOutcome::Held);
                    outcome.skipped_held_count += 1;
                    index += 1;
                    continue;
                }
                index += 1;
                let result = retry_retryable(|| async move {
                    self.purge_once_for(caller, asset_id, PurgeReason::EmptyTrash)
                        .await
                })
                .await;
                match result {
                    Ok(asset_outcome) => {
                        log_outcome(PurgeReason::EmptyTrash, &asset_outcome);
                        match asset_outcome {
                            PurgeOutcome::Purged { .. } => {
                                attempted += 1;
                                outcome.purged_count += 1;
                            }
                            PurgeOutcome::Held => outcome.skipped_held_count += 1,
                            PurgeOutcome::NotTrashed | PurgeOutcome::Gone => attempted += 1,
                        }
                    }
                    Err(WorkspaceError::PermissionDenied) => {}
                    Err(err) => {
                        attempted += 1;
                        outcome.failed_count += 1;
                        tracing::warn!(
                            metric = "workspace_trash_purge_failed",
                            trigger = PurgeReason::EmptyTrash.as_str(),
                            org_id = %caller.org_id,
                            asset_id = %asset_id,
                            count = 1,
                            error = %err,
                            "workspace trash purge failed for an asset"
                        );
                    }
                }
            }
        }
        if index < candidates.len() {
            let remaining = candidates.get(index..).unwrap_or(&[]);
            let mut tx = achilles_db::begin_request(&self.pool).await?;
            let held = self
                .hooks
                .legal_hold_guard()
                .held(&mut tx, caller.org_id, "asset", remaining)
                .await?;
            tx.commit().await?;
            outcome.has_more = remaining.len() > held.len();
        }
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller
            .audit(
                &mut tx,
                "workspace.trash_emptied",
                "workspace_trash",
                caller.org_id,
                json!({
                    "purgedCount": outcome.purged_count,
                    "skippedHeldCount": outcome.skipped_held_count,
                    "failedCount": outcome.failed_count,
                    "hasMore": outcome.has_more,
                }),
            )
            .await?;
        tx.commit().await?;
        Ok(outcome)
    }
}
