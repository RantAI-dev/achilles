//! Collaboration and checklist operations on work items: comments, watchers, history, and checklist promotion.
use crate::{
    Caller, Page, PageQuery, Result, access, begin, conflict, db, denied, invalid,
    items::{
        item_depth, next_key, project_key_checked, query, recompute_epic_category, record_history,
        types::{
            ChecklistEntry, NewChecklistEntry, NewWorkComment, PatchChecklistEntry,
            PromoteChecklistRequest, ReplaceWatchers, WorkComment, WorkHistoryEntry,
            WorkItemDetail, WorkWatchers,
        },
    },
    missing, parse_id,
    receipt::Receipt,
};
use sqlx::{AssertSqlSafe, PgPool};
use uuid::Uuid;

const TS_FMT: &str = "YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"";

#[derive(sqlx::FromRow)]
struct CommentRow {
    id: String,
    item_id: String,
    actor_id: String,
    reply_to_id: Option<String>,
    body: String,
    attachment_ids: Vec<String>,
    mention_ids: Vec<String>,
    created_at: String,
    updated_at: String,
}

impl From<CommentRow> for WorkComment {
    fn from(r: CommentRow) -> Self {
        Self {
            id: r.id,
            item_id: r.item_id,
            actor_id: r.actor_id,
            reply_to_id: r.reply_to_id,
            body: r.body,
            attachment_ids: r.attachment_ids,
            mention_ids: r.mention_ids,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

/// Lists comments on an authorized work item.
pub async fn list_comments(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    page: PageQuery,
) -> Result<Page<WorkComment>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;

    let sql = format!(
        "SELECT id::text, item_id::text, actor_id::text, reply_to_id::text, body,
            ARRAY(SELECT x::text FROM unnest(attachment_ids) AS x) AS attachment_ids,
            ARRAY(SELECT x::text FROM unnest(mention_ids) WITH ORDINALITY AS t(x, ord) ORDER BY ord) AS mention_ids,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at
         FROM work_comments
         WHERE org_id = $1 AND item_id = $2 AND id > $3
         ORDER BY id
         LIMIT $4"
    );
    let rows: Vec<CommentRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    Ok(Page::new(
        rows.into_iter().map(WorkComment::from).collect(),
        limit,
        |c| c.id.clone(),
    ))
}

/// Verifies that the caller can read the work item before checking attachment access.
pub async fn check_item_readable(pool: &PgPool, caller: &Caller, item_id: Uuid) -> Result<()> {
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await
}

/// Posts a threaded comment on an authorized work item.
pub async fn create_comment(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    idempotency_key: Option<&str>,
    input: NewWorkComment,
) -> Result<WorkComment> {
    let body = input.body.trim();
    let len = body.chars().count();
    if !(1..=10_000).contains(&len) {
        return Err(invalid("/body"));
    }
    if input.attachment_ids.len() > 20 {
        return Err(invalid("/attachmentIds"));
    }

    let route = format!("/work-items/{item_id}/comments");
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, &route, k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<WorkComment>(&mut tx).await?
    {
        access::item(&mut tx, caller, item_id, false).await?;
        return Ok(saved);
    }

    access::item(&mut tx, caller, item_id, true).await?;
    let (version, is_archived): (i64, bool) =
        sqlx::query_as("SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    if is_archived {
        return Err(conflict());
    }

    let reply_to_id = input
        .reply_to_id
        .as_deref()
        .map(|s| parse_id(s, "/replyToId"))
        .transpose()?;
    if let Some(rid) = reply_to_id {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM work_comments WHERE org_id = $1 AND item_id = $2 AND id = $3)",
        )
        .bind(caller.org_id)
        .bind(item_id)
        .bind(rid)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if !exists {
            return Err(missing());
        }
    }

