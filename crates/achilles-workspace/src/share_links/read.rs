//! Reads of share links: one link by token hash or by id (locked where the caller then decides),
//! one keyset page, the use row check, and the shape every module shares. Every read is scoped to
//! one org. `revoked` and `expired` are judged by the database clock, so no server clock decides.

use sqlx::PgConnection;
use uuid::Uuid;

use super::{LinkAudience, ShareLink, ShareLinkStatus};
use crate::assets::grants::AssetRole;
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, PageCursor, decode, encode, is_rfc3339};

/// One stored link as the service reads it.
#[derive(Clone, Debug)]
pub(super) struct StoredLink {
    pub id: Uuid,
    pub asset_id: Uuid,
    pub role: AssetRole,
    pub audience: LinkAudience,
    /// RFC 3339, millisecond precision, or `None` for no expiry.
    pub expires_at: Option<String>,
    pub created_by: Uuid,
    /// RFC 3339, millisecond precision.
    pub created_at: String,
    /// `created_at` in microseconds: the keyset key, so a page boundary never skips or repeats.
    pub order_key: String,
    pub revoked: bool,
    /// `expires_at <= now()` on the database clock.
    pub expired: bool,
}

type StoredLinkRow = (
    Uuid,
    Uuid,
    String,
    String,
    Option<String>,
    Uuid,
    String,
    String,
    bool,
    bool,
);

macro_rules! link_columns {
    () => {
        "l.id, l.asset_id, l.role, l.audience, \
         to_char(l.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS expires_at, \
         l.created_by, \
         to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
         to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS order_key, \
         (l.revoked_at IS NOT NULL) AS revoked, \
         (l.expires_at IS NOT NULL AND l.expires_at <= now()) AS expired"
    };
}

/// The link a token hash names, locked `FOR SHARE` by an open.
const BY_TOKEN_HASH_SHARED: &str = concat!(
    "SELECT ",
    link_columns!(),
    " FROM workspace_share_links l \
     WHERE l.org_id = $1 AND l.token_hash = $2 FOR SHARE OF l"
);
/// The link with an id, locked `FOR SHARE`: a later open by id.
const BY_ID_SHARED: &str = concat!(
    "SELECT ",
    link_columns!(),
    " FROM workspace_share_links l \
     WHERE l.org_id = $1 AND l.id = $2 FOR SHARE OF l"
);
/// The link on one asset, locked `FOR UPDATE` by a change or a revoke.
const BY_ID_LOCKED: &str = concat!(
    "SELECT ",
    link_columns!(),
    " FROM workspace_share_links l \
     WHERE l.org_id = $1 AND l.asset_id = $2 AND l.id = $3 FOR UPDATE OF l"
);
/// The link on one asset, read without a lock.
const BY_ID: &str = concat!(
    "SELECT ",
    link_columns!(),
    " FROM workspace_share_links l \
     WHERE l.org_id = $1 AND l.asset_id = $2 AND l.id = $3"
);
/// One keyset page of the links on one asset, newest first. `$3` and `$4` are NULL for the first
/// page and the cursor's key and id after it.
const PAGE: &str = concat!(
    "SELECT ",
    link_columns!(),
    " FROM workspace_share_links l \
     WHERE l.org_id = $1 AND l.asset_id = $2 \
       AND ($3::timestamptz IS NULL OR (l.created_at, l.id) < ($3::timestamptz, $4::uuid)) \
     ORDER BY l.created_at DESC, l.id DESC LIMIT $5"
);

fn stored(row: StoredLinkRow) -> Result<StoredLink, WorkspaceError> {
    let role = AssetRole::parse(&row.2).ok_or_else(|| stored_value("role"))?;
    let audience = match row.3.as_str() {
        "members" => LinkAudience::Members,
        "members_and_guests" => LinkAudience::MembersAndGuests,
        _ => return Err(stored_value("audience")),
    };
    Ok(StoredLink {
        id: row.0,
        asset_id: row.1,
        role,
        audience,
        expires_at: row.4,
        created_by: row.5,
        created_at: row.6,
        order_key: row.7,
        revoked: row.8,
        expired: row.9,
    })
}

/// An unexpected stored value. The CHECK constraints make it unreachable: a server fault, not a
/// client error.
fn stored_value(what: &str) -> WorkspaceError {
    WorkspaceError::Database(sqlx::Error::Protocol(format!("unknown share link {what}")))
}

/// A row the caller just wrote and must find again: missing only if the database lost it.
pub(super) fn missing_row() -> WorkspaceError {
    WorkspaceError::Database(sqlx::Error::RowNotFound)
}

/// The link a token hash names in `org_id`, `FOR SHARE`, or `None`. A token of another org is
/// `None` too: the answer never tells whether the token exists elsewhere.
pub(super) async fn by_token_hash_shared(
    conn: &mut PgConnection,
    org_id: Uuid,
    token_hash: &[u8],
) -> Result<Option<StoredLink>, WorkspaceError> {
    let row: Option<StoredLinkRow> = sqlx::query_as(BY_TOKEN_HASH_SHARED)
        .bind(org_id)
        .bind(token_hash)
        .fetch_optional(&mut *conn)
        .await?;
    row.map(stored).transpose()
}

