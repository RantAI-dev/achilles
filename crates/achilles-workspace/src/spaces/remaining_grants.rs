//! A removed member's remaining direct grants (W4-23): the Space manager's cursor list of
//! one person's direct grants on the Space's live assets, and the bounded remove-all that
//! deletes each through the single-removal path.
//!
//! The gate is the member-management check (`set_space_member`'s): a viewer is refused
//! `403 permission_denied`, anyone who cannot view the Space gets the same `404` as every
//! other Space read. Each listed or removed grant also passes the rule `delete_grant`
//! applies today (`canShare`, or the caller's own user grant). Under today's `canShare` a
//! Space manager shares every asset of the Space, so that second filter hides nothing for
//! a caller who passed the gate; a grant it would hide is dropped silently, never counted,
//! because a count could name a file the caller may not share.

use std::time::Duration;

use achilles_contacts::Page;
use serde_json::json;
use uuid::Uuid;

use super::parse_limit;
use crate::WorkspaceService;
use crate::assets::AssetRow;
use crate::assets::grants::{AssetRole, GrantSubject, set_principal_role};
use crate::assets::row::lock_live_asset;
use crate::assets::view::{AccessContext, load_view};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, PageCursor, decode, encode};
use crate::storage::{IsRetryable as _, retry_once_before, retry_retryable_within};

/// Grants one remove-all call examines at most; the caller continues from the returned
/// cursor. One transaction per grant, so no call locks a whole Space.
pub(crate) const REMOVE_ALL_BATCH: i64 = 200;

/// The one time budget of a remove-all call, checked between grants: each grant may wait
/// out a 5 s lock timeout, so the batch bound alone could hold one request for minutes.
/// When the budget is spent the call stops and returns the cursor to continue from, and
/// no retry starts after it.
const REMOVE_ALL_BUDGET: Duration = Duration::from_secs(10);

/// What one single-removal attempt did with its grant.
enum OneOutcome {
    Removed,
    Skipped,
    /// The COMMIT failed and no later read could say whether it landed. Never retried: a
    /// retry that finds the grant gone could not tell whose removal that was.
    Unknown(WorkspaceError),
}

/// One direct grant of the listed person on one live asset of the Space.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemainingDirectGrant {
    pub grant_id: Uuid,
    pub asset_id: Uuid,
    pub asset_title: String,
    pub role: AssetRole,
    pub granted_by: Option<Uuid>,
    pub created_at: String,
}

/// What one remove-all call did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoveAllOutcome {
    pub removed_count: i64,
    pub next_cursor: Option<String>,
}

type ScanRow = (
    Uuid,
    Uuid,
    String,
    String,
    Option<Uuid>,
    String,
    String,
    Uuid,
    Uuid,
);

const SCAN_SQL: &str = "SELECT g.id, g.asset_id, a.title, g.role, g.granted_by, \
    to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
    g.subject_type, a.owner_id, g.subject_id \
    FROM workspace_asset_grants g \
    JOIN workspace_assets a ON a.org_id = g.org_id AND a.id = g.asset_id \
    WHERE g.org_id = $1 AND a.space_id = $2 AND a.trashed_at IS NULL \
      AND g.subject_id = $3 AND g.subject_type IN ('user', 'guest') \
      AND ($4::text IS NULL OR (a.title, a.id, g.id) > ($4::text, $5::uuid, $6::uuid)) \
    ORDER BY a.title ASC, a.id ASC, g.id ASC LIMIT $7";

fn invalid_cursor() -> WorkspaceError {
    WorkspaceError::field("/cursor", "invalid", "Cursor is invalid.")
}

/// The cursor key: the last examined row's sort key plus the Space and person it was
/// minted for. A cursor replayed under another Space or person is refused on `/cursor`
/// instead of silently skipping the grants between the two scopes.
type AfterKey = (String, Uuid, Uuid);

