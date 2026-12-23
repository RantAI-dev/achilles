//! Reads of direct grants: one grant by id or by subject, one keyset page of a list, and the
//! subject each row names. Every read is scoped to one org and one asset.

use achilles_contacts::sharees::{describe_users, group_summary};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::assets::grants::{AssetRole, GrantSubject};
use crate::assets::sharing::{AssetGrant, GrantList, GrantSubjectType, GrantSubjectView};
use crate::caller::WorkspaceCaller;
use crate::error::WorkspaceError;
use crate::lists::cursor::{CURSOR_VERSION, PageCursor, decode, encode, is_rfc3339};

/// One stored grant. `created_at` is for the response (milliseconds). `order_key` is the same
/// instant in microseconds, the keyset key: a page boundary then never skips or repeats a row.
#[derive(Clone, Debug)]
pub(super) struct StoredGrant {
    pub id: Uuid,
    pub subject_type: String,
    pub subject_id: Uuid,
    pub role: String,
    pub granted_by: Option<Uuid>,
    pub created_at: String,
    pub order_key: String,
}

type StoredGrantRow = (Uuid, String, Uuid, String, Option<Uuid>, String, String);

macro_rules! grant_columns {
    () => {
        "g.id, g.subject_type, g.subject_id, g.role, g.granted_by, \
         to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
         to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS order_key"
    };
}

// A team grant is out of scope for W4-2b (no path writes one), so the reads leave it out.
const BY_ID: &str = concat!(
    "SELECT ",
    grant_columns!(),
    " FROM workspace_asset_grants g \
     WHERE g.org_id = $1 AND g.asset_id = $2 AND g.id = $3"
);
const BY_SUBJECT: &str = concat!(
    "SELECT ",
    grant_columns!(),
    " FROM workspace_asset_grants g \
     WHERE g.org_id = $1 AND g.asset_id = $2 AND g.subject_type = $3 AND g.subject_id = $4"
);
const PAGE_FIRST: &str = concat!(
    "SELECT ",
    grant_columns!(),
    " FROM workspace_asset_grants g \
     WHERE g.org_id = $1 AND g.asset_id = $2 AND g.subject_type <> 'team' \
     ORDER BY g.created_at DESC, g.id DESC LIMIT $3"
);
const PAGE_AFTER: &str = concat!(
    "SELECT ",
    grant_columns!(),
    " FROM workspace_asset_grants g \
     WHERE g.org_id = $1 AND g.asset_id = $2 AND g.subject_type <> 'team' \
       AND (g.created_at, g.id) < ($3::timestamptz, $4::uuid) \
     ORDER BY g.created_at DESC, g.id DESC LIMIT $5"
);

fn stored(row: StoredGrantRow) -> StoredGrant {
    StoredGrant {
        id: row.0,
        subject_type: row.1,
        subject_id: row.2,
        role: row.3,
        granted_by: row.4,
        created_at: row.5,
        order_key: row.6,
    }
}

/// A row the caller just wrote and must find again: missing only if the database lost it.
pub(super) fn missing_row() -> WorkspaceError {
    WorkspaceError::Database(sqlx::Error::RowNotFound)
}

/// An unexpected stored value (an unknown role or subject type). The CHECK constraints make it
/// unreachable, so it is a server fault, not a client error.
fn stored_value(what: &str) -> WorkspaceError {
    WorkspaceError::Database(sqlx::Error::Protocol(format!("unknown grant {what}")))
}

/// The grant subject a stored `(subject_type, subject_id)` pair names.
pub(super) fn subject_of(subject_type: &str, id: Uuid) -> Result<GrantSubject, WorkspaceError> {
    match subject_type {
        "user" => Ok(GrantSubject::User(id)),
        "guest" => Ok(GrantSubject::Guest(id)),
        "group" => Ok(GrantSubject::Group(id)),
        "team" => Ok(GrantSubject::Team(id)),
        "conversation" => Ok(GrantSubject::Conversation(id)),
        _ => Err(stored_value("subject type")),
    }
}

/// One grant on `asset_id` by id, or `None` when it is absent or on another asset.
pub(super) async fn by_id(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    grant_id: Uuid,
) -> Result<Option<StoredGrant>, WorkspaceError> {
    let row: Option<StoredGrantRow> = sqlx::query_as(BY_ID)
        .bind(org_id)
        .bind(asset_id)
        .bind(grant_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.map(stored))
}

/// The grant on `asset_id` that `subject` holds, or `None`.
pub(super) async fn by_subject(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    subject: GrantSubject,
) -> Result<Option<StoredGrant>, WorkspaceError> {
    let row: Option<StoredGrantRow> = sqlx::query_as(BY_SUBJECT)
        .bind(org_id)
        .bind(asset_id)
        .bind(subject.subject_type())
        .bind(subject.subject_id())
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.map(stored))
}

fn invalid_cursor() -> WorkspaceError {
    WorkspaceError::field("/cursor", "invalid", "Cursor is invalid.")
}

