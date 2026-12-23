//! PostgreSQL persistence and hydration for Docs comment threads, comments, and candidates.

use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_workspace::assets::AssetRole;
use sqlx::PgConnection;
use uuid::Uuid;

use super::rules::{
    CommentCursor, ThreadCursor, can_delete_comment, can_delete_thread, can_edit_comment,
    can_resolve_thread, encode_comment_cursor, encode_thread_cursor,
};
use super::thread_anchor::{AnchorColumns, CheckedAnchor};
use super::{
    Comment, CommentAccess, CommentPage, CommentsError, Page, PersonRef, Thread, ThreadAccess,
    ThreadFilter, ThreadPage,
};

/// Locked row of `doc_comment_threads`.
pub struct LockedThread {
    pub id: Uuid,
    pub created_by: Option<Uuid>,
    pub resolved_at_present: bool,
}

/// Locked row of `doc_comments`.
pub struct LockedComment {
    pub id: Uuid,
    pub is_root: bool,
    pub author_id: Option<Uuid>,
    pub mention_user_ids: Vec<Uuid>,
}

/// Raw mention candidate row fetched before `achilles-perm` filtering.
pub struct RawCandidate {
    pub user_id: Uuid,
    pub display_name: String,
    pub is_guest: bool,
}

#[derive(sqlx::FromRow)]
struct ThreadRow {
    id: Uuid,
    asset_id: Uuid,
    anchor_start: Option<Vec<u8>>,
    anchor_end: Option<Vec<u8>>,
    generation: Option<i64>,
    quoted_text: Option<String>,
    anchor_object: Option<String>,
    created_by: Option<Uuid>,
    resolved_by: Option<Uuid>,
    resolved_at: Option<String>,
    created_at: String,
    updated_at: String,
    created_at_cursor: String,
    root_id: Uuid,
    root_author_id: Option<Uuid>,
    root_body: String,
    root_mentions: Vec<Uuid>,
    root_edited_at: Option<String>,
    root_created_at: String,
    root_updated_at: String,
    reply_count: i64,
    last_reply_at: Option<String>,
}

#[derive(sqlx::FromRow)]
struct CommentRow {
    id: Uuid,
    thread_id: Uuid,
    author_id: Option<Uuid>,
    body: String,
    mention_user_ids: Vec<Uuid>,
    edited_at: Option<String>,
    created_at: String,
    updated_at: String,
    created_at_cursor: String,
}