fn decode_after(
    cursor: Option<&str>,
    space_id: Uuid,
    user_id: Uuid,
) -> Result<Option<AfterKey>, WorkspaceError> {
    match cursor {
        None => Ok(None),
        Some(raw) => {
            let page: PageCursor<Vec<String>> = decode(raw)?;
            let [title, asset_id, minted_space, minted_user] = page.k.as_slice() else {
                return Err(invalid_cursor());
            };
            let asset_id = Uuid::parse_str(asset_id).map_err(|_| invalid_cursor())?;
            if minted_space != &space_id.to_string() || minted_user != &user_id.to_string() {
                return Err(invalid_cursor());
            }
            Ok(Some((title.clone(), asset_id, page.id)))
        }
    }
}

fn encode_after(key: &AfterKey, space_id: Uuid, user_id: Uuid) -> Result<String, WorkspaceError> {
    encode(&PageCursor {
        v: CURSOR_VERSION,
        k: vec![
            key.0.clone(),
            key.1.to_string(),
            space_id.to_string(),
            user_id.to_string(),
        ],
        id: key.2,
    })
}

fn row_key(row: &ScanRow) -> AfterKey {
    (row.2.clone(), row.1, row.0)
}

fn stored_value() -> WorkspaceError {
    WorkspaceError::Database(sqlx::Error::Protocol(
        "unknown remaining grant role".to_string(),
    ))
}

impl WorkspaceService {
    /// The member-management gate both operations share: `404` without view, `403` without
    /// manage, exactly as `set_space_member` answers.
    async fn require_space_manager(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
    ) -> Result<(), WorkspaceError> {
        if !self.check_space(caller, space_id, "viewer").await? {
            return Err(WorkspaceError::NotFound);
        }
        if !self.check_space(caller, space_id, "manager").await? {
            return Err(WorkspaceError::PermissionDenied);
        }
        Ok(())
    }

