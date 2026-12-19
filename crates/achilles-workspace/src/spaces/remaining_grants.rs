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

/// Grants one remove-all call examines at most; the caller continues from the returned
/// cursor. One transaction per grant, so no call locks a whole Space.
pub(crate) const REMOVE_ALL_BATCH: i64 = 200;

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

fn decode_after(cursor: Option<&str>) -> Result<Option<(String, Uuid, Uuid)>, WorkspaceError> {
    match cursor {
        None => Ok(None),
        Some(raw) => {
            let page: PageCursor<Vec<String>> = decode(raw)?;
            let [title, asset_id] = page.k.as_slice() else {
                return Err(invalid_cursor());
            };
            let asset_id = Uuid::parse_str(asset_id).map_err(|_| invalid_cursor())?;
            Ok(Some((title.clone(), asset_id, page.id)))
        }
    }
}

fn encode_after(title: &str, asset_id: Uuid, grant_id: Uuid) -> Result<String, WorkspaceError> {
    encode(&PageCursor {
        v: CURSOR_VERSION,
        k: vec![title.to_owned(), asset_id.to_string()],
        id: grant_id,
    })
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
        self.require_space_manager(caller, space_id).await?;
        let limit = parse_limit(limit)?;
        let after = decode_after(cursor)?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let access = AccessContext::load_from_pool(&self.pool, &ctx).await?;
        let fetch = limit.saturating_add(1);
        let rows = self
            .scan_remaining(caller.org_id, space_id, user_id, &after, fetch)
            .await?;
        let page_len = usize::try_from(limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > page_len;
        let examined = rows.get(..rows.len().min(page_len)).unwrap_or(&[]);
        let mut data = Vec::with_capacity(examined.len());
        for row in examined {
            if !Self::may_remove(&access, caller, space_id, row) {
                continue;
            }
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
        let next_cursor = match (has_more, examined.last()) {
            (true, Some(last)) => Some(encode_after(&last.2, last.1, last.0)?),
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
        self.require_space_manager(caller, space_id).await?;
        let after = decode_after(cursor)?;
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
        for row in &examined {
            if self
                .remove_one_remaining(caller, space_id, user_id, row.1, row.0)
                .await?
            {
                removed_count += 1;
            }
        }
        if removed_count > 0 {
            self.wake_outbox();
        }
        let next_cursor = match (has_more, examined.last()) {
            (true, Some(last)) => Some(encode_after(&last.2, last.1, last.0)?),
            _ => None,
        };
        Ok(RemoveAllOutcome {
            removed_count,
            next_cursor,
        })
    }

    /// One grant through the single-removal path, retried once when the failure is one a
    /// fresh transaction clears (`achilles_db`'s classification): a lost COMMIT retries
    /// into a grant that is already gone and removes nothing twice.
    async fn remove_one_remaining(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        asset_id: Uuid,
        grant_id: Uuid,
    ) -> Result<bool, WorkspaceError> {
        let mut attempt = 0;
        loop {
            match self
                .remove_one_once(caller, space_id, user_id, asset_id, grant_id)
                .await
            {
                Ok(done) => return Ok(done),
                Err(err) => {
                    let retryable = matches!(&err, WorkspaceError::Database(cause) if achilles_db::is_retryable_error(cause));
                    if attempt == 0 && retryable {
                        attempt += 1;
                        continue;
                    }
                    return Err(err);
                }
            }
        }
    }

    /// Locks the asset live first (the order every asset mutation takes, before any Space
    /// row), re-reads the grant under the lock, and removes it with its tuples and audit
    /// row when this caller may remove it and the asset is still in this Space.
    async fn remove_one_once(
        &self,
        caller: &WorkspaceCaller,
        space_id: Uuid,
        user_id: Uuid,
        asset_id: Uuid,
        grant_id: Uuid,
    ) -> Result<bool, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let row = match lock_live_asset(&mut tx, caller.org_id, asset_id).await {
            Ok(row) => row,
            Err(WorkspaceError::AssetTrashed | WorkspaceError::NotFound) => return Ok(false),
            Err(err) => return Err(err),
        };
        if row.space_id != Some(space_id) {
            return Ok(false);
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
            return Ok(false);
        };
        if stored_id != user_id {
            return Ok(false);
        }
        let subject = match stored_type.as_str() {
            "user" => GrantSubject::User(stored_id),
            "guest" => GrantSubject::Guest(stored_id),
            "group" => GrantSubject::Group(stored_id),
            "team" => GrantSubject::Team(stored_id),
            _ => return Err(stored_value()),
        };
        let is_own = stored_type == "user" && stored_id == caller.user_id;
        let view = load_view(&mut tx, &ctx, &row).await?;
        if !view.access.can_share && !is_own {
            return Ok(false);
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
        tx.commit().await?;
        Ok(true)
    }
}
