//! Permanent purge of one trashed asset, Empty Trash, and the manual purge behind
//! `DELETE /v1/workspace/assets/{assetId}`. One asset per transaction, in the canonical lock
//! order of `achilles_core::workspace_hooks`: the organization row `FOR KEY SHARE`, the asset
//! row `FOR UPDATE`, the purge hooks' own locks, the org storage row, the blobs the asset pins or
//! has registered, then the per-blob refs rows in blob id order. The purge hooks delete only after
//! the blobs are locked. An Empty Trash attempt takes its call's advisory lock SHARED before all of
//! those (see `trash_summary`), so a summary writer counting under the exclusive lock never
//! races its commit; manual and retention purges take no advisory lock.

use std::collections::HashSet;
use std::time::Duration;

use achilles_audit::{Actor, ActorType, AuditEvent, Outcome};
use achilles_core::request_id::RequestId;
use achilles_core::workspace_hooks::HookActor;
use achilles_db::jobs::{NewScheduledJob, schedule_job};
use serde_json::json;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::WorkspaceHooks;
use crate::WorkspaceService;
use crate::assets::purge_page::{EMPTY_TRASH_GUEST_PAGE_SQL, TrashScope};
use crate::assets::row::{AssetRowLock, fetch_asset_row, lock_organization_shared};
use crate::assets::trash::asset_blob_refs;
use crate::assets::trash_summary::{
    EMPTY_TRASH_SUMMARY_JOB_KIND, TRASH_SUMMARY_JOB_DELAY_MS, database_now_ms,
    lock_trash_call_shared, record_walk_summary, trash_summary_recorded,
};
use crate::assets::view::AccessContext;

pub use crate::assets::purge_page::{EMPTY_TRASH_PAGE_SPACES_SQL, EMPTY_TRASH_PAGE_SQL};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, PageCursor, decode, encode, is_rfc3339};
use crate::storage::{
    RefDelta, apply_ref_deltas, lock_org_storage, retry_retryable, retry_retryable_within,
};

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
    /// This Empty Trash call's summary is already recorded (its summary job
    /// landed first): the attempt purged nothing. Only an attempt carrying
    /// the call id can return this, and the walk stops there.
    AlreadySummarized,
    /// The call's deadline passed while this Empty Trash attempt waited to start: it purged
    /// nothing, and the walk stops there.
    PastDeadline,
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
/// walk and `hasMore` probe included, checked between units of work (after the page read
/// and after the holds read included): at the deadline the walk and the probe stop with a
/// partial outcome, and no purge retry starts.
///
/// No response-time limit is set in front of the server (Caddy's `response_header_timeout`
/// is unset there, the server sets no request timeout, and the web client sets no abort
/// timeout); the smallest explicit duration on the `/v1` proxy path in deploy/ is
/// `lb_try_duration 20s`, the upstream-selection wait. The budget stays below it with room
/// for the units that run after the deadline. What can add up past the deadline, each term
/// derived from the code, with no fixed total because an asset can hold any number of
/// blobs: one purge attempt already in flight — its walk-local `lock_timeout` caps each
/// lock acquisition at 2 s, and one attempt acquires the organization row, the asset row,
/// the purge-hook rows and the org-storage row (repeat acquisitions of rows the same
/// transaction already holds do not wait), then each blob the asset pins or has registered
/// (a wait only while another transaction deletes or rewrites it) and one blob-ref row per
/// distinct blob of the asset; one probe page (a page read and a holds read on request
/// transactions, each wait capped at their 5 s `lock_timeout`); and the
/// schedule and summary transactions (each wait capped at 5 s). Their statements are
/// indexed single-row work, so the room is for the lock waits, not for a scan. The summary
/// count's exactness does not rely on this bound: purge attempts hold the call's advisory
/// lock SHARED to their commit and summary writers count under it EXCLUSIVELY, so a walk
/// that somehow outlived any bound still cannot strand a purge outside the count (see
/// `trash_summary`).
const EMPTY_TRASH_TIME_BUDGET: Duration = Duration::from_secs(10);