    async fn scan_remaining(
        &self,
        org_id: Uuid,
        space_id: Uuid,
        user_id: Uuid,
        after: &Option<(String, Uuid, Uuid)>,
        fetch: i64,
    ) -> Result<Vec<ScanRow>, WorkspaceError> {
        let (title, asset_id, grant_id) = match after {
            Some((title, asset_id, grant_id)) => {
                (Some(title.as_str()), Some(*asset_id), Some(*grant_id))
            }
            None => (None, None, None),
        };
        let rows: Vec<ScanRow> = sqlx::query_as(SCAN_SQL)
            .bind(org_id)
            .bind(space_id)
            .bind(user_id)
            .bind(title)
            .bind(asset_id)
            .bind(grant_id)
            .bind(fetch)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows)
    }

    /// Whether `caller` may remove this scanned grant today: `canShare` on its asset, or
    /// the grant is the caller's own user grant (the `delete_grant` rule). Only the owner
    /// and Space ids decide `canShare`, so the row is built from the scan alone.
    fn may_remove(
        access: &AccessContext,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        row: &ScanRow,
    ) -> bool {
        if row.6 == "user" && row.8 == caller.user_id {
            return true;
        }
        let asset = AssetRow {
            id: row.1,
            org_id: caller.org_id,
            kind: achilles_core::asset_kind::AssetKind::Doc,
            title: row.2.clone(),
            owner_id: row.7,
            owner_display_name: String::new(),
            space_id: Some(space_id),
            space_name: None,
            trashed_at: None,
            purge_at: None,
            created_at: String::new(),
            updated_at: String::new(),
            ai_excluded: false,
        };
        access.can_share(&asset)
    }

    /// One cursor page of `user_id`'s direct grants on the Space's live assets, by asset
    /// title. The caller must manage the Space's members; inside the page only grants the
    /// caller may remove today appear.
    pub async fn list_remaining_direct_grants(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Page<RemainingDirectGrant>, WorkspaceError> {
        // The gate and the filter read the one AccessContext: judged from two reads, a
        // caller who lost the Space between them got an empty page whose cursor named a
        // grant the filtering context could not see.
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let access = AccessContext::load_from_pool(&self.pool, &ctx).await?;
        if !access.viewer_space_ids.contains(&space_id) {
            return Err(WorkspaceError::NotFound);
        }
        if !access.manager_space_ids.contains(&space_id) {
            return Err(WorkspaceError::PermissionDenied);
        }
        let limit = parse_limit(limit)?;
        let mut after = decode_after(cursor, space_id, user_id)?;
        let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
        let mut data = Vec::with_capacity(page_len.min(100));
        let mut last_visible: Option<AfterKey> = None;
        let mut has_more = false;
        while data.len() < page_len {
            let remaining = page_len - data.len();
            let rows = self
                .scan_remaining(
                    caller.org_id,
                    space_id,
                    user_id,
                    &after,
                    i64::try_from(remaining)
                        .unwrap_or(i64::MAX)
                        .saturating_add(1),
                )
                .await?;
            if rows.is_empty() {
                break;
            }
            // One row past this batch's share says whether anything follows it.
            let batch_has_more = rows.len() > remaining;
            for row in rows.iter().take(remaining) {
                after = Some(row_key(row));
                if !Self::may_remove(&access, caller, space_id, row) {
                    continue;
                }
                last_visible = Some(row_key(row));
                let role = AssetRole::parse(&row.3).ok_or_else(stored_value)?;
                data.push(RemainingDirectGrant {
                    grant_id: row.0,
                    asset_id: row.1,
                    asset_title: row.2.clone(),
                    role,
                    granted_by: row.4,
                    created_at: row.5.clone(),
                });
            }
            if !batch_has_more {
                break;
            }
            if data.len() >= page_len {
                has_more = true;
                break;
            }
            // Filtered rows spent the batch: scan on from the last examined row. The
            // cursor below anchors at the last visible row, never at a filtered one.
        }
        let next_cursor = match (has_more, &last_visible) {
            (true, Some(last)) => Some(encode_after(last, space_id, user_id)?),
            _ => None,
        };
        Ok(Page { data, next_cursor })
    }

    /// Removes up to [`REMOVE_ALL_BATCH`] of `user_id`'s direct grants on the Space's
    /// assets, each in its own transaction through the single-removal path, and returns
    /// the cursor to continue from. Grants the scan cannot take now (trashed, moved out,
    /// already removed, not removable by this caller) are passed over; a `nextCursor` of
    /// `None` ends the walk at the rows this call examined, so a caller that must also
    /// catch grants made meanwhile lists again after it.
    pub async fn remove_all_remaining_direct_grants(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        cursor: Option<&str>,
    ) -> Result<RemoveAllOutcome, WorkspaceError> {
        let deadline = tokio::time::Instant::now() + REMOVE_ALL_BUDGET;
        self.require_space_manager(caller, space_id).await?;
        let after = decode_after(cursor, space_id, user_id)?;
        let rows = self
            .scan_remaining(
                caller.org_id,
                space_id,
                user_id,
                &after,
                REMOVE_ALL_BATCH.saturating_add(1),
            )
            .await?;
        let batch = usize::try_from(REMOVE_ALL_BATCH).unwrap_or(usize::MAX);
        let has_more = rows.len() > batch;
        let examined: Vec<ScanRow> = rows.into_iter().take(batch).collect();
        let mut removed_count: i64 = 0;
        let mut completed_index: Option<usize> = None;
        let mut stopped_early = false;
        let mut failure: Option<WorkspaceError> = None;
        let mut may_have_committed = false;
        for (index, row) in examined.iter().enumerate() {
            if tokio::time::Instant::now() >= deadline {
                stopped_early = true;
                break;
            }
            match self
                .remove_one_remaining(caller, space_id, user_id, row.1, row.0, deadline)
                .await
            {
                Ok(OneOutcome::Removed) => {
                    removed_count += 1;
                    completed_index = Some(index);
                }
                Ok(OneOutcome::Skipped) => completed_index = Some(index),
                Ok(OneOutcome::Unknown(err)) => {
                    // No count can be given for this grant, so the call fails, also past
                    // the deadline, and the caller lists again.
                    may_have_committed = true;
                    failure = Some(err);
                    break;
                }
                Err(err) => {
                    // A retryable failure past the deadline is the spent budget, not a
                    // failed call: stop here and let the cursor continue from the last
                    // grant this call completed. Anything else fails the call.
                    if err.is_retryable() && tokio::time::Instant::now() >= deadline {
                        stopped_early = true;
                    } else {
                        failure = Some(err);
                    }
                    break;
                }
            }
        }
        // Grants this call already committed have revoke frames queued; wake for them on
        // the error path too, or they wait for the dispatcher's poll.
        if removed_count > 0 || may_have_committed {
            self.wake_outbox();
        }
        if let Some(err) = failure {
            return Err(err);
        }
        let more_to_do = has_more
            || (stopped_early
                && completed_index
                    .map_or(!examined.is_empty(), |index| index + 1 < examined.len()));
        let next_cursor = if !more_to_do {
            None
        } else if let Some(last) = completed_index.and_then(|index| examined.get(index)) {
            Some(encode_after(&row_key(last), space_id, user_id)?)
        } else if let Some(key) = &after {
            Some(encode_after(key, space_id, user_id)?)
        } else {
            // Nothing completed and no incoming cursor: resume from the first grant.
            Some(encode_after(
                &(String::new(), Uuid::nil(), Uuid::nil()),
                space_id,
                user_id,
            )?)
        };
        Ok(RemoveAllOutcome {
            removed_count,
            next_cursor,
        })
    }

    /// One grant through the single-removal path, retried once through the shared retry
    /// helper when the failure is one a fresh transaction clears and the call's deadline
    /// has not passed ([`crate::storage::retry::retry_once_before`], whose classification
    /// covers database, tuple, and audit failures alike). A failed COMMIT is settled by
    /// [`Self::grant_gone_after_commit`] inside the attempt, so a commit that landed
    /// counts as removed even when no retry is left to notice.
    async fn remove_one_remaining(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        asset_id: Uuid,
        grant_id: Uuid,
        deadline: tokio::time::Instant,
    ) -> Result<OneOutcome, WorkspaceError> {
        retry_once_before(deadline, || async move {
            self.remove_one_once(caller, space_id, user_id, asset_id, grant_id, deadline)
                .await
        })
        .await
    }

    /// Whether `grant_id` is gone, read after waiting for the asset row's lock: a COMMIT
    /// whose reply was lost may still be finishing on the server, and the lock wait (the
    /// request transaction's 5 s `lock_timeout` bounds it) is what lets that commit land
    /// before the grant row is asked about. One short read, taken whatever the asset's
    /// Space or Trash state is now; the caller runs it after every failed COMMIT, also
    /// past the call's deadline, because no retry remains then to settle the outcome. Only a
    /// second read is bound by the deadline.
    async fn grant_gone_after_commit(
        &self,
        org_id: Uuid,
        asset_id: Uuid,
        grant_id: Uuid,
    ) -> Result<bool, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        sqlx::query("SELECT 1 FROM workspace_assets WHERE org_id = $1 AND id = $2 FOR UPDATE")
            .bind(org_id)
            .bind(asset_id)
            .fetch_optional(&mut *tx)
            .await?;
        let gone: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS (SELECT 1 FROM workspace_asset_grants \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3)",
        )
        .bind(org_id)
        .bind(asset_id)
        .bind(grant_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(gone)
    }

    /// Locks the asset live first (the order every asset mutation takes, before any Space
    /// row), re-reads the manager gate on this transaction, then re-reads the grant under
    /// the lock and removes it with its tuples and audit row when this caller may remove
    /// it and the asset is still in this Space. The gate re-read stops the batch when the
    /// caller stopped managing the Space after the call's first check: the error answers
    /// exactly as the opening check did, and grants committed earlier still wake the
    /// outbox in the caller.
    async fn remove_one_once(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        asset_id: Uuid,
        grant_id: Uuid,
        deadline: tokio::time::Instant,
    ) -> Result<OneOutcome, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = match lock_live_asset(&mut tx, caller.org_id, asset_id).await {
            Ok(row) => row,
            Err(WorkspaceError::AssetTrashed | WorkspaceError::NotFound) => {
                return Ok(OneOutcome::Skipped);
            }
            Err(err) => return Err(err),
        };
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
        if row.space_id != Some(space_id) {
            return Ok(OneOutcome::Skipped);
        }
        let stored: Option<(String, Uuid, String)> = sqlx::query_as(
            "SELECT subject_type, subject_id, role FROM workspace_asset_grants \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3",
        )
        .bind(caller.org_id)
        .bind(asset_id)
        .bind(grant_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((stored_type, stored_id, stored_role)) = stored else {
            return Ok(OneOutcome::Skipped);
        };
        if stored_id != user_id {
            return Ok(OneOutcome::Skipped);
        }
        let subject = match stored_type.as_str() {
            "user" => GrantSubject::User(stored_id),
            "guest" => GrantSubject::Guest(stored_id),
            "group" => GrantSubject::Group(stored_id),
            "team" => GrantSubject::Team(stored_id),
            "conversation" => GrantSubject::Conversation(stored_id),
            _ => return Err(stored_value()),
        };
        let is_own = stored_type == "user" && stored_id == caller.user_id;
        let view = load_view(&mut tx, &ctx, &row).await?;
        if !view.access.can_share && !is_own {
            return Ok(OneOutcome::Skipped);
        }
        set_principal_role(&mut tx, &ctx, asset_id, subject, None).await?;
        caller
            .audit(
                &mut tx,
                "workspace.asset_unshared",
                "asset",
                asset_id,
                json!({
                    "grantId": grant_id,
                    "subjectType": stored_type,
                    "subjectId": stored_id,
                    "role": stored_role,
                }),
            )
            .await?;
        let commit_result = match &self.commit_seam {
            Some(seam) => seam(tx).await,
            None => tx.commit().await,
        };
        match commit_result {
            Ok(()) => Ok(OneOutcome::Removed),
            Err(err) => {
                // The commit may have landed with only its reply lost. Settle before
                // any retry or stop rule sees the error: gone counts as removed, still
                // there returns the commit error to the normal retry/stop handling. The
                // read itself is retried until the deadline, because what cut the COMMIT
                // may cut it too.
                match retry_retryable_within(
                    || self.grant_gone_after_commit(caller.org_id, asset_id, grant_id),
                    deadline,
                )
                .await
                {
                    Ok(true) => Ok(OneOutcome::Removed),
                    Ok(false) => Err(err.into()),
                    Err(read_error) => {
                        tracing::warn!(%asset_id, %grant_id, error = %read_error,
                            "outcome of a direct grant removal is unknown");
                        Ok(OneOutcome::Unknown(err.into()))
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use achilles_audit::AuditError;
    use achilles_core::error::RetryClass;
    use achilles_perm::PermError;

    use crate::error::WorkspaceError;
    use crate::storage::IsRetryable as _;

    #[test]
    fn tuple_and_audit_storage_failures_share_the_retry_classification() {
        let storage = |retry: RetryClass| {
            WorkspaceError::Perm(PermError::Storage {
                cause: "deadlock detected".to_owned(),
                retry,
            })
        };
        assert!(storage(RetryClass::Retryable).is_retryable());
        assert!(!storage(RetryClass::Refused).is_retryable());
        let audited = WorkspaceError::Audit(AuditError::Storage {
            cause: "connection reset".to_owned(),
            retry: RetryClass::Retryable,
        });
        assert!(audited.is_retryable());
        assert!(!WorkspaceError::PermissionDenied.is_retryable());
    }
}