    let mut attachments = Vec::with_capacity(input.attachment_ids.len());
    for raw in &input.attachment_ids {
        let aid = parse_id(raw, "/attachmentIds")?;
        if !attachments.contains(&aid) {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS (
                     SELECT 1 FROM blobs
                     WHERE org_id = $1 AND id = $2 AND status = 'ready'
                 )",
            )
            .bind(caller.org_id)
            .bind(aid)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
            if !exists {
                return Err(missing());
            }
            attachments.push(aid);
        }
    }

    let mention_ids = crate::items::mentions::validate_comment_mentions(
        &mut tx,
        caller,
        item_id,
        &input.mention_ids,
    )
    .await?;

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO work_comments (id, org_id, item_id, actor_id, reply_to_id, body, attachment_ids, mention_ids)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id::text, item_id::text, actor_id::text, reply_to_id::text, body,
            ARRAY(SELECT x::text FROM unnest(attachment_ids) AS x) AS attachment_ids,
            ARRAY(SELECT x::text FROM unnest(mention_ids) WITH ORDINALITY AS t(x, ord) ORDER BY ord) AS mention_ids,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at"
    );
    let row: CommentRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(caller.org_id)
        .bind(item_id)
        .bind(caller.user_id)
        .bind(reply_to_id)
        .bind(body)
        .bind(&attachments)
        .bind(&mention_ids)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let comment = WorkComment::from(row);

    let comment_seq: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM work_comments WHERE org_id = $1 AND item_id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;

    record_history(
        &mut tx,
        caller.org_id,
        item_id,
        caller.user_id,
        "commented",
        version,
        None,
        Some(id),
        serde_json::json!({}),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.item_commented",
            "work_item",
            item_id,
            serde_json::json!({ "commentId": id }),
        )
        .await?;
    crate::items::events::emit_item_commented(
        &mut tx,
        caller.org_id,
        item_id,
        id,
        caller.user_id,
        comment_seq,
    )
    .await?;

    if let Some(ref r) = receipt {
        r.save(&mut tx, &comment).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(comment)
}