/// The per-acquisition lock-wait cap one walk attempt sets on its own transaction,
/// replacing the request transaction's 5 s: a started attempt may wait on several
/// locks in canonical order, and 5 s each would let one attempt overrun the budget
/// by the sum of every wait.
const EMPTY_TRASH_ATTEMPT_LOCK_TIMEOUT: &str = "SET LOCAL lock_timeout = '2s'";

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
        PurgeOutcome::NotTrashed
        | PurgeOutcome::Gone
        | PurgeOutcome::AlreadySummarized
        | PurgeOutcome::PastDeadline => {}
    }
}

/// The pictures on the asset, whose registrations go with its row, locked in id order.
const LOCK_REGISTERED_BLOBS_SQL: &str = "SELECT id FROM blobs WHERE org_id = $1 AND id IN \
     (SELECT blob_id FROM workspace_asset_images WHERE org_id = $1 AND asset_id = $2) \
     ORDER BY id FOR KEY SHARE";

/// Purges one trashed asset inside the caller's transaction, which this never begins or
/// commits. The purge hooks lock their own rows before the org storage row and delete after
/// it and the blobs, as the canonical order and its lock rule require; a hook error is
/// `WorkspaceError::Hook`, so the caller rolls the asset back.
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
        hook.lock_before_storage(conn, org_id, asset_id, row.kind)
            .await
            .map_err(WorkspaceError::Hook)?;
    }
    let before = lock_org_storage(conn, org_id).await?;
    // Every blob wait comes before the first delete of a row that refers to a blob.
    sqlx::query(LOCK_REGISTERED_BLOBS_SQL)
        .bind(org_id)
        .bind(asset_id)
        .execute(&mut *conn)
        .await?;
    for hook in hooks.purge_hooks() {
        if let Err(err) = hook.purge_asset(conn, org_id, asset_id, row.kind).await {
            return Err(WorkspaceError::Hook(err));
        }
    }
    sqlx::query(
        "UPDATE workspace_assets SET current_file_version_id = NULL, updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
    .bind(asset_id)
    .execute(&mut *conn)
    .await?;
    let refs = asset_blob_refs(conn, org_id, asset_id).await?;
    let deltas: Vec<RefDelta> = refs
        .into_iter()
        .map(|(blob_id, size_bytes, count)| RefDelta {
            blob_id,
            size_bytes,
            live: 0,
            trashed: -count,
        })
        .collect();
    apply_ref_deltas(conn, org_id, &deltas).await?;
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

/// What ties one purge attempt to its Empty Trash call.
#[derive(Clone, Copy)]
struct WalkAttempt {
    call_id: Uuid,
    started_at_ms: Option<i64>,
    deadline: tokio::time::Instant,
}

/// One Empty Trash walk's inputs: the caller, its page cursor and attempt limit, the
/// call deadline inputs, the candidate scope read for it, and its call id.
struct TrashWalk<'a> {
    caller: &'a WorkspaceCaller,
    limit: usize,
    cursor: Option<(String, Uuid)>,
    started: tokio::time::Instant,
    budget: Duration,
    deadline: tokio::time::Instant,
    scope: &'a TrashScope,
    call_id: Uuid,
    /// The database-clock start the summary windows read from, set by the
    /// schedule transaction once it runs; `None` until then (and forever on a
    /// call that never schedules, which purged nothing).
    started_at_ms: Option<i64>,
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
            // Unreachable: a manual purge belongs to no Empty Trash call.
            PurgeOutcome::AlreadySummarized | PurgeOutcome::PastDeadline => {
                Err(WorkspaceError::Conflict("This asset is not in Trash."))
            }
        }
    }

    /// One user-initiated purge attempt: the Trash permission judged on the locked row, then
    /// the purge in the same transaction, so a right lost since the caller listed the asset
    /// still refuses here. The organization locks first, as in `purge_trashed_asset`; the
    /// permission read takes no lock on `workspace_org_storage` or any later row. An attempt
    /// carrying an Empty Trash call id takes the call's advisory lock SHARED as its first
    /// statement, before any row lock, and — still under it — purges nothing when the call's
    /// summary is already recorded: no purge of this call commits after its summary. It also
    /// checks the call's deadline under that lock. The summary job is due long after the
    /// deadline and ends for good when it counts no purge, so a first purge that starts late,
    /// after a wait or a stall, could end in no summary at all.
    async fn purge_once_for(
        &self,
        caller: &WorkspaceCaller,
        asset_id: Uuid,
        reason: PurgeReason,
        walk: Option<WalkAttempt>,
    ) -> Result<PurgeOutcome, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        if let Some(attempt) = walk {
            lock_trash_call_shared(&mut tx, attempt.call_id).await?;
            if tokio::time::Instant::now() >= attempt.deadline {
                return Ok(PurgeOutcome::PastDeadline);
            }
            if let Some(started_at_ms) = attempt.started_at_ms {
                let actor = caller.actor()?;
                if trash_summary_recorded(
                    &mut tx,
                    caller.org_id,
                    attempt.call_id,
                    started_at_ms,
                    actor.kind().as_str(),
                    actor.id().unwrap_or_else(Uuid::nil),
                )
                .await?
                {
                    return Ok(PurgeOutcome::AlreadySummarized);
                }
            }
            // One started walk attempt may wait on several locks in canonical
            // order; cap each acquisition at 2 s instead of the request
            // transaction's 5 s, so the attempt's overrun past the call
            // deadline is the number of its waits times 2 s, not times 5 s.
            sqlx::query(EMPTY_TRASH_ATTEMPT_LOCK_TIMEOUT)
                .execute(&mut *tx)
                .await?;
        }
        lock_organization_shared(&mut tx, caller.org_id).await?;
        // A row gone since the listing is Gone, not an error: Empty Trash counts it
        // nowhere, and the single purge still maps Gone to 404 not_found.
        let Some(row) =
            fetch_asset_row(&mut *tx, caller.org_id, asset_id, AssetRowLock::Update).await?
        else {
            return Ok(PurgeOutcome::Gone);
        };
        // Judged again under the row lock, as the live caller: a member demoted
        // to guest or deactivated while this attempt waited for the row is not
        // authorized through the stale member owner shortcut in may_trash_on.
        let (live, active) = self.live_caller_on(&mut tx, caller).await?;
        if !active {
            return Err(WorkspaceError::PermissionDenied);
        }
        if !self.may_trash_on(&mut tx, &live, &row).await? {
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
            walk.map(|attempt| attempt.call_id),
        )
        .await?;
        match &self.commit_seam {
            Some(seam) => seam(tx).await?,
            None => tx.commit().await?,
        }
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
    /// again after each page read and holds read, between assets, before each purge
    /// retry and between probe pages; at the deadline
    /// it stops the same way, with the partial outcome audited and `next_cursor` set to
    /// resume from — except a budget spent before the first row with no incoming cursor,
    /// which leaves `next_cursor` `None` beside `has_more` true: then `None` means start
    /// again from the top. The audit transaction always runs after the deadline: it is
    /// the record the partial outcome needs, and one attempt already in flight finishes
    /// its commit rather than being cut halfway through. The first page with a row
    /// also schedules the `workspace.trash_summary` job a few minutes out: if the
    /// connection drops after purges committed but before the summary lands (or
    /// during its COMMIT, reply lost), that job records the count from the
    /// per-asset audit rows under this call's id, exactly once — see
    /// `TrashSummaryJob`. The walk's own summary recounts those rows under the
    /// call's exclusive advisory lock and records the higher of the recount and
    /// its counter, so a purge whose COMMIT landed but whose reply was lost
    /// (retried as `Gone`, or failed at the deadline) is counted in the summary
    /// and in this response alike — and, for the deadline case, taken back out
    /// of the failed count by asset id, so it is counted once. Every purge
    /// attempt holds the same lock SHARED to its commit and purges nothing once
    /// the summary is recorded, so the count is exact however the job and the
    /// walk race; the three-minute job delay is pacing, not the guarantee.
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
        let scope = self.trash_scope(caller).await?;
        let call_id = Uuid::now_v7();
        self.empty_trash_walk(TrashWalk {
            caller,
            limit,
            cursor,
            started,
            budget,
            deadline,
            scope: &scope,
            call_id,
            started_at_ms: None,
        })
        .await
    }

    /// The walk and summary of one Empty Trash call (see
    /// [`WorkspaceService::empty_trash_within`]): every purge carries `call_id`, the
    /// summary recorded at the end carries it too, and the first page schedules the
    /// `workspace.trash_summary` job that records the same summary if this walk
    /// never lands it.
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
            scope,
            call_id,
            mut started_at_ms,
        } = walk;
        let mut outcome = EmptyTrashOutcome::default();
        let mut attempted = 0_usize;
        let mut scanned = 0_usize;
        let mut exhausted = false;
        let mut read_failed = false;
        let mut timed_out = false;
        let mut summarized_stop = false;
        let mut failed_ids: Vec<Uuid> = Vec::new();
        let mut summary_job_scheduled = false;
        'walk: loop {
            if attempted >= limit || scanned >= EMPTY_TRASH_MAX_SCANNED {
                break;
            }
            if started.elapsed() >= budget {
                timed_out = true;
                break;
            }
            let page = match self.trash_page(caller, scope, cursor.as_ref()).await {
                Ok(page) => page,
                Err(err) if outcome.purged_count > 0 => {
                    log_read_failure(caller.org_id, "trash_page", &err);
                    read_failed = true;
                    break;
                }
                Err(err) => return Err(err),
            };
            // Checked again after the page read, before scheduling and before
            // the first purge of the page: a read that itself crossed the
            // deadline (a lock wait on the assets table) starts neither.
            if started.elapsed() >= budget {
                timed_out = true;
                break;
            }
            if !page.is_empty() && !summary_job_scheduled {
                started_at_ms = Some(self.schedule_trash_summary_job(caller, call_id).await?);
                summary_job_scheduled = true;
            }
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
            // And again after the holds read, before the first purge of the
            // page: the per-asset check below then only guards later rows.
            if started.elapsed() >= budget {
                timed_out = true;
                break;
            }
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
                let previous_cursor = cursor.clone();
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
                            Some(WalkAttempt {
                                call_id,
                                started_at_ms,
                                deadline,
                            }),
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
                            // The job recorded this call's summary first: purge
                            // nothing more for this call, and resume from the
                            // row this attempt did not purge.
                            PurgeOutcome::AlreadySummarized => {
                                cursor = previous_cursor;
                                summarized_stop = true;
                                break 'walk;
                            }
                            PurgeOutcome::PastDeadline => {
                                cursor = previous_cursor;
                                timed_out = true;
                                break 'walk;
                            }
                        }
                    }
                    Err(WorkspaceError::PermissionDenied) => {
                        outcome.skipped_refused_count += 1;
                    }
                    Err(err) => {
                        attempted += 1;
                        outcome.failed_count += 1;
                        failed_ids.push(asset_id);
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
        if summarized_stop || read_failed || timed_out {
            outcome.has_more = true;
        } else if !exhausted {
            match self
                .trash_has_more(caller, scope, cursor.as_ref(), deadline)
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
        // A call that never scheduled purged nothing, so its window start is
        // only the summary transaction's own database time; a scheduled call
        // reads its purges from the schedule transaction's start.
        let started_at_ms = match started_at_ms {
            Some(started_at_ms) => started_at_ms,
            None => database_now_ms(&mut tx).await?,
        };
        let mut event = AuditEvent {
            org_id: Some(caller.org_id),
            actor: caller.actor()?,
            request_id: caller.request_id.clone(),
            action: "workspace.trash_emptied".to_owned(),
            object_type: Some("workspace_trash".to_owned()),
            object_id: Some(caller.org_id),
            outcome: Outcome::Succeeded,
            metadata: json!({
                "purgedCount": outcome.purged_count,
                "skippedHeldCount": outcome.skipped_held_count,
                "skippedRefusedCount": outcome.skipped_refused_count,
                "failedCount": outcome.failed_count,
                "hasMore": outcome.has_more,
                "emptyTrashCallId": call_id,
            }),
        };
        // The recount inside corrects the counter for a purge whose COMMIT
        // landed but whose reply was lost (retried here as `Gone`), and takes
        // such a purge back out of the failed count when no retry ran; the
        // response reports the same corrected numbers.
        let (effective_purged, effective_failed) = record_walk_summary(
            &mut tx,
            caller.org_id,
            call_id,
            started_at_ms,
            &failed_ids,
            &mut event,
        )
        .await?;
        tx.commit().await?;
        outcome.purged_count = usize::try_from(effective_purged).unwrap_or(usize::MAX);
        outcome.failed_count = usize::try_from(effective_failed).unwrap_or(usize::MAX);
        Ok(outcome)
    }

    /// Schedules this call's summary job in its own short transaction, before any
    /// purge of the call: if this transaction cannot commit, the call fails with
    /// nothing purged and the client retries; once it commits, the summary is owed
    /// by the job however the walk ends (future dropped, connection cut, COMMIT
    /// reply lost). No dedupe key: each call schedules exactly one row, and a
    /// duplicate schedule would still be harmless because the writers recheck.
    /// Both the payload's `startedAtMs` and the job's `run_at` come from the
    /// database clock read in this transaction, because the job compares them
    /// with database timestamps; the returned start is the walk's summary
    /// window. Reads above this transaction (the page, the managed Spaces)
    /// precede it, as the job's window opens here, before the first purge.
    async fn schedule_trash_summary_job(
        &self,
        caller: &WorkspaceCaller,
        call_id: Uuid,
    ) -> Result<i64, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let started_at_ms = database_now_ms(&mut tx).await?;
        schedule_job(
            &mut tx,
            &NewScheduledJob {
                id: Uuid::now_v7(),
                org_id: caller.org_id,
                kind: EMPTY_TRASH_SUMMARY_JOB_KIND.to_owned(),
                run_at_ms: started_at_ms.saturating_add(TRASH_SUMMARY_JOB_DELAY_MS),
                payload: json!({
                    "callId": call_id,
                    "actorType": if caller.is_guest() { "guest" } else { "user" },
                    "actorId": caller.user_id,
                    "requestId": caller.request_id.as_ref().map(RequestId::as_str),
                    "startedAtMs": started_at_ms,
                }),
                dedupe_key: None,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(started_at_ms)
    }

    /// The caller's candidate scope (managed Spaces, plus a guest's viewable Spaces
    /// and principals), read in its own committed transaction, so `empty_trash`
    /// itself opens no transaction before the walk.
    async fn trash_scope(&self, caller: &WorkspaceCaller) -> Result<TrashScope, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let access = AccessContext::load(&mut tx, &ctx).await?;
        let scope = TrashScope::from_access(caller.is_guest(), &access);
        tx.commit().await?;
        Ok(scope)
    }

    /// One keyset page of the caller's Trash candidates, newest `trashed_at` first, as
    /// `(id, trashed_at)` pairs: the same set and order the Trash view lists.
    async fn trash_page(
        &self,
        caller: &WorkspaceCaller,
        scope: &TrashScope,
        cursor: Option<&(String, Uuid)>,
    ) -> Result<Vec<(Uuid, String)>, WorkspaceError> {
        let (after_at, after_id) = match cursor {
            Some((at, id)) => (at.clone(), *id),
            None => ("+infinity".to_owned(), Uuid::nil()),
        };
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let limit = i64::try_from(EMPTY_TRASH_PAGE).unwrap_or(i64::MAX);
        // A guest's page carries the standing filter, so a revoked guest's Space copy
        // is never fetched, examined or counted; the locked-row re-judgment in
        // `purge_once_for` still guards a right lost mid-walk.
        let query = if scope.guest_page() {
            sqlx::query_as::<_, (Uuid, String)>(EMPTY_TRASH_GUEST_PAGE_SQL)
                .bind(caller.org_id)
                .bind(caller.user_id)
                .bind(after_at)
                .bind(after_id)
                .bind(limit)
                .bind(&scope.guest_viewable)
                .bind(&scope.guest_types)
                .bind(&scope.guest_ids)
        } else if scope.manageable.is_empty() {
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
                .bind(&scope.manageable)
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
        scope: &TrashScope,
        cursor: Option<&(String, Uuid)>,
        deadline: tokio::time::Instant,
    ) -> Result<bool, WorkspaceError> {
        let mut cursor = cursor.cloned();
        let mut probed = 0_usize;
        loop {
            if probed >= EMPTY_TRASH_MAX_SCANNED || tokio::time::Instant::now() >= deadline {
                return Ok(true);
            }
            let page = self.trash_page(caller, scope, cursor.as_ref()).await?;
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
