//! Permanent purge of one trashed asset, Empty Trash, and the manual purge behind
//! `DELETE /v1/workspace/assets/{assetId}`. One asset per transaction, in the canonical lock
//! order of `achilles_core::workspace_hooks`: the organization row `FOR KEY SHARE`, the asset
//! row `FOR UPDATE`, the purge hooks, then the org storage row and the per-blob refs rows in
//! blob id order.

use std::collections::HashSet;
use std::time::Duration;

use achilles_audit::{Actor, ActorType, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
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
use crate::lists::cursor::{CURSOR_VERSION, PageCursor, decode, encode, is_rfc3339};
use crate::storage::{apply_ref_delta, lock_org_storage, retry_retryable, retry_retryable_within};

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
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct EmptyTrashOutcome {
    pub purged_count: usize,
    pub skipped_held_count: usize,
    /// Assets the caller may not purge on the locked row (the right was lost since the
    /// listing): skipped without spending an attempt, and counted here.
    pub skipped_refused_count: usize,
    pub failed_count: usize,
    pub has_more: bool,
    /// The opaque position after the last row this call examined, for continuing with
    /// `cursor` on the next call; `None` when the walk reached the end. A budget spent
    /// before the first row, with no incoming cursor, also leaves `None` beside
    /// `has_more` true: then `None` means start again from the top.
    pub next_cursor: Option<String>,
}

/// Candidates one Empty Trash page reads at a time: the page is the memory bound, so a
/// Trash of any size is walked in pages of ids rather than held whole.
const EMPTY_TRASH_PAGE: usize = 100;

/// The most candidates one Empty Trash call examines, held and refused skips included.
/// Without it, a Trash fronted by thousands of held assets would make one call scan them
/// all; at the bound the walk stops and `has_more` reports the rows left.
const EMPTY_TRASH_MAX_SCANNED: usize = 1_000;

/// The total time one Empty Trash call may spend before its deadline, managed-Space read,
/// walk and `hasMore` probe included, checked between units of work: at the deadline the
/// walk and the probe stop with a partial outcome, and no purge retry starts.
///
/// No response-time limit is set in front of the server (Caddy's `response_header_timeout`
/// is unset there, the server sets no request timeout, and the web client sets no abort
/// timeout); the smallest explicit duration on the `/v1` proxy path in deploy/ is
/// `lb_try_duration 20s`, the upstream-selection wait. The budget stays below it with room
/// for the units that run after the deadline: one purge attempt already in flight, whose
/// lock waits end at the request transaction's 5 s `lock_timeout` (the storage purge hook
/// runs statements on that same transaction, so its waits end there too), one probe page,
/// and the audit transaction. Their statements are indexed single-row work, so the room is
/// for the lock wait, not for a scan.
const EMPTY_TRASH_TIME_BUDGET: Duration = Duration::from_secs(10);

/// One page of the caller's own Empty Trash candidates in `(trashed_at, id)` keyset
/// order, newest first, for a caller who manages no Space. The cursor bound is a plain
/// row comparison with no `IS NULL` alternative: wrapped in an `OR`, the planner keeps
/// it out of the index condition under a generic plan and filters rows the index scan
/// walks past on every page. The first page binds `+infinity` and the nil uuid, so the
/// bound admits every trashed row and stays an index condition from the start. The
/// owner predicate is part of the index condition on
/// `idx_workspace_assets_org_owner_trashed_at`, so under a generic plan the scan reads
/// only this owner's index entries instead of walking the org's whole Trash behind
/// `idx_workspace_assets_org_trashed_at` and filtering everyone else's rows out.
pub const EMPTY_TRASH_PAGE_SQL: &str = "SELECT a.id, \
     to_char(a.trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
     FROM workspace_assets a \
     WHERE a.org_id = $1 AND a.owner_id = $2 AND a.trashed_at IS NOT NULL \
       AND (a.trashed_at, a.id) < ($3::timestamptz, $4::uuid) \
     ORDER BY a.trashed_at DESC, a.id DESC LIMIT $5";

/// One page of Empty Trash candidates for a caller who manages Spaces: the owner's own
/// branch on the owner index, unioned with the managed-Space branch (`owner_id <> $2`
/// keeps the branches disjoint, so no row is read twice), each branch keyset-bounded and
/// limited to one page, merged newest first. The merge needs at most one page from each
/// branch, because the merged page is one page; a merged short page therefore means both
/// branches ran out. The Space branch reads through
/// `idx_workspace_assets_org_id_space_id`: it visits the managed Spaces' rows, live and
/// trashed, per page — bounded by those Spaces, not by the org's whole Trash.
pub const EMPTY_TRASH_PAGE_SPACES_SQL: &str = "SELECT id, \
     to_char(trashed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
     FROM ( \
       (SELECT a.id AS id, a.trashed_at AS trashed_at FROM workspace_assets a \
        WHERE a.org_id = $1 AND a.owner_id = $2 AND a.trashed_at IS NOT NULL \
          AND (a.trashed_at, a.id) < ($4::timestamptz, $5::uuid) \
        ORDER BY a.trashed_at DESC, a.id DESC LIMIT $6) \
       UNION ALL \
       (SELECT a.id, a.trashed_at FROM workspace_assets a \
        WHERE a.org_id = $1 AND a.space_id = ANY($3) AND a.owner_id <> $2 \
          AND a.trashed_at IS NOT NULL \
          AND (a.trashed_at, a.id) < ($4::timestamptz, $5::uuid) \
        ORDER BY a.trashed_at DESC, a.id DESC LIMIT $6) \
     ) merged ORDER BY trashed_at DESC, id DESC LIMIT $6";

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

/// The walk position an Empty Trash `cursor` names, validated before any database
/// read: the key is cast to `timestamptz` in SQL, so a key that is not RFC 3339 is a
/// bad cursor (`400` on `/cursor`), never a failed cast (`500`).
fn trash_cursor(raw: Option<&str>) -> Result<Option<(String, Uuid)>, WorkspaceError> {
    match raw {
        Some(raw) => {
            let decoded: PageCursor<String> = decode(raw)?;
            if !is_rfc3339(&decoded.k) {
                return Err(WorkspaceError::field(
                    "/cursor",
                    "invalid",
                    "Cursor is invalid.",
                ));
            }
            Ok(Some((decoded.k, decoded.id)))
        }
        None => Ok(None),
    }
}

/// Logs a Trash read that failed after the walk already purged at least one asset: the
/// purges stand committed, so the walk stops and reports more left instead of failing a
/// request the client would retry blindly.
fn log_read_failure(org_id: Uuid, stage: &'static str, err: &WorkspaceError) {
    tracing::warn!(
        metric = "workspace_trash_purge_failed",
        trigger = PurgeReason::EmptyTrash.as_str(),
        stage,
        org_id = %org_id,
        count = 1,
        error = %err,
        "workspace trash read failed during empty"
    );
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
    empty_trash_call_id: Option<Uuid>,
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
    // An Empty Trash purge carries its call id in the same transaction as the purge,
    // so the call's summary count can be rebuilt from these rows if the connection
    // drops before the summary lands. Other reasons carry no call id.
    let mut metadata = json!({
        "assetId": asset_id,
        "kind": row.kind.as_str(),
        "reason": reason.as_str(),
        "freedBytes": freed_bytes,
    });
    if let Some(call_id) = empty_trash_call_id
        && let Some(object) = metadata.as_object_mut()
    {
        object.insert("emptyTrashCallId".to_owned(), json!(call_id));
    }
    let event = AuditEvent {
        org_id: Some(org_id),
        actor: audit_actor(actor)?,
        request_id: actor.request_id.clone(),
        action: "workspace.asset_purged".to_owned(),
        object_type: Some("asset".to_owned()),
        object_id: Some(asset_id),
        outcome: Outcome::Succeeded,
        metadata,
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
    let outcome =
        purge_trashed_asset(&mut tx, hooks, org_id, asset_id, actor, reason, None).await?;
    tx.commit().await?;
    Ok(outcome)
}

/// One Empty Trash walk's inputs: the caller, its page cursor and attempt limit, the
/// call deadline inputs, the managed Spaces read for it, and its call id.
struct TrashWalk<'a> {
    caller: &'a WorkspaceCaller,
    limit: usize,
    cursor: Option<(String, Uuid)>,
    started: tokio::time::Instant,
    budget: Duration,
    deadline: tokio::time::Instant,
    manageable: &'a [Uuid],
    call_id: Uuid,
}

/// The advisory-lock key one Empty Trash call holds: the call id's high half, whose
/// collision with another live call would only delay that call's recovery.
fn trash_call_lock_key(call_id: Uuid) -> i64 {
    i64::try_from(call_id.as_u128() >> 64).unwrap_or(0)
}

/// The session advisory lock one Empty Trash call holds on a dedicated pooled
/// connection from before its walk until its summary lands. It keeps
/// [`WorkspaceService::recover_orphaned_trash_summaries`] from summarizing a call
/// that is still walking: recovery only proceeds by trying the transaction form of
/// the same lock, which fails while a session holds it. The connection is held for
/// the walk, so the pool needs a second connection for the walk's own transactions
/// (the default pool is ten); if none is free the call fails before any purge
/// rather than walk unlocked. A connection cut mid-walk ends the session and
/// releases the lock with it, which is exactly the orphaned case recovery handles.
struct TrashCallLock {
    conn: Option<sqlx::pool::PoolConnection<sqlx::Postgres>>,
    key: i64,
}

impl TrashCallLock {
    async fn acquire(pool: &PgPool, call_id: Uuid) -> Result<Self, WorkspaceError> {
        let key = trash_call_lock_key(call_id);
        let mut conn = pool.acquire().await?;
        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(key)
            .execute(&mut *conn)
            .await?;
        Ok(Self {
            conn: Some(conn),
            key,
        })
    }

    async fn release(mut self) {
        let Some(mut conn) = self.conn.take() else {
            return;
        };
        // A failed unlock would leave the session lock held on a pooled connection
        // returned for reuse: close the connection instead of pooling it locked.
        match sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(self.key)
            .execute(&mut *conn)
            .await
        {
            Ok(_) => drop(conn),
            Err(_) => {
                let _ = conn.close().await;
            }
        }
    }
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
            self.purge_once_for(caller, asset_id, PurgeReason::Manual, None)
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
        empty_trash_call_id: Option<Uuid>,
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
            empty_trash_call_id,
        )
        .await?;
        tx.commit().await?;
        Ok(outcome)
    }

    /// Empties the caller's Trash: at most `limit` purge attempts over exactly the set and
    /// order the Trash view lists for the caller (their own assets, plus any in a Space they
    /// manage, newest `trashed_at` first), one transaction per asset. Candidates are read a
    /// keyset page at a time, never whole, and one call examines at most
    /// [`EMPTY_TRASH_MAX_SCANNED`] rows: held and refused assets are skipped without spending
    /// an attempt, so they never starve purgeable ones, but a Trash fronted by more held
    /// rows than the bound stops the walk there instead of scanning them all. A failed asset
    /// spends its attempt, is logged, and the walk continues. The caller's right is re-judged
    /// on each locked row, so an asset whose right was lost since the listing is skipped and
    /// counted in `skipped_refused_count`. `has_more` is true only when rows the walk did not
    /// reach remain and a bounded probe past the cursor finds one not under legal hold (a
    /// remainder the probe bound cuts short also reports true, since its holds are unknown);
    /// a walk that reached the end reports false, whatever held or refused rows it left. A
    /// read that fails after at least one asset was purged stops the walk there: the purges
    /// stand, the failure is logged, `has_more` reports true, and the partial outcome is
    /// still audited and returned; a read failure before any purge propagates. `cursor`
    /// continues after the rows an earlier call already examined: the walk stops at the
    /// scan bound or the attempt limit with `next_cursor` set, so a purgeable asset behind
    /// more held rows than one call may scan is reached by the next call, never rescanned
    /// from the top forever. The whole call is bounded by `EMPTY_TRASH_TIME_BUDGET`,
    /// measured from before the managed-Space read and checked between page reads,
    /// between assets, before each purge retry and between probe pages; at the deadline
    /// it stops the same way, with the partial outcome audited and `next_cursor` set to
    /// resume from — except a budget spent before the first row with no incoming cursor,
    /// which leaves `next_cursor` `None` beside `has_more` true: then `None` means start
    /// again from the top. The audit transaction always runs after the deadline: it is
    /// the record the partial outcome needs, and one attempt already in flight finishes
    /// its commit rather than being cut halfway through. If the connection drops
    /// after purges committed but before that summary lands (or during its COMMIT),
    /// the next Empty Trash call in the org records the count from the per-asset
    /// audit rows under this call's id — see
    /// [`WorkspaceService::recover_orphaned_trash_summaries`].
    pub async fn empty_trash(
        &self,
        caller: &WorkspaceCaller,
        limit: usize,
        cursor: Option<&str>,
    ) -> Result<EmptyTrashOutcome, WorkspaceError> {
        self.empty_trash_within(caller, limit, cursor, EMPTY_TRASH_TIME_BUDGET)
            .await
    }

    /// [`WorkspaceService::empty_trash`] with an explicit total time budget for the walk,
    /// so tests can stop it mid-walk without waiting out the production budget.
    #[tracing::instrument(
        name = "workspace.trash_empty",
        skip(self, caller, cursor, budget),
        fields(limit = %limit)
    )]
    pub async fn empty_trash_within(
        &self,
        caller: &WorkspaceCaller,
        limit: usize,
        cursor: Option<&str>,
        budget: Duration,
    ) -> Result<EmptyTrashOutcome, WorkspaceError> {
        let cursor = trash_cursor(cursor)?;
        let started = tokio::time::Instant::now();
        let deadline = started + budget;
        self.recover_orphaned_trash_summaries(caller.org_id).await;
        let manageable = self.manageable_space_ids(caller).await?;
        let call_id = Uuid::now_v7();
        let lock = TrashCallLock::acquire(&self.pool, call_id).await?;
        let result = self
            .empty_trash_walk(TrashWalk {
                caller,
                limit,
                cursor,
                started,
                budget,
                deadline,
                manageable: &manageable,
                call_id,
            })
            .await;
        lock.release().await;
        result
    }

    /// The walk and summary of one Empty Trash call under its call lock (see
    /// [`WorkspaceService::empty_trash_within`]): every purge carries `call_id`, and
    /// the summary recorded at the end carries it too.
    async fn empty_trash_walk(
        &self,
        walk: TrashWalk<'_>,
    ) -> Result<EmptyTrashOutcome, WorkspaceError> {
        let TrashWalk {
            caller,
            limit,
            mut cursor,
            started,
            budget,
            deadline,
            manageable,
            call_id,
        } = walk;
        let mut outcome = EmptyTrashOutcome::default();
        let mut attempted = 0_usize;
        let mut scanned = 0_usize;
        let mut exhausted = false;
        let mut read_failed = false;
        let mut timed_out = false;
        'walk: loop {
            if attempted >= limit || scanned >= EMPTY_TRASH_MAX_SCANNED {
                break;
            }
            if started.elapsed() >= budget {
                timed_out = true;
                break;
            }
            let page = match self.trash_page(caller, manageable, cursor.as_ref()).await {
                Ok(page) => page,
                Err(err) if outcome.purged_count > 0 => {
                    log_read_failure(caller.org_id, "trash_page", &err);
                    read_failed = true;
                    break;
                }
                Err(err) => return Err(err),
            };
            let take = page.len().min(EMPTY_TRASH_MAX_SCANNED - scanned);
            let rows = page.get(..take).unwrap_or(&[]);
            let held_ids = match self.held_asset_ids(caller.org_id, rows).await {
                Ok(held) => held,
                Err(err) if outcome.purged_count > 0 => {
                    log_read_failure(caller.org_id, "held_asset_ids", &err);
                    read_failed = true;
                    break;
                }
                Err(err) => return Err(err),
            };
            for (asset_id, trashed_at) in rows {
                if attempted >= limit {
                    break 'walk;
                }
                // Checked before the cursor advances past this row, so a timed-out
                // walk resumes at exactly the row it did not reach.
                if started.elapsed() >= budget {
                    timed_out = true;
                    break 'walk;
                }
                scanned += 1;
                cursor = Some((trashed_at.clone(), *asset_id));
                if held_ids.contains(asset_id) {
                    log_outcome(PurgeReason::EmptyTrash, &PurgeOutcome::Held);
                    outcome.skipped_held_count += 1;
                    continue;
                }
                let asset_id = *asset_id;
                let result = retry_retryable_within(
                    || async move {
                        self.purge_once_for(
                            caller,
                            asset_id,
                            PurgeReason::EmptyTrash,
                            Some(call_id),
                        )
                        .await
                    },
                    deadline,
                )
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
                    Err(WorkspaceError::PermissionDenied) => {
                        outcome.skipped_refused_count += 1;
                    }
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
            // A short page whose every row this call examined is the last page: no rows
            // sit past its last row, so the walk ends here instead of reading one more
            // empty page and its holds query. A page the attempt limit or the budget cut
            // short keeps `exhausted` false, so the probe below reports the remainder.
            if page.len() < EMPTY_TRASH_PAGE && take == page.len() {
                exhausted = true;
            }
            if exhausted || take < page.len() {
                break;
            }
        }
        if read_failed || timed_out {
            outcome.has_more = true;
        } else if !exhausted {
            match self
                .trash_has_more(caller, manageable, cursor.as_ref(), deadline)
                .await
            {
                Ok(more) => outcome.has_more = more,
                Err(err) if outcome.purged_count > 0 => {
                    log_read_failure(caller.org_id, "has_more", &err);
                    outcome.has_more = true;
                }
                Err(err) => return Err(err),
            }
        }
        if outcome.has_more {
            outcome.next_cursor = match &cursor {
                Some((at, id)) => Some(encode(&PageCursor {
                    v: CURSOR_VERSION,
                    k: at.clone(),
                    id: *id,
                })?),
                None => None,
            };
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
                    "skippedRefusedCount": outcome.skipped_refused_count,
                    "failedCount": outcome.failed_count,
                    "hasMore": outcome.has_more,
                    "emptyTrashCallId": call_id,
                }),
            )
            .await?;
        tx.commit().await?;
        Ok(outcome)
    }

    /// Records the summary of any Empty Trash call in this org whose purges committed
    /// but whose summary never landed — the connection dropped between the purges and
    /// the audit, or the audit's COMMIT itself was cut and its reply lost. Each such
    /// call's per-asset audit rows, written in the purge transactions themselves,
    /// carry its call id, actor and request id, so the count is rebuilt from them
    /// under the person who called. Exactly once: the summary insert runs only under
    /// the call's advisory lock (a live call holds the session form, so recovery
    /// skips it) with a recheck that no summary for the call id exists yet, and a
    /// COMMIT whose reply is lost is settled by that same recheck on the next call —
    /// landed means present, rolled back means still orphaned. Skipped-held,
    /// skipped-refused and failed counts were never written per asset, so a recovered
    /// summary reports them as zero beside `recovered: true`; the purged count, the
    /// count auditors sum, is exact. Best effort at the head of every Empty Trash
    /// call in the org: a failure is logged and the call proceeds, and the next call
    /// tries again. At most ten orphaned calls are recovered per call, oldest first.
    async fn recover_orphaned_trash_summaries(&self, org_id: Uuid) {
        if let Err(err) = self.recover_orphaned_summaries_inner(org_id).await {
            tracing::warn!(
                metric = "workspace_trash_summary_recovery_failed",
                org_id = %org_id,
                error = %err,
                "orphaned trash summary recovery failed"
            );
        }
    }

    async fn recover_orphaned_summaries_inner(&self, org_id: Uuid) -> Result<(), WorkspaceError> {
        type OrphanCandidate = (String, String, Option<Uuid>, Option<String>, i64);
        let candidates: Vec<OrphanCandidate> = sqlx::query_as(
            "SELECT a.metadata->>'emptyTrashCallId', a.actor_type, a.actor_id, \
                        a.request_id, count(*)::bigint \
                 FROM audit_logs a \
                 WHERE a.org_id = $1 AND a.action = 'workspace.asset_purged' \
                   AND a.metadata->>'reason' = 'empty_trash' \
                   AND a.metadata->>'emptyTrashCallId' IS NOT NULL \
                   AND NOT EXISTS (SELECT 1 FROM audit_logs s \
                                   WHERE s.org_id = $1 \
                                     AND s.action = 'workspace.trash_emptied' \
                                     AND s.metadata->>'emptyTrashCallId' \
                                         = a.metadata->>'emptyTrashCallId') \
                 GROUP BY 1, 2, 3, 4 ORDER BY min(a.created_at) LIMIT 10",
        )
        .bind(org_id)
        .fetch_all(&self.pool)
        .await?;
        for (call_text, actor_type, actor_id, request_id, _count) in candidates {
            let Some(call_id) = Uuid::parse_str(&call_text).ok() else {
                continue;
            };
            let Some(actor_id) = actor_id else {
                continue;
            };
            let kind = match actor_type.as_str() {
                "user" => ActorType::User,
                "guest" => ActorType::Guest,
                _ => continue,
            };
            let Ok(actor) = Actor::new(kind, actor_id) else {
                continue;
            };
            let request_id = request_id.as_deref().and_then(|stored| {
                let parsed = RequestId::from_header(Some(stored));
                if parsed.as_str() == stored {
                    Some(parsed)
                } else {
                    None
                }
            });
            if let Err(err) = self
                .recover_one_summary(org_id, call_id, actor, request_id)
                .await
            {
                tracing::warn!(
                    metric = "workspace_trash_summary_recovery_failed",
                    org_id = %org_id,
                    error = %err,
                    "orphaned trash summary recovery failed for a call"
                );
            }
        }
        Ok(())
    }

    /// Records one orphaned call's summary under its call lock, or leaves it when the
    /// call is still walking (lock held), already summarized, or its purges committed
    /// none. A commit whose reply is lost returns its error here; the summary may
    /// still have landed, and the next call's recheck settles which.
    async fn recover_one_summary(
        &self,
        org_id: Uuid,
        call_id: Uuid,
        actor: Actor,
        request_id: Option<RequestId>,
    ) -> Result<(), WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let locked: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1)")
            .bind(trash_call_lock_key(call_id))
            .fetch_one(&mut *tx)
            .await?;
        if !locked {
            return Ok(());
        }
        let summarized: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM audit_logs \
             WHERE org_id = $1 AND action = 'workspace.trash_emptied' \
               AND metadata->>'emptyTrashCallId' = $2)",
        )
        .bind(org_id)
        .bind(call_id.to_string())
        .fetch_one(&mut *tx)
        .await?;
        if summarized {
            return Ok(());
        }
        let purged: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_logs \
             WHERE org_id = $1 AND action = 'workspace.asset_purged' \
               AND metadata->>'reason' = 'empty_trash' \
               AND metadata->>'emptyTrashCallId' = $2",
        )
        .bind(org_id)
        .bind(call_id.to_string())
        .fetch_one(&mut *tx)
        .await?;
        if purged == 0 {
            return Ok(());
        }
        let event = AuditEvent {
            org_id: Some(org_id),
            actor,
            request_id,
            action: "workspace.trash_emptied".to_owned(),
            object_type: Some("workspace_trash".to_owned()),
            object_id: Some(org_id),
            outcome: Outcome::Succeeded,
            metadata: json!({
                "purgedCount": purged,
                "skippedHeldCount": 0,
                "skippedRefusedCount": 0,
                "failedCount": 0,
                "hasMore": false,
                "emptyTrashCallId": call_id,
                "recovered": true,
            }),
        };
        achilles_audit::record(&mut tx, &event).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The Spaces the caller manages, read in its own committed transaction, so
    /// `empty_trash` itself opens no transaction before the walk.
    async fn manageable_space_ids(
        &self,
        caller: &WorkspaceCaller,
    ) -> Result<Vec<Uuid>, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let ids: Vec<Uuid> = access.manager_space_ids.iter().copied().collect();
        tx.commit().await?;
        Ok(ids)
    }

    /// One keyset page of the caller's Trash candidates, newest `trashed_at` first, as
    /// `(id, trashed_at)` pairs: the same set and order the Trash view lists.
    async fn trash_page(
        &self,
        caller: &WorkspaceCaller,
        manageable: &[Uuid],
        cursor: Option<&(String, Uuid)>,
    ) -> Result<Vec<(Uuid, String)>, WorkspaceError> {
        let (after_at, after_id) = match cursor {
            Some((at, id)) => (at.clone(), *id),
            None => ("+infinity".to_owned(), Uuid::nil()),
        };
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let limit = i64::try_from(EMPTY_TRASH_PAGE).unwrap_or(i64::MAX);
        let query = if manageable.is_empty() {
            sqlx::query_as::<_, (Uuid, String)>(EMPTY_TRASH_PAGE_SQL)
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(after_at)
                .bind(after_id)
                .bind(limit)
        } else {
            sqlx::query_as::<_, (Uuid, String)>(EMPTY_TRASH_PAGE_SPACES_SQL)
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(manageable)
                .bind(after_at)
                .bind(after_id)
                .bind(limit)
        };
        let rows: Vec<(Uuid, String)> = query.fetch_all(&mut *tx).await?;
        tx.commit().await?;
        Ok(rows)
    }

    /// The held ids among one page of candidates, asked of the legal-hold guard in one call.
    async fn held_asset_ids(
        &self,
        org_id: Uuid,
        rows: &[(Uuid, String)],
    ) -> Result<HashSet<Uuid>, WorkspaceError> {
        let ids: Vec<Uuid> = rows.iter().map(|(id, _)| *id).collect();
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let held = self
            .hooks
            .legal_hold_guard()
            .held(&mut tx, org_id, "asset", &ids)
            .await?;
        tx.commit().await?;
        Ok(held.into_iter().collect())
    }

    /// Whether purgeable rows remain past `cursor`: probes pages forward, bounded like the
    /// walk and checked against `deadline` between pages, until a row not under legal hold
    /// shows, the candidates run out, or a bound cuts the answer short (reported as more
    /// left, since the holds are unknown).
    /// Permission is not probed: it is judged on each locked row at its purge.
    async fn trash_has_more(
        &self,
        caller: &WorkspaceCaller,
        manageable: &[Uuid],
        cursor: Option<&(String, Uuid)>,
        deadline: tokio::time::Instant,
    ) -> Result<bool, WorkspaceError> {
        let mut cursor = cursor.cloned();
        let mut probed = 0_usize;
        loop {
            if probed >= EMPTY_TRASH_MAX_SCANNED || tokio::time::Instant::now() >= deadline {
                return Ok(true);
            }
            let page = self.trash_page(caller, manageable, cursor.as_ref()).await?;
            let Some(last) = page.last().cloned() else {
                return Ok(false);
            };
            let held = self.held_asset_ids(caller.org_id, &page).await?;
            probed += page.len();
            cursor = Some((last.1, last.0));
            if page.iter().any(|(id, _)| !held.contains(id)) {
                return Ok(true);
            }
            if page.len() < EMPTY_TRASH_PAGE {
                return Ok(false);
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::{PageCursor, encode, trash_cursor};

    fn field_of(err: &crate::error::WorkspaceError) -> Option<String> {
        match err {
            crate::error::WorkspaceError::Invalid(errors) => {
                errors.first().map(|error| error.field.clone())
            }
            _ => None,
        }
    }

    #[test]
    fn trash_cursor_round_trips_a_minted_position() {
        let id = uuid::Uuid::now_v7();
        let minted = encode(&PageCursor {
            v: super::CURSOR_VERSION,
            k: "2026-12-18T10:00:00.123456Z".to_owned(),
            id,
        })
        .unwrap();
        assert_eq!(
            trash_cursor(Some(&minted)).unwrap(),
            Some(("2026-12-18T10:00:00.123456Z".to_owned(), id))
        );
        assert_eq!(trash_cursor(None).unwrap(), None);
    }

    #[test]
    fn trash_cursor_refuses_garbage_foreign_versions_and_bad_keys() {
        for raw in [
            "!!!not-base64!!!".to_owned(),
            encode(&PageCursor {
                v: 99,
                k: "2026-12-18T10:00:00.123456Z".to_owned(),
                id: uuid::Uuid::now_v7(),
            })
            .unwrap(),
            encode(&PageCursor {
                v: super::CURSOR_VERSION,
                k: "not-a-date".to_owned(),
                id: uuid::Uuid::now_v7(),
            })
            .unwrap(),
        ] {
            let err = trash_cursor(Some(&raw)).unwrap_err();
            assert_eq!(field_of(&err).as_deref(), Some("/cursor"), "{raw}");
        }
    }
}