macro_rules! thread_select {
    () => {
        "SELECT t.id, t.asset_id, t.anchor_start, t.anchor_end, t.generation, t.quoted_text, \
             t.anchor_object::text AS anchor_object, t.created_by, t.resolved_by, \
             to_char(t.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS resolved_at, \
             to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
             to_char(t.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
             to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS created_at_cursor, \
             rc.id AS root_id, rc.author_id AS root_author_id, rc.body AS root_body, \
             rc.mention_user_ids AS root_mentions, \
             to_char(rc.edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS root_edited_at, \
             to_char(rc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS root_created_at, \
             to_char(rc.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS root_updated_at, \
             COALESCE(agg.reply_count, 0) AS reply_count, \
             to_char(agg.last_reply_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS last_reply_at \
         FROM doc_comment_threads t \
         JOIN doc_comments rc ON rc.org_id = t.org_id AND rc.thread_id = t.id AND rc.is_root \
         LEFT JOIN LATERAL ( \
             SELECT COUNT(*)::bigint AS reply_count, MAX(c.created_at) AS last_reply_at \
             FROM doc_comments c \
             WHERE c.org_id = t.org_id AND c.thread_id = t.id AND NOT c.is_root \
         ) agg ON true"
    };
}

macro_rules! comment_select {
    () => {
        "SELECT c.id, c.thread_id, c.author_id, c.body, c.mention_user_ids, \
             to_char(c.edited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS edited_at, \
             to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
             to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
             to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS created_at_cursor \
         FROM doc_comments c"
    };
}

async fn load_users_map(
    conn: &mut PgConnection,
    ids: &BTreeSet<Uuid>,
) -> Result<HashMap<Uuid, String>, sqlx::Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let id_vec: Vec<Uuid> = ids.iter().copied().collect();
    let rows: Vec<(Uuid, String)> =
        sqlx::query_as("SELECT id, display_name FROM users WHERE id = ANY($1)")
            .bind(&id_vec)
            .fetch_all(&mut *conn)
            .await?;
    Ok(rows.into_iter().collect())
}

fn person_ref(id: Option<Uuid>, users: &HashMap<Uuid, String>) -> Option<PersonRef> {
    let uid = id?;
    users.get(&uid).map(|name| PersonRef {
        id: uid,
        display_name: name.clone(),
    })
}

fn mention_refs(ids: &[Uuid], users: &HashMap<Uuid, String>) -> Vec<PersonRef> {
    ids.iter()
        .filter_map(|uid| {
            users.get(uid).map(|name| PersonRef {
                id: *uid,
                display_name: name.clone(),
            })
        })
        .collect()
}

fn hydrate_thread(
    row: ThreadRow,
    users: &HashMap<Uuid, String>,
    caller_id: Uuid,
    caller_role: AssetRole,
) -> Result<Thread, sqlx::Error> {
    let anchor = AnchorColumns {
        start: row.anchor_start,
        end: row.anchor_end,
        generation: row.generation,
        quoted_text: row.quoted_text,
        object: row.anchor_object,
    }
    .read()
    .ok_or_else(|| sqlx::Error::Decode("a comment thread without a whole anchor".into()))?;
    let root_comment = Comment {
        id: row.root_id,
        thread_id: row.id,
        author: person_ref(row.root_author_id, users),
        body: row.root_body,
        mentions: mention_refs(&row.root_mentions, users),
        edited_at: row.root_edited_at,
        created_at: row.root_created_at,
        updated_at: row.root_updated_at,
        access: CommentAccess {
            can_edit: can_edit_comment(caller_role, row.root_author_id, caller_id),
            can_delete: can_delete_comment(caller_role, row.root_author_id, caller_id),
        },
    };
    Ok(Thread {
        id: row.id,
        asset_id: row.asset_id,
        anchor,
        is_resolved: row.resolved_at.is_some(),
        resolved_at: row.resolved_at,
        resolved_by: person_ref(row.resolved_by, users),
        root_comment,
        reply_count: row.reply_count,
        last_reply_at: row.last_reply_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
        access: ThreadAccess {
            can_resolve: can_resolve_thread(caller_role, row.created_by, caller_id),
            can_delete: can_delete_thread(caller_role, row.root_author_id, caller_id),
        },
    })
}

fn hydrate_comment(
    row: CommentRow,
    users: &HashMap<Uuid, String>,
    caller_id: Uuid,
    caller_role: AssetRole,
) -> Comment {
    Comment {
        id: row.id,
        thread_id: row.thread_id,
        author: person_ref(row.author_id, users),
        body: row.body,
        mentions: mention_refs(&row.mention_user_ids, users),
        edited_at: row.edited_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
        access: CommentAccess {
            can_edit: can_edit_comment(caller_role, row.author_id, caller_id),
            can_delete: can_delete_comment(caller_role, row.author_id, caller_id),
        },
    }
}

/// Inserts a new thread and its root comment.
#[allow(
    clippy::too_many_arguments,
    reason = "inserts every column of thread and root comment"
)]
pub(crate) async fn insert_thread(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    root_comment_id: Uuid,
    anchor: &CheckedAnchor,
    author_id: Uuid,
    body: &str,
    mention_user_ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    let anchor = anchor
        .columns()
        .map_err(|err| sqlx::Error::Encode(err.into()))?;
    sqlx::query(
        "INSERT INTO doc_comment_threads \
         (id, org_id, asset_id, anchor_start, anchor_end, generation, quoted_text, anchor_object, \
          created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)",
    )
    .bind(thread_id)
    .bind(org_id)
    .bind(asset_id)
    .bind(anchor.start)
    .bind(anchor.end)
    .bind(anchor.generation)
    .bind(anchor.quoted_text)
    .bind(anchor.object)
    .bind(author_id)
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "INSERT INTO doc_comments \
         (id, org_id, asset_id, thread_id, is_root, author_id, body, mention_user_ids) \
         VALUES ($1, $2, $3, $4, true, $5, $6, $7)",
    )
    .bind(root_comment_id)
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .bind(author_id)
    .bind(body)
    .bind(mention_user_ids)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Inserts a reply comment and reopens the parent thread in the same transaction.
#[allow(
    clippy::too_many_arguments,
    reason = "inserts every column of a reply comment"
)]
pub async fn insert_reply_and_reopen(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    comment_id: Uuid,
    author_id: Uuid,
    body: &str,
    mention_user_ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO doc_comments \
         (id, org_id, asset_id, thread_id, is_root, author_id, body, mention_user_ids) \
         VALUES ($1, $2, $3, $4, false, $5, $6, $7)",
    )
    .bind(comment_id)
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .bind(author_id)
    .bind(body)
    .bind(mention_user_ids)
    .execute(&mut *conn)
    .await?;

    sqlx::query(
        "UPDATE doc_comment_threads \
         SET resolved_at = NULL, resolved_by = NULL, updated_at = now() \
         WHERE org_id = $1 AND asset_id = $2 AND id = $3",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Locks one thread row `FOR UPDATE`.
pub async fn lock_thread(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
) -> Result<Option<LockedThread>, sqlx::Error> {
    let row: Option<(Uuid, Option<Uuid>, bool)> = sqlx::query_as(
        "SELECT id, created_by, resolved_at IS NOT NULL \
         FROM doc_comment_threads \
         WHERE org_id = $1 AND asset_id = $2 AND id = $3 FOR UPDATE",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(
        row.map(|(id, created_by, resolved_at_present)| LockedThread {
            id,
            created_by,
            resolved_at_present,
        }),
    )
}

/// Checks whether a thread exists on `(org_id, asset_id)` without locking.
pub async fn thread_exists(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM doc_comment_threads WHERE org_id = $1 AND asset_id = $2 AND id = $3 \
         )",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .fetch_one(&mut *conn)
    .await
}

/// Updates resolve state idempotently (preserving the first resolve's timestamp and actor).
pub async fn set_thread_resolved(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    is_resolved: bool,
    actor_id: Uuid,
) -> Result<(), sqlx::Error> {
    if is_resolved {
        sqlx::query(
            "UPDATE doc_comment_threads \
             SET resolved_at = now(), resolved_by = $4, updated_at = now() \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3 AND resolved_at IS NULL",
        )
        .bind(org_id)
        .bind(asset_id)
        .bind(thread_id)
        .bind(actor_id)
        .execute(&mut *conn)
        .await?;
    } else {
        sqlx::query(
            "UPDATE doc_comment_threads \
             SET resolved_at = NULL, resolved_by = NULL, updated_at = now() \
             WHERE org_id = $1 AND asset_id = $2 AND id = $3 AND resolved_at IS NOT NULL",
        )
        .bind(org_id)
        .bind(asset_id)
        .bind(thread_id)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// Reads a comment's thread id without locking (so callers always lock thread before comment).
pub async fn find_comment_thread_id(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    comment_id: Uuid,
) -> Result<Option<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT thread_id FROM doc_comments WHERE org_id = $1 AND asset_id = $2 AND id = $3",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(comment_id)
    .fetch_optional(&mut *conn)
    .await
}

/// Locks one comment row `FOR UPDATE` after its thread is locked.
pub async fn lock_comment(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    comment_id: Uuid,
) -> Result<Option<LockedComment>, sqlx::Error> {
    let row: Option<(Uuid, bool, Option<Uuid>, Vec<Uuid>)> = sqlx::query_as(
        "SELECT id, is_root, author_id, mention_user_ids \
         FROM doc_comments \
         WHERE org_id = $1 AND asset_id = $2 AND thread_id = $3 AND id = $4 FOR UPDATE",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .bind(comment_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(
        row.map(|(id, is_root, author_id, mention_user_ids)| LockedComment {
            id,
            is_root,
            author_id,
            mention_user_ids,
        }),
    )
}

/// Updates a comment's body and mention list, setting `edited_at`.
pub async fn update_comment(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    comment_id: Uuid,
    body: &str,
    mention_user_ids: &[Uuid],
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE doc_comments \
         SET body = $4, mention_user_ids = $5, edited_at = now(), updated_at = now() \
         WHERE org_id = $1 AND asset_id = $2 AND id = $3",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(comment_id)
    .bind(body)
    .bind(mention_user_ids)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Lists all comment ids belonging to a thread (used when deleting a root comment).
pub async fn list_thread_comment_ids(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT id FROM doc_comments \
         WHERE org_id = $1 AND asset_id = $2 AND thread_id = $3 \
         ORDER BY created_at ASC, id ASC",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .fetch_all(&mut *conn)
    .await
}

/// Lists all prior authors and mentioned user ids in a thread (under the thread lock).
pub async fn list_thread_participants(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
) -> Result<Vec<Uuid>, sqlx::Error> {
    let rows: Vec<(Option<Uuid>, Vec<Uuid>)> = sqlx::query_as(
        "SELECT author_id, mention_user_ids FROM doc_comments \
         WHERE org_id = $1 AND asset_id = $2 AND thread_id = $3",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .fetch_all(&mut *conn)
    .await?;
    let mut participants = Vec::new();
    for (author_id, mentions) in rows {
        if let Some(uid) = author_id {
            participants.push(uid);
        }
        participants.extend(mentions);
    }
    Ok(participants)
}

/// Hard-deletes a single reply comment row.
pub async fn delete_comment_row(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    comment_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM doc_comments WHERE org_id = $1 AND asset_id = $2 AND id = $3")
        .bind(org_id)
        .bind(asset_id)
        .bind(comment_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Hard-deletes a thread row (cascading to all comments in that thread).
pub async fn delete_thread_row(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM doc_comment_threads WHERE org_id = $1 AND asset_id = $2 AND id = $3")
        .bind(org_id)
        .bind(asset_id)
        .bind(thread_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Fetches and hydrates one thread on `(org_id, asset_id)`.
pub async fn fetch_thread(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    caller_id: Uuid,
    caller_role: AssetRole,
) -> Result<Option<Thread>, sqlx::Error> {
    let row: Option<ThreadRow> = sqlx::query_as(concat!(
        thread_select!(),
        " WHERE t.org_id = $1 AND t.asset_id = $2 AND t.id = $3"
    ))
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let mut user_ids = BTreeSet::new();
    if let Some(uid) = row.resolved_by {
        user_ids.insert(uid);
    }
    if let Some(uid) = row.root_author_id {
        user_ids.insert(uid);
    }
    user_ids.extend(row.root_mentions.iter().copied());
    let users = load_users_map(conn, &user_ids).await?;
    hydrate_thread(row, &users, caller_id, caller_role).map(Some)
}

/// Lists threads on `(org_id, asset_id)` newest first, keyset-paged.
#[allow(
    clippy::too_many_arguments,
    reason = "query takes filter, paging, and caller role"
)]
pub async fn list_threads(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    filter: ThreadFilter,
    limit: i64,
    cursor: Option<&ThreadCursor>,
    caller_id: Uuid,
    caller_role: AssetRole,
) -> Result<ThreadPage, CommentsError> {
    let sql = match filter {
        ThreadFilter::Open => concat!(
            thread_select!(),
            " WHERE t.org_id = $1 AND t.asset_id = $2 AND t.resolved_at IS NULL \
              AND ($3::text IS NULL OR (t.created_at, t.id) < ($3::timestamptz, $4)) \
              ORDER BY t.created_at DESC, t.id DESC LIMIT $5"
        ),
        ThreadFilter::Resolved => concat!(
            thread_select!(),
            " WHERE t.org_id = $1 AND t.asset_id = $2 AND t.resolved_at IS NOT NULL \
              AND ($3::text IS NULL OR (t.created_at, t.id) < ($3::timestamptz, $4)) \
              ORDER BY t.created_at DESC, t.id DESC LIMIT $5"
        ),
        ThreadFilter::All => concat!(
            thread_select!(),
            " WHERE t.org_id = $1 AND t.asset_id = $2 \
              AND ($3::text IS NULL OR (t.created_at, t.id) < ($3::timestamptz, $4)) \
              ORDER BY t.created_at DESC, t.id DESC LIMIT $5"
        ),
    };
    let mut rows: Vec<ThreadRow> = sqlx::query_as(sql)
        .bind(org_id)
        .bind(asset_id)
        .bind(cursor.map(|c| c.k.as_str()))
        .bind(cursor.map(|c| c.id))
        .bind(limit + 1)
        .fetch_all(&mut *conn)
        .await?;

    let has_more = rows.len() > usize::try_from(limit).unwrap_or(usize::MAX);
    if has_more {
        rows.pop();
    }
    let next_cursor = if has_more {
        rows.last()
            .map(|last| encode_thread_cursor(filter.as_str(), &last.created_at_cursor, last.id))
            .transpose()?
    } else {
        None
    };

    let mut user_ids = BTreeSet::new();
    for row in &rows {
        if let Some(uid) = row.resolved_by {
            user_ids.insert(uid);
        }
        if let Some(uid) = row.root_author_id {
            user_ids.insert(uid);
        }
        user_ids.extend(row.root_mentions.iter().copied());
    }
    let users = load_users_map(conn, &user_ids).await?;
    let data = rows
        .into_iter()
        .map(|row| hydrate_thread(row, &users, caller_id, caller_role))
        .collect::<Result<_, _>>()?;
    Ok(Page { data, next_cursor })
}

/// Fetches and hydrates one comment on `(org_id, asset_id)`.
pub async fn fetch_comment(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    comment_id: Uuid,
    caller_id: Uuid,
    caller_role: AssetRole,
) -> Result<Option<Comment>, sqlx::Error> {
    let row: Option<CommentRow> = sqlx::query_as(concat!(
        comment_select!(),
        " WHERE c.org_id = $1 AND c.asset_id = $2 AND c.id = $3"
    ))
    .bind(org_id)
    .bind(asset_id)
    .bind(comment_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let mut user_ids = BTreeSet::new();
    if let Some(uid) = row.author_id {
        user_ids.insert(uid);
    }
    user_ids.extend(row.mention_user_ids.iter().copied());
    let users = load_users_map(conn, &user_ids).await?;
    Ok(Some(hydrate_comment(row, &users, caller_id, caller_role)))
}

/// Lists comments in a thread oldest first (root included), keyset-paged.
#[allow(
    clippy::too_many_arguments,
    reason = "query takes thread, paging, and caller role"
)]
pub async fn list_comments(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    thread_id: Uuid,
    limit: i64,
    cursor: Option<&CommentCursor>,
    caller_id: Uuid,
    caller_role: AssetRole,
) -> Result<CommentPage, CommentsError> {
    let mut rows: Vec<CommentRow> = sqlx::query_as(concat!(
        comment_select!(),
        " WHERE c.org_id = $1 AND c.asset_id = $2 AND c.thread_id = $3 \
          AND ($4::text IS NULL OR (c.created_at, c.id) > ($4::timestamptz, $5)) \
          ORDER BY c.created_at ASC, c.id ASC LIMIT $6"
    ))
    .bind(org_id)
    .bind(asset_id)
    .bind(thread_id)
    .bind(cursor.map(|c| c.k.as_str()))
    .bind(cursor.map(|c| c.id))
    .bind(limit + 1)
    .fetch_all(&mut *conn)
    .await?;

    let has_more = rows.len() > usize::try_from(limit).unwrap_or(usize::MAX);
    if has_more {
        rows.pop();
    }
    let next_cursor = if has_more {
        rows.last()
            .map(|last| encode_comment_cursor(thread_id, &last.created_at_cursor, last.id))
            .transpose()?
    } else {
        None
    };

    let mut user_ids = BTreeSet::new();
    for row in &rows {
        if let Some(uid) = row.author_id {
            user_ids.insert(uid);
        }
        user_ids.extend(row.mention_user_ids.iter().copied());
    }
    let users = load_users_map(conn, &user_ids).await?;
    let data = rows
        .into_iter()
        .map(|row| hydrate_comment(row, &users, caller_id, caller_role))
        .collect();
    Ok(Page { data, next_cursor })
}

/// Escapes SQL LIKE wildcards for case-insensitive display-name substring matching.
fn like_pattern(q: Option<&str>) -> Option<String> {
    let raw = q?;
    if raw.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('%');
    for ch in raw.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    Some(out)
}

/// Fetches up to `limit` active org candidates in `(display_name, id)` order, excluding `caller_id`.
/// For a guest caller, starts from the document's owner and comment authors before filtering/paging.
#[allow(
    clippy::too_many_arguments,
    reason = "query binds guest flag, search pattern, cursor, and limit"
)]
pub async fn fetch_mention_candidate_batch(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    caller_id: Uuid,
    caller_is_guest: bool,
    q: Option<&str>,
    after_name: Option<&str>,
    after_id: Option<Uuid>,
    limit: i64,
) -> Result<Vec<RawCandidate>, sqlx::Error> {
    let pattern = like_pattern(q);
    let rows: Vec<(Uuid, String, bool)> = if caller_is_guest {
        sqlx::query_as(
            "WITH guest_visible AS ( \
                 SELECT a.owner_id AS user_id \
                 FROM workspace_assets a \
                 WHERE a.org_id = $1 AND a.id = $7 \
                 UNION \
                 SELECT c.author_id AS user_id \
                 FROM doc_comments c \
                 WHERE c.org_id = $1 AND c.asset_id = $7 AND c.author_id IS NOT NULL \
             ) \
             SELECT om.user_id, u.display_name, (om.role = 'guest') AS is_guest \
             FROM guest_visible gv \
             JOIN org_members om ON om.org_id = $1 AND om.user_id = gv.user_id \
             JOIN users u ON u.id = om.user_id \
             WHERE om.user_id <> $2 \
               AND om.deactivated_at IS NULL \
               AND u.status = 'active' \
               AND ($3::text IS NULL OR u.display_name ILIKE $3 ESCAPE '\\') \
               AND ($4::text IS NULL OR (u.display_name, om.user_id) > ($4, $5)) \
             ORDER BY u.display_name ASC, om.user_id ASC \
             LIMIT $6",
        )
        .bind(org_id)
        .bind(caller_id)
        .bind(pattern.as_deref())
        .bind(after_name)
        .bind(after_id)
        .bind(limit)
        .bind(asset_id)
        .fetch_all(&mut *conn)
        .await?
    } else {
        sqlx::query_as(
            "SELECT om.user_id, u.display_name, (om.role = 'guest') AS is_guest \
             FROM org_members om \
             JOIN users u ON u.id = om.user_id \
             WHERE om.org_id = $1 \
               AND om.user_id <> $2 \
               AND om.deactivated_at IS NULL \
               AND u.status = 'active' \
               AND ($3::text IS NULL OR u.display_name ILIKE $3 ESCAPE '\\') \
               AND ($4::text IS NULL OR (u.display_name, om.user_id) > ($4, $5)) \
             ORDER BY u.display_name ASC, om.user_id ASC \
             LIMIT $6",
        )
        .bind(org_id)
        .bind(caller_id)
        .bind(pattern.as_deref())
        .bind(after_name)
        .bind(after_id)
        .bind(limit)
        .fetch_all(&mut *conn)
        .await?
    };

    Ok(rows
        .into_iter()
        .map(|(user_id, display_name, is_guest)| RawCandidate {
            user_id,
            display_name,
            is_guest,
        })
        .collect())
}

/// Returns the subset of `user_ids` who are either the document's owner or wrote a comment on it.
pub async fn guest_visible_authors(
    conn: &mut PgConnection,
    org_id: Uuid,
    asset_id: Uuid,
    user_ids: &[Uuid],
) -> Result<HashSet<Uuid>, sqlx::Error> {
    if user_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM ( \
             SELECT a.owner_id AS user_id \
             FROM workspace_assets a \
             WHERE a.org_id = $1 AND a.id = $2 \
             UNION \
             SELECT c.author_id AS user_id \
             FROM doc_comments c \
             WHERE c.org_id = $1 AND c.asset_id = $2 AND c.author_id IS NOT NULL \
         ) visible \
         WHERE user_id = ANY($3)",
    )
    .bind(org_id)
    .bind(asset_id)
    .bind(user_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}
