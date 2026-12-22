//! The two ways a share link opens (W4-2b, PR C, decision 7): by the raw token once, and by the
//! link id on later calls. The first open writes the caller's use row; nothing else is written.
//!
//! Decision 8: a link raises only the role. The `can*` flags stay the caller's own, so opening a
//! link never grants rename, move, share or duplicate.
//!
//! Lock order, shared with every writer of a link: the asset row first, then the link row. An open
//! takes only the link row `FOR SHARE` and reads the asset without a lock, so it never waits on a
//! change that holds the asset.

use sqlx::PgConnection;
use uuid::Uuid;

use super::LinkAudience;
use super::read::{self, StoredLink};
use super::standing::creator_standing;
use crate::WorkspaceService;
use crate::assets::AssetView;
use crate::assets::grants::AssetRole;
use crate::assets::row::{AssetRowLock, fetch_asset_row};
use crate::assets::view::{AssetAccessRole, load_view};
use crate::caller::{WorkspaceCaller, WorkspaceContext};
use crate::error::WorkspaceError;

/// What an open of a link answers: the link's asset, role and expiry, for the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkAccess {
    pub link_id: Uuid,
    pub asset_id: Uuid,
    pub role: AssetRole,
    /// An RFC 3339 instant in UTC, or `None` for a link without an expiry.
    pub expires_at: Option<String>,
}

/// The asset view and the link an open answers with.
#[derive(Clone, Debug)]
pub struct OpenedShareLink {
    /// `access.role` is the higher of the caller's own role and the link's; the `can*` flags are
    /// the caller's own.
    pub asset: AssetView,
    pub link: LinkAccess,
}

/// Opens a link by its raw token, in the caller's transaction, and records the caller's use row.
/// Every check of decision 7 and 9 runs here; the link is read `FOR SHARE`.
pub async fn link_access(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    token: &str,
) -> Result<LinkAccess, WorkspaceError> {
    let token_hash = achilles_auth::token::stored_hash(token);
    let link = read::by_token_hash_shared(conn, ctx.caller.org_id, &token_hash)
        .await?
        .ok_or(WorkspaceError::NotFound)?;
    let access = admit(conn, ctx, &link).await?;
    record_use(conn, ctx.caller.org_id, link.id, ctx.caller.user_id).await?;
    Ok(access)
}

/// Opens a link by its id for a caller who opened it before. It accepts only when a use row exists
/// for (link, caller) and the link still passes every check of [`link_access`].
pub async fn link_access_by_id(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    link_id: Uuid,
) -> Result<LinkAccess, WorkspaceError> {
    // The use row first, without touching the link row: a caller with none gets the same 404
    // as an unknown id, at once, and never waits on a writer holding the link lock.
    if !read::has_use(conn, ctx.caller.org_id, link_id, ctx.caller.user_id).await? {
        return Err(WorkspaceError::NotFound);
    }
    let link = read::by_id_shared(conn, ctx.caller.org_id, link_id)
        .await?
        .ok_or(WorkspaceError::NotFound)?;
    admit(conn, ctx, &link).await
}

/// The checks an open makes, in order. A guest never opens a members link. A revoked or expired
/// link answers so. A trashed or gone asset is `NotFound`. A creator who no longer qualifies (decision
/// 9) answers as revoked.
async fn admit(
    conn: &mut PgConnection,
    ctx: &WorkspaceContext<'_>,
    link: &StoredLink,
) -> Result<LinkAccess, WorkspaceError> {
    if ctx.caller.is_guest() && link.audience == LinkAudience::Members {
        return Err(WorkspaceError::NotFound);
    }
    if link.revoked {
        return Err(WorkspaceError::ShareLinkRevoked);
    }
    if link.expired {
        return Err(WorkspaceError::ShareLinkExpired);
    }
    let asset = fetch_asset_row(
        &mut *conn,
        ctx.caller.org_id,
        link.asset_id,
        AssetRowLock::None,
    )
    .await?
    .filter(|row| row.trashed_at.is_none())
    .ok_or(WorkspaceError::NotFound)?;
    let standing = creator_standing(conn, ctx, link.created_by, &asset).await?;
    if !standing.is_some_and(|s| s.qualifies_for(link.role)) {
        return Err(WorkspaceError::ShareLinkRevoked);
    }
    Ok(LinkAccess {
        link_id: link.id,
        asset_id: link.asset_id,
        role: link.role,
        expires_at: link.expires_at.clone(),
    })
}

/// Records the first open and moves `last_used_at` on every later one, in the open's transaction.
/// The update keeps the later of the stored instant and this transaction's `now()`: a
/// transaction that began before the row was first written would otherwise move
/// `last_used_at` before `first_used_at`, which the order check refuses.
/// `org_id` is the link's org, which the caller shares with the link.
async fn record_use(
    conn: &mut PgConnection,
    org_id: Uuid,
    link_id: Uuid,
    user_id: Uuid,
) -> Result<(), WorkspaceError> {
    sqlx::query(
        "INSERT INTO workspace_share_link_uses \
         (org_id, link_id, user_id, first_used_at, last_used_at, created_at, updated_at) \
         VALUES ($1, $2, $3, now(), now(), now(), now()) \
         ON CONFLICT (link_id, user_id) \
         DO UPDATE SET last_used_at = GREATEST(workspace_share_link_uses.last_used_at, now()), \
         updated_at = now()",
    )
    .bind(org_id)
    .bind(link_id)
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The caller's own role raised to the link's role, never lowered; an owner stays an owner.
fn raise_role(own: AssetAccessRole, link: AssetRole) -> AssetAccessRole {
    let link_role = match link {
        AssetRole::Viewer => AssetAccessRole::Viewer,
        AssetRole::Commenter => AssetAccessRole::Commenter,
        AssetRole::Editor => AssetAccessRole::Editor,
    };
    if own.rank() >= link_role.rank() {
        own
    } else {
        link_role
    }
}

impl WorkspaceService {
    /// `POST /v1/workspace/share-links/open`: opens a link by its token for a signed-in caller.
    /// The answer is the asset as the caller sees it, with the link's role applied.
    pub async fn open_share_link(
        &self,
        caller: &WorkspaceCaller,
        token: &str,
    ) -> Result<OpenedShareLink, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let link = link_access(&mut tx, &ctx, token).await?;
        self.finish_open(tx, &ctx, link).await
    }

    /// Opens a link by its id for a caller who opened it by token before: the same checks as
    /// [`Self::open_share_link`], with the use-row requirement instead of the token (W4-35 review:
    /// an open tab asks again by id when its end date arrives, and stays if the link now lives).
    pub async fn open_share_link_by_id(
        &self,
        caller: &WorkspaceCaller,
        link_id: Uuid,
    ) -> Result<OpenedShareLink, WorkspaceError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        let ctx = WorkspaceContext::new(caller, self.perm.as_ref(), &self.hooks);
        let link = link_access_by_id(&mut tx, &ctx, link_id).await?;
        self.finish_open(tx, &ctx, link).await
    }

    async fn finish_open(
        &self,
        mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
        ctx: &WorkspaceContext<'_>,
        link: LinkAccess,
    ) -> Result<OpenedShareLink, WorkspaceError> {
        let row = fetch_asset_row(
            &mut *tx,
            ctx.caller.org_id,
            link.asset_id,
            AssetRowLock::None,
        )
        .await?
        .ok_or(WorkspaceError::NotFound)?;
        let mut asset = load_view(&mut tx, ctx, &row).await?;
        asset.access.role = raise_role(asset.access.role, link.role);
        tx.commit().await?;
        Ok(OpenedShareLink { asset, link })
    }
}