/// Replaces the watcher list on a work item.
pub async fn replace_watchers(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    input: ReplaceWatchers,
) -> Result<WorkWatchers> {
    if input.user_ids.len() > 200 {
        return Err(invalid("/userIds"));
    }
    let mut tx = begin(pool, caller, true).await?;
    access::item(&mut tx, caller, item_id, true).await?;
    if caller.is_guest() {
        return Err(denied());
    }

    let (project_id, is_archived): (Option<Uuid>, bool) =
        sqlx::query_as("SELECT project_id, is_archived FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
    if is_archived {
        return Err(conflict());
    }

    let mut users = Vec::with_capacity(input.user_ids.len());
    for raw in &input.user_ids {
        let uid = parse_id(raw, "/userIds")?;
        if !users.contains(&uid) {
            if !access::active(&mut tx, caller.org_id, uid).await? {
                return Err(invalid("/userIds"));
            }
            // Private projects do not admit non-members as watchers.
            if let Some(pid) = project_id {
                let (vis, is_member): (String, bool) = sqlx::query_as(
                    "SELECT p.visibility,
                        (p.lead_id = $3 OR EXISTS (
                            SELECT 1 FROM task_project_members m
                            WHERE m.org_id = p.org_id AND m.project_id = p.id AND m.user_id = $3
                        ))
                     FROM task_projects p WHERE p.org_id = $1 AND p.id = $2",
                )
                .bind(caller.org_id)
                .bind(pid)
                .bind(uid)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
                if vis == "private" && !is_member {
                    return Err(conflict());
                }
            }
            users.push(uid);
        }
    }

    sqlx::query("DELETE FROM work_watchers WHERE org_id = $1 AND item_id = $2")
        .bind(caller.org_id)
        .bind(item_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    for uid in &users {
        sqlx::query(
            "INSERT INTO work_watchers (id, org_id, item_id, user_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(item_id)
        .bind(uid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    caller
        .audit(
            &mut tx,
            "work.item_watchers_changed",
            "work_item",
            item_id,
            serde_json::json!({ "count": users.len() }),
        )
        .await?;

    let mut user_ids: Vec<String> = users.into_iter().map(|u| u.to_string()).collect();
    user_ids.sort();
    tx.commit().await.map_err(db)?;
    Ok(WorkWatchers {
        item_id: item_id.to_string(),
        user_ids,
    })
}

#[derive(sqlx::FromRow)]
struct HistoryRow {
    id: String,
    item_id: String,
    actor_id: String,
    event: String,
    version: i64,
    reason: Option<String>,
    comment_id: Option<String>,
    request_id: Option<String>,
    created_at: String,
}

/// Lists paginated append-only history events for an authorized work item.
pub async fn list_history(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    page: PageQuery,
) -> Result<Page<WorkHistoryEntry>> {
    let (cursor, limit) = page.bounds()?;
    let mut tx = begin(pool, caller, false).await?;
    access::item(&mut tx, caller, item_id, false).await?;

    let sql = format!(
        "SELECT id::text, item_id::text, actor_id::text, event, version, reason, comment_id::text,
            payload->>'requestId' AS request_id,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at
         FROM work_history
         WHERE org_id = $1 AND item_id = $2 AND id > $3
         ORDER BY id
         LIMIT $4"
    );
    let rows: Vec<HistoryRow> = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(cursor)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;

    let mut entries = Vec::with_capacity(rows.len());
    for r in rows {
        let is_approval = matches!(
            r.event.as_str(),
            "approval_requested" | "approval_decided" | "approval_resubmitted"
        );
        let reason = if is_approval {
            let readable = match r
                .request_id
                .as_deref()
                .and_then(|raw| Uuid::parse_str(raw).ok())
            {
                Some(request_id) => {
                    crate::delivery::requests::request_readable(&mut tx, caller, request_id).await?
                }
                None => false,
            };
            if readable { r.reason } else { None }
        } else {
            r.reason
        };
        entries.push(WorkHistoryEntry {
            id: r.id,
            item_id: r.item_id,
            actor_id: r.actor_id,
            event: r.event,
            version: r.version,
            reason,
            comment_id: r.comment_id,
            created_at: r.created_at,
        });
    }
    Ok(Page::new(entries, limit, |h| h.id.clone()))
}

#[derive(sqlx::FromRow)]
struct ChecklistEntryRow {
    id: String,
    item_id: String,
    position: i32,
    text: String,
    is_done: bool,
    promoted_item_id: Option<String>,
    created_at: String,
    updated_at: String,
}

impl From<ChecklistEntryRow> for ChecklistEntry {
    fn from(r: ChecklistEntryRow) -> Self {
        Self {
            id: r.id,
            item_id: r.item_id,
            position: r.position,
            text: r.text,
            is_done: r.is_done,
            promoted_item_id: r.promoted_item_id,
            created_at: r.created_at,
            updated_at: r.updated_at,
        }
    }
}

/// Appends a checklist entry to a work item and bumps its version.
pub async fn add_checklist_entry(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    idempotency_key: Option<&str>,
    input: NewChecklistEntry,
) -> Result<ChecklistEntry> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    let text = input.text.trim();
    let len = text.chars().count();
    if !(1..=160).contains(&len) {
        return Err(invalid("/text"));
    }

    let route = format!("/work-items/{item_id}/checklist");
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, &route, k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<ChecklistEntry>(&mut tx).await?
    {
        access::item(&mut tx, caller, item_id, false).await?;
        return Ok(saved);
    }

    access::item(&mut tx, caller, item_id, true).await?;
    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if is_archived || version != input.expected_version {
        return Err(conflict());
    }

    let (count, next_pos): (i64, i32) = sqlx::query_as(
        "SELECT COUNT(*), COALESCE(MAX(position) + 1, 0) FROM checklist_entries WHERE org_id = $1 AND item_id = $2",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if count >= 100 {
        return Err(conflict());
    }

    let updated = sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let id = Uuid::now_v7();
    let sql = format!(
        "INSERT INTO checklist_entries (id, org_id, item_id, position, text)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id::text, item_id::text, position, text, is_done, promoted_item_id::text,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at"
    );
    let row: ChecklistEntryRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(id)
        .bind(caller.org_id)
        .bind(item_id)
        .bind(next_pos)
        .bind(text)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let entry = ChecklistEntry::from(row);

    caller
        .audit(
            &mut tx,
            "work.checklist_added",
            "work_item",
            item_id,
            serde_json::json!({ "entryId": id }),
        )
        .await?;
    if let Some(ref r) = receipt {
        r.save(&mut tx, &entry).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok(entry)
}

/// Edits an unpromoted checklist entry (`text` and/or `isDone`).
pub async fn patch_checklist_entry(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    entry_id: Uuid,
    input: PatchChecklistEntry,
) -> Result<ChecklistEntry> {
    if input.expected_version <= 0 {
        return Err(invalid("/expectedVersion"));
    }
    if input.text.is_none() && input.is_done.is_none() {
        return Err(invalid("/"));
    }
    let next_text = input
        .text
        .as_deref()
        .map(|raw| {
            let t = raw.trim();
            let len = t.chars().count();
            if !(1..=160).contains(&len) {
                Err(invalid("/text"))
            } else {
                Ok(t.to_owned())
            }
        })
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    access::item(&mut tx, caller, item_id, true).await?;

    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if is_archived || version != input.expected_version {
        return Err(conflict());
    }

    let (cur_text, cur_done, promoted): (String, bool, Option<Uuid>) = sqlx::query_as(
        "SELECT text, is_done, promoted_item_id FROM checklist_entries
         WHERE org_id = $1 AND item_id = $2 AND id = $3 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(entry_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    if promoted.is_some() {
        return Err(conflict());
    }

    let updated = sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(input.expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if updated.rows_affected() != 1 {
        return Err(conflict());
    }

    let sql = format!(
        "UPDATE checklist_entries
         SET text = $4, is_done = $5, updated_at = now()
         WHERE org_id = $1 AND item_id = $2 AND id = $3
         RETURNING id::text, item_id::text, position, text, is_done, promoted_item_id::text,
            to_char(created_at AT TIME ZONE 'UTC', '{TS_FMT}') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', '{TS_FMT}') AS updated_at"
    );
    let row: ChecklistEntryRow = sqlx::query_as(AssertSqlSafe(sql.as_str()))
        .bind(caller.org_id)
        .bind(item_id)
        .bind(entry_id)
        .bind(next_text.as_deref().unwrap_or(&cur_text))
        .bind(input.is_done.unwrap_or(cur_done))
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;

    caller
        .audit(
            &mut tx,
            "work.checklist_updated",
            "work_item",
            item_id,
            serde_json::json!({ "entryId": entry_id }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(ChecklistEntry::from(row))
}

/// Deletes an unpromoted checklist entry.
pub async fn delete_checklist_entry(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    entry_id: Uuid,
    expected_version: i64,
) -> Result<()> {
    if expected_version <= 0 {
        return Err(invalid("expectedVersion"));
    }
    let mut tx = begin(pool, caller, true).await?;
    access::item(&mut tx, caller, item_id, true).await?;

    let (version, is_archived): (i64, bool) = sqlx::query_as(
        "SELECT version, is_archived FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if is_archived || version != expected_version {
        return Err(conflict());
    }

    let promoted: Option<Uuid> = sqlx::query_scalar(
        "SELECT promoted_item_id FROM checklist_entries
         WHERE org_id = $1 AND item_id = $2 AND id = $3 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(entry_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;
    if promoted.is_some() {
        return Err(conflict());
    }

    sqlx::query("DELETE FROM checklist_entries WHERE org_id = $1 AND item_id = $2 AND id = $3")
        .bind(caller.org_id)
        .bind(item_id)
        .bind(entry_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

    sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(expected_version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    caller
        .audit(
            &mut tx,
            "work.checklist_deleted",
            "work_item",
            item_id,
            serde_json::json!({ "entryId": entry_id }),
        )
        .await?;
    tx.commit().await.map_err(db)?;
    Ok(())
}

/// Atomically promotes an incomplete checklist entry into a new child Task (idempotent on retry).
/// Returns `(created_now, child_detail)`.
pub async fn promote_checklist_entry(
    pool: &PgPool,
    caller: &Caller,
    item_id: Uuid,
    entry_id: Uuid,
    idempotency_key: Option<&str>,
    input: PromoteChecklistRequest,
) -> Result<(bool, WorkItemDetail)> {
    if input.expected_version.is_some_and(|v| v <= 0) {
        return Err(invalid("/expectedVersion"));
    }
    let route = format!("/work-items/{item_id}/checklist/{entry_id}/promote");
    let receipt = idempotency_key
        .map(|k| Receipt::new(caller, &route, k, &input))
        .transpose()?;

    let mut tx = begin(pool, caller, true).await?;
    if let Some(ref r) = receipt
        && let Some(saved) = r.replay::<WorkItemDetail>(&mut tx).await?
    {
        return Ok((
            false,
            super::detail::replay_detail(&mut tx, caller, saved).await?,
        ));
    }
    if caller.is_guest() {
        return Err(denied());
    }
    access::item(&mut tx, caller, item_id, true).await?;

    let (text, is_done, promoted_item_id): (String, bool, Option<Uuid>) = sqlx::query_as(
        "SELECT text, is_done, promoted_item_id FROM checklist_entries
         WHERE org_id = $1 AND item_id = $2 AND id = $3 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(entry_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(missing)?;

    // Business-level idempotency: retrying promotion of an already promoted entry returns the same child.
    if let Some(existing_child_id) = promoted_item_id {
        access::item(&mut tx, caller, existing_child_id, false).await?;
        let detail = query::load_detail(&mut tx, caller, existing_child_id).await?;
        if let Some(ref r) = receipt {
            r.save(&mut tx, &detail).await?;
        }
        tx.commit().await.map_err(db)?;
        return Ok((false, detail));
    }

    if is_done {
        return Err(conflict());
    }

    #[derive(sqlx::FromRow)]
    struct PromoteParentRow {
        version: i64,
        type_key: String,
        category: String,
        priority: String,
        project_id: Option<Uuid>,
        team_id: Option<Uuid>,
        assignee_id: Option<Uuid>,
        due_on: Option<String>,
        is_archived: bool,
    }

    // Lock the parent's current team FOR KEY SHARE before locking the parent task row so
    // inserting a child with parent.team_id cannot deadlock against concurrent team deletion.
    let pre_team: Option<Uuid> =
        sqlx::query_scalar("SELECT team_id FROM tasks WHERE org_id = $1 AND id = $2")
            .bind(caller.org_id)
            .bind(item_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .flatten();
    if let Some(tid) = pre_team {
        let _ = sqlx::query_scalar::<_, i32>(
            "SELECT 1 FROM teams WHERE org_id = $1 AND id = $2 FOR KEY SHARE",
        )
        .bind(caller.org_id)
        .bind(tid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
    }

    let parent: PromoteParentRow = sqlx::query_as(
        "SELECT version, type_key, category, priority, project_id, team_id, assignee_id,
            to_char(due_on, 'YYYY-MM-DD') AS due_on, is_archived
         FROM tasks WHERE org_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;

    if parent.is_archived || parent.type_key == "approval" {
        return Err(conflict());
    }
    if input.expected_version.is_some_and(|v| v != parent.version) {
        return Err(conflict());
    }
    if matches!(parent.category.as_str(), "done" | "declined") && parent.type_key != "epic" {
        return Err(conflict());
    }
    if item_depth(&mut tx, caller.org_id, item_id).await? > 1 {
        return Err(conflict());
    }

    let prefix = match parent.project_id {
        Some(pid) => project_key_checked(&mut tx, caller, pid, true).await?,
        None => "WRK".to_owned(),
    };
    let child_id = Uuid::now_v7();
    let child_key = next_key(&mut tx, caller.org_id, &prefix).await?;

    sqlx::query(
        "INSERT INTO tasks (
            id, org_id, key, title, type_key, category, priority,
            parent_id, project_id, team_id, assignee_id, reporter_id, due_on
         ) VALUES (
            $1, $2, $3, $4, 'task', 'todo', $5,
            $6, $7, $8, $9, $10, $11::text::date
         )",
    )
    .bind(child_id)
    .bind(caller.org_id)
    .bind(&child_key)
    .bind(&text)
    .bind(&parent.priority)
    .bind(item_id)
    .bind(parent.project_id)
    .bind(parent.team_id)
    .bind(parent.assignee_id)
    .bind(caller.user_id)
    .bind(&parent.due_on)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    // Copy active (non-archived) direct product links from parent to the promoted task.
    let active_products: Vec<Uuid> = sqlx::query_scalar(
        "SELECT wp.product_id FROM work_products wp
         JOIN products p ON p.org_id = wp.org_id AND p.id = wp.product_id
         WHERE wp.org_id = $1 AND wp.item_id = $2 AND NOT p.is_archived",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    for pid in active_products {
        sqlx::query(
            "INSERT INTO work_products (id, org_id, item_id, product_id) VALUES ($1, $2, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(child_id)
        .bind(pid)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    }

    sqlx::query(
        "UPDATE checklist_entries SET promoted_item_id = $4, updated_at = now()
         WHERE org_id = $1 AND item_id = $2 AND id = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(entry_id)
    .bind(child_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    sqlx::query(
        "UPDATE tasks SET version = version + 1, updated_at = now()
         WHERE org_id = $1 AND id = $2 AND version = $3",
    )
    .bind(caller.org_id)
    .bind(item_id)
    .bind(parent.version)
    .execute(&mut *tx)
    .await
    .map_err(db)?;

    recompute_epic_category(&mut tx, caller.org_id, item_id).await?;

    if let Some(aid) = parent.assignee_id {
        crate::items::events::emit_item_assigned_if_readable(
            &mut tx,
            caller.org_id,
            child_id,
            caller.user_id,
            aid,
            1,
        )
        .await?;
    }

    record_history(
        &mut tx,
        caller.org_id,
        child_id,
        caller.user_id,
        "created",
        1,
        None,
        None,
        serde_json::json!({ "promotedFromItemId": item_id, "entryId": entry_id }),
    )
    .await?;
    record_history(
        &mut tx,
        caller.org_id,
        item_id,
        caller.user_id,
        "checklist_promoted",
        parent.version + 1,
        None,
        None,
        serde_json::json!({ "entryId": entry_id, "promotedItemId": child_id }),
    )
    .await?;
    caller
        .audit(
            &mut tx,
            "work.checklist_promoted",
            "work_item",
            item_id,
            serde_json::json!({ "entryId": entry_id, "promotedItemId": child_id }),
        )
        .await?;

    let detail = query::load_detail(&mut tx, caller, child_id).await?;
    if let Some(ref r) = receipt {
        r.save(&mut tx, &detail).await?;
    }
    tx.commit().await.map_err(db)?;
    Ok((true, detail))
}