/// One page of grants on `asset_id`, newest first, `limit` rows at most with a cursor for the
/// rest. The caller has checked `canShare`.
pub(super) async fn page(
    conn: &mut PgConnection,
    reader: &WorkspaceCaller,
    asset_id: Uuid,
    limit: i64,
    cursor: Option<&str>,
) -> Result<GrantList, WorkspaceError> {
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
    let org_id = reader.org_id;
    // One row more than the page tells whether another page follows.
    let fetch = limit.saturating_add(1);
    let rows: Vec<StoredGrantRow> = match &after {
        None => {
            sqlx::query_as(PAGE_FIRST)
                .bind(org_id)
                .bind(asset_id)
                .bind(fetch)
                .fetch_all(&mut *conn)
                .await?
        }
        Some(cursor) => {
            sqlx::query_as(PAGE_AFTER)
                .bind(org_id)
                .bind(asset_id)
                .bind(&cursor.k)
                .bind(cursor.id)
                .bind(fetch)
                .fetch_all(&mut *conn)
                .await?
        }
    };
    let mut rows: Vec<StoredGrant> = rows.into_iter().map(stored).collect();
    let size = usize::try_from(limit).unwrap_or(usize::MAX);
    let has_more = rows.len() > size;
    rows.truncate(size);
    let next_cursor = match (has_more, rows.last()) {
        (true, Some(last)) => Some(encode(&PageCursor {
            v: CURSOR_VERSION,
            k: last.order_key.clone(),
            id: last.id,
        })?),
        _ => None,
    };
    let data = describe(conn, reader, rows).await?;
    Ok(GrantList { data, next_cursor })
}

/// One grant as the API returns it, its subject named.
pub(super) async fn describe_one(
    conn: &mut PgConnection,
    reader: &WorkspaceCaller,
    grant: StoredGrant,
) -> Result<AssetGrant, WorkspaceError> {
    let mut grants = describe(conn, reader, vec![grant]).await?;
    grants.pop().ok_or_else(missing_row)
}

/// The names of the chats among `rows` that `reader` is in. An editor of the asset who is not
/// in a chat must not learn its name; a direct message has none.
async fn chat_names(
    conn: &mut PgConnection,
    reader: &WorkspaceCaller,
    rows: &[StoredGrant],
) -> Result<Vec<(Uuid, Option<String>)>, WorkspaceError> {
    let ids: Vec<Uuid> = rows
        .iter()
        .filter(|grant| grant.subject_type == "conversation")
        .map(|grant| grant.subject_id)
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let names = sqlx::query_as(
        "SELECT c.id, c.name FROM conversations c \
         JOIN conversation_members cm ON cm.conversation_id = c.id \
         WHERE c.id = ANY($1) AND cm.org_id = $2 AND cm.user_id = $3",
    )
    .bind(&ids)
    .bind(reader.org_id)
    .bind(reader.user_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(names)
}

/// Turns stored rows into API grants. People and chats are named in one query each, a group in
/// one query each. A subject that no longer resolves has no name, and only a person has an email.
/// A subject type this server does not know is left out: a newer server may have written it, and
/// one such row must not fail the list.
async fn describe(
    conn: &mut PgConnection,
    reader: &WorkspaceCaller,
    rows: Vec<StoredGrant>,
) -> Result<Vec<AssetGrant>, WorkspaceError> {
    let org_id = reader.org_id;
    let chats = chat_names(conn, reader, &rows).await?;
    let people_ids: Vec<Uuid> = rows
        .iter()
        .filter(|grant| grant.subject_type == "user" || grant.subject_type == "guest")
        .map(|grant| grant.subject_id)
        .collect();
    let people = if people_ids.is_empty() {
        Vec::new()
    } else {
        describe_users(conn, org_id, &people_ids).await?
    };
    let mut grants = Vec::with_capacity(rows.len());
    for row in rows {
        let subject = match row.subject_type.as_str() {
            "user" | "guest" => {
                let found = people.iter().find(|(id, _, _)| *id == row.subject_id);
                GrantSubjectView {
                    subject_type: if row.subject_type == "guest" {
                        GrantSubjectType::Guest
                    } else {
                        GrantSubjectType::User
                    },
                    id: row.subject_id,
                    display_name: found.map(|(_, name, _)| name.clone()),
                    email: found.map(|(_, _, email)| email.clone()),
                }
            }
            "group" => GrantSubjectView {
                subject_type: GrantSubjectType::Group,
                id: row.subject_id,
                display_name: group_summary(conn, org_id, row.subject_id)
                    .await?
                    .map(|group| group.name),
                email: None,
            },
            "conversation" => GrantSubjectView {
                subject_type: GrantSubjectType::Conversation,
                id: row.subject_id,
                display_name: chats
                    .iter()
                    .find(|(id, _)| *id == row.subject_id)
                    .and_then(|(_, name)| name.clone()),
                email: None,
            },
            other => {
                tracing::warn!(grant_id = %row.id, subject_type = other, "unknown grant subject type");
                continue;
            }
        };
        let role = AssetRole::parse(&row.role).ok_or_else(|| stored_value("role"))?;
        grants.push(AssetGrant {
            id: row.id,
            subject,
            role,
            granted_by: row.granted_by,
            created_at: row.created_at,
        });
    }
    Ok(grants)
}