/// The link with `link_id` in `org_id`, `FOR SHARE`, or `None`.
pub(super) async fn by_id_shared(
    conn: &mut PgConnection,
    org_id: Uuid,
    link_id: Uuid,
) -> Result<Option<StoredLink>, WorkspaceError> {
    let row: Option<StoredLinkRow> = sqlx::query_as(BY_ID_SHARED)
        .bind(org_id)
        .bind(link_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.map(stored).transpose()
}

/// The link `link_id` on `asset_id`, `FOR UPDATE`, or `None`.
pub(super) async fn by_id_locked(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    link_id: Uuid,
) -> Result<Option<StoredLink>, WorkspaceError> {
    let row: Option<StoredLinkRow> = sqlx::query_as(BY_ID_LOCKED)
        .bind(org_id)
        .bind(asset_id)
        .bind(link_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.map(stored).transpose()
}

/// The link `link_id` on `asset_id`, read without a lock, or `None`.
pub(super) async fn by_id(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    link_id: Uuid,
) -> Result<Option<StoredLink>, WorkspaceError> {
    let row: Option<StoredLinkRow> = sqlx::query_as(BY_ID)
        .bind(org_id)
        .bind(asset_id)
        .bind(link_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.map(stored).transpose()
}

/// Whether `user_id` opened `link_id` in `org_id` before: the use row that a later open by id needs.
pub(super) async fn has_use(
    conn: &mut PgConnection,
    org_id: Uuid,
    link_id: Uuid,
    user_id: Uuid,
) -> Result<bool, WorkspaceError> {
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_share_link_uses \
         WHERE org_id = $1 AND link_id = $2 AND user_id = $3)",
    )
    .bind(org_id)
    .bind(link_id)
    .bind(user_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found)
}

/// How many links on the asset are live (not revoked, not expired) now, not counting `except`.
/// The caller holds the asset row lock, so two creates cannot both pass the cap.
pub(super) async fn live_count(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    except: Option<Uuid>,
) -> Result<i64, WorkspaceError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM workspace_share_links l \
         WHERE l.org_id = $1 AND l.asset_id = $2 \
           AND l.revoked_at IS NULL \
           AND (l.expires_at IS NULL OR l.expires_at > now()) \
           AND ($3::uuid IS NULL OR l.id <> $3::uuid)",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(except)
    .fetch_one(&mut *conn)
    .await?;
    Ok(count)
}

/// Whether moving `link_id` to `expires_at` (a checked timestamp) shortens its life: a link with no
/// expiry that gains one, or an expiry moved earlier. Judged by the database on the locked row.
pub(super) async fn expiry_moves_earlier(
    conn: &mut PgConnection,
    link_id: Uuid,
    expires_at: &str,
) -> Result<bool, WorkspaceError> {
    let earlier: bool = sqlx::query_scalar(
        "SELECT l.expires_at IS NULL OR $2::timestamptz < l.expires_at \
         FROM workspace_share_links l WHERE l.id = $1",
    )
    .bind(link_id)
    .bind(expires_at)
    .fetch_one(&mut *conn)
    .await?;
    Ok(earlier)
}

/// One page of links, the rows only; the caller judges each row's status.
pub(super) struct LinkPage {
    pub links: Vec<StoredLink>,
    pub next_cursor: Option<String>,
}

fn invalid_cursor() -> WorkspaceError {
    WorkspaceError::field("/cursor", "invalid", "Cursor is invalid.")
}

/// One page of links on `asset_id`, newest first, `limit` rows at most with a cursor for the rest.
pub(super) async fn page(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    limit: i64,
    cursor: Option<&str>,
) -> Result<LinkPage, WorkspaceError> {
    let after: Option<PageCursor<String>> = match cursor {
        None => None,
        Some(raw) => {
            let decoded: PageCursor<String> = decode(raw)?;
            if !is_rfc3339(&decoded.k) {
                return Err(invalid_cursor());
            }
            Some(decoded)
        }
    };
    // One row more than the page tells whether another page follows.
    let fetch = limit.saturating_add(1);
    let key = after.as_ref().map(|cursor| cursor.k.clone());
    let key_id = after.as_ref().map(|cursor| cursor.id);
    let rows: Vec<StoredLinkRow> = sqlx::query_as(PAGE)
        .bind(org_id)
        .bind(asset_id)
        .bind(key)
        .bind(key_id)
        .bind(fetch)
        .fetch_all(&mut *conn)
        .await?;
    let mut links = rows
        .into_iter()
        .map(stored)
        .collect::<Result<Vec<_>, _>>()?;
    let size = usize::try_from(limit).unwrap_or(usize::MAX);
    let has_more = links.len() > size;
    links.truncate(size);
    let next_cursor = match (has_more, links.last()) {
        (true, Some(last)) => Some(encode(&PageCursor {
            v: CURSOR_VERSION,
            k: last.order_key.clone(),
            id: last.id,
        })?),
        _ => None,
    };
    Ok(LinkPage { links, next_cursor })
}

/// The API shape of one link with its status. The token is never part of it.
pub(super) fn share_link(link: &StoredLink, status: ShareLinkStatus) -> ShareLink {
    ShareLink {
        id: link.id,
        asset_id: link.asset_id,
        role: link.role,
        audience: link.audience,
        expires_at: link.expires_at.clone(),
        status,
        created_by: link.created_by,
        created_at: link.created_at.clone(),
    }
}
