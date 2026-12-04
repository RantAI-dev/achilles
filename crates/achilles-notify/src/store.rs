//! PostgreSQL persistence for notifications, group bumps, recipient eligibility, and read state.

use std::time::SystemTime;

use achilles_core::time::format_ts;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::cursor::NotificationCursor;
use crate::error::NotifyError;
use crate::source::Draft;
use crate::time::ParsedInstant;
use crate::types::{Notification, NotificationTarget};

/// Raw database row projected from `notifications`.
#[derive(Clone, Debug)]
pub(crate) struct NotificationRow {
    pub id: Uuid,
    pub recipient_id: Uuid,
    pub kind: String,
    pub source: String,
    pub actor_id: Option<Uuid>,
    pub target_type: String,
    pub target_id: Uuid,
    pub target_parent_id: Option<Uuid>,
    pub preview: Option<String>,
    pub count: i32,
    pub is_read: bool,
    pub read_at: Option<String>,
    pub is_silent: bool,
    pub occurred_at: String,
    pub created_at: String,
    pub cursor_oa: String,
}

impl NotificationRow {
    pub fn into_wire(self, is_restricted: bool) -> Notification {
        if is_restricted {
            Notification {
                id: self.id.to_string(),
                recipient_id: self.recipient_id.to_string(),
                kind: self.kind,
                source: self.source,
                actor_id: None,
                target: None,
                preview: None,
                count: self.count,
                is_read: self.is_read,
                read_at: self.read_at,
                is_silent: self.is_silent,
                is_restricted: true,
                occurred_at: self.occurred_at,
                created_at: self.created_at,
            }
        } else {
            Notification {
                id: self.id.to_string(),
                recipient_id: self.recipient_id.to_string(),
                kind: self.kind,
                source: self.source,
                actor_id: self.actor_id.map(|id| id.to_string()),
                target: Some(NotificationTarget {
                    target_type: self.target_type,
                    id: self.target_id.to_string(),
                    parent_id: self.target_parent_id.map(|id| id.to_string()),
                }),
                preview: self.preview,
                count: self.count,
                is_read: self.is_read,
                read_at: self.read_at,
                is_silent: self.is_silent,
                is_restricted: false,
                occurred_at: self.occurred_at,
                created_at: self.created_at,
            }
        }
    }
}

pub(crate) enum UpsertOutcome {
    Created(NotificationRow),
    /// A group bump. `replaced_preview` is false when the bump's `group_seq` did not beat the
    /// stored one, so preview, actor and `group_seq` all stayed as they were.
    Updated {
        row: NotificationRow,
        replaced_preview: bool,
    },
}

macro_rules! notification_returning_sql {
    () => {
        "id, recipient_id, kind, source, actor_id, \
         target_type, target_id, target_parent_id, \
         preview, event_count, (read_at IS NOT NULL) AS is_read, \
         to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS read_at, \
         is_silent, \
         to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS occurred_at, \
         to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
         to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_oa"
    };
}

fn parse_notification_row(row: &sqlx::postgres::PgRow) -> Result<NotificationRow, sqlx::Error> {
    Ok(NotificationRow {
        id: row.try_get("id")?,
        recipient_id: row.try_get("recipient_id")?,
        kind: row.try_get("kind")?,
        source: row.try_get("source")?,
        actor_id: row.try_get("actor_id")?,
        target_type: row.try_get("target_type")?,
        target_id: row.try_get("target_id")?,
        target_parent_id: row.try_get("target_parent_id")?,
        preview: row.try_get("preview")?,
        count: row.try_get("event_count")?,
        is_read: row.try_get("is_read")?,
        read_at: row.try_get("read_at")?,
        is_silent: row.try_get("is_silent")?,
        occurred_at: row.try_get("occurred_at")?,
        created_at: row.try_get("created_at")?,
        cursor_oa: row.try_get("cursor_oa")?,
    })
}

pub(crate) async fn list_page<'e, E>(
    executor: E,
    org_id: Uuid,
    recipient_id: Uuid,
    unread_only: bool,
    cursor: Option<&NotificationCursor>,
    fetch_limit: i64,
) -> Result<Vec<NotificationRow>, NotifyError>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let cursor_oa = cursor.map(|c| c.oa.as_str());
    let cursor_id = cursor.map(|c| c.id);

    let sql = concat!(
        "SELECT ",
        notification_returning_sql!(),
        " FROM notifications \
          WHERE org_id = $1 \
            AND recipient_id = $2 \
            AND ($3::boolean = false OR read_at IS NULL) \
            AND ($4::timestamptz IS NULL OR (occurred_at, id) < ($4::timestamptz, $5::uuid)) \
          ORDER BY occurred_at DESC, id DESC \
          LIMIT $6"
    );

    let rows = sqlx::query(sql)
        .bind(org_id)
        .bind(recipient_id)
        .bind(unread_only)
        .bind(cursor_oa)
        .bind(cursor_id)
        .bind(fetch_limit)
        .fetch_all(executor)
        .await?;

    rows.iter()
        .map(parse_notification_row)
        .collect::<Result<Vec<_>, _>>()
        .map_err(NotifyError::from)
}

pub(crate) async fn count_unread<'e, E>(
    executor: E,
    org_id: Uuid,
    recipient_id: Uuid,
) -> Result<i64, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    sqlx::query_scalar(
        "SELECT COUNT(*)::bigint \
         FROM notifications \
         WHERE org_id = $1 AND recipient_id = $2 AND read_at IS NULL",
    )
    .bind(org_id)
    .bind(recipient_id)
    .fetch_one(executor)
    .await
}

pub(crate) async fn mark_one_read_in_tx(
    conn: &mut PgConnection,
    org_id: Uuid,
    recipient_id: Uuid,
    notification_id: Uuid,
) -> Result<Option<(bool, i64)>, NotifyError> {
    let maybe_is_read = sqlx::query_scalar::<_, bool>(
        "SELECT (read_at IS NOT NULL) \
         FROM notifications \
         WHERE id = $1 AND org_id = $2 AND recipient_id = $3 \
         FOR UPDATE",
    )
    .bind(notification_id)
    .bind(org_id)
    .bind(recipient_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(was_read) = maybe_is_read else {
        return Ok(None);
    };

    if was_read {
        return Ok(Some((false, 0)));
    }

    sqlx::query(
        "UPDATE notifications \
         SET read_at = now(), updated_at = now() \
         WHERE id = $1 AND org_id = $2 AND recipient_id = $3 AND read_at IS NULL",
    )
    .bind(notification_id)
    .bind(org_id)
    .bind(recipient_id)
    .execute(&mut *conn)
    .await?;

    let unread = count_unread(&mut *conn, org_id, recipient_id).await?;
    Ok(Some((true, unread)))
}

pub(crate) async fn mark_all_read_in_tx(
    conn: &mut PgConnection,
    org_id: Uuid,
    recipient_id: Uuid,
    up_to: Option<&ParsedInstant>,
) -> Result<i64, NotifyError> {
    sqlx::query(
        "UPDATE notifications \
         SET read_at = now(), updated_at = now() \
         WHERE org_id = $1 \
           AND recipient_id = $2 \
           AND read_at IS NULL \
           AND ($3::timestamptz IS NULL OR occurred_at <= $3::timestamptz)",
    )
    .bind(org_id)
    .bind(recipient_id)
    .bind(up_to.map(ParsedInstant::pg_utc))
    .execute(&mut *conn)
    .await?;

    let unread = count_unread(&mut *conn, org_id, recipient_id).await?;
    Ok(unread)
}

/// Returns `Some(role)` if `user_id` is an active member of `org_id` and `users.status = 'active'`.
pub(crate) async fn active_member_role(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT om.role \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         WHERE om.org_id = $1 \
           AND om.user_id = $2 \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active'",
    )
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await
}

pub(crate) async fn upsert_notification_in_tx(
    conn: &mut PgConnection,
    source: &str,
    source_event_id: Uuid,
    occurred_at: SystemTime,
    is_silent: bool,
    draft: &Draft,
) -> Result<Option<UpsertOutcome>, sqlx::Error> {
    let occurred_at_str = format_ts(occurred_at);
    let preview = draft
        .preview
        .as_deref()
        .and_then(crate::types::trim_preview);

    let Some(group_key) = draft.group_key.as_deref() else {
        let sql = concat!(
            "INSERT INTO notifications ( \
                 id, org_id, recipient_id, source, kind, actor_id, \
                 target_type, target_id, target_parent_id, preview, \
                 group_key, group_seq, event_count, source_event_id, \
                 is_silent, occurred_at \
             ) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, 1, $11, $12, $13::timestamptz) \
             ON CONFLICT (org_id, recipient_id, source, kind, source_event_id) DO NOTHING \
             RETURNING ",
            notification_returning_sql!()
        );
        let row = sqlx::query(sql)
            .bind(Uuid::now_v7())
            .bind(draft.recipient.org_id)
            .bind(draft.recipient.user_id)
            .bind(source)
            .bind(draft.kind)
            .bind(draft.actor_id)
            .bind(&draft.target.target_type)
            .bind(draft.target.id)
            .bind(draft.target.parent_id)
            .bind(preview)
            .bind(source_event_id)
            .bind(is_silent)
            .bind(&occurred_at_str)
            .fetch_optional(&mut *conn)
            .await?;

        return row
            .map(|r| parse_notification_row(&r).map(UpsertOutcome::Created))
            .transpose();
    };

    let already_ingested: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM notifications \
             WHERE org_id = $1 AND recipient_id = $2 AND source = $3 AND kind = $4 AND source_event_id = $5 \
         )",
    )
    .bind(draft.recipient.org_id)
    .bind(draft.recipient.user_id)
    .bind(source)
    .bind(draft.kind)
    .bind(source_event_id)
    .fetch_one(&mut *conn)
    .await?;

    if already_ingested {
        return Ok(None);
    }

    let open_group = sqlx::query(
        "SELECT id, group_seq \
         FROM notifications \
         WHERE org_id = $1 \
           AND recipient_id = $2 \
           AND source = $3 \
           AND kind = $4 \
           AND group_key = $5 \
           AND read_at IS NULL \
         FOR UPDATE",
    )
    .bind(draft.recipient.org_id)
    .bind(draft.recipient.user_id)
    .bind(source)
    .bind(draft.kind)
    .bind(group_key)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(existing) = open_group {
        let existing_id: Uuid = existing.try_get("id")?;
        let existing_seq: Option<i64> = existing.try_get("group_seq")?;
        let should_replace = match (draft.group_seq, existing_seq) {
            (Some(new_seq), Some(old_seq)) => new_seq > old_seq,
            (Some(_), None) => true,
            (None, _) => false,
        };

        let row = if should_replace {
            let sql = concat!(
                "UPDATE notifications \
                 SET event_count = event_count + 1, \
                     is_silent = $2, \
                     preview = $3, \
                     actor_id = $4, \
                     occurred_at = $5::timestamptz, \
                     group_seq = $6, \
                     source_event_id = $7, \
                     updated_at = now() \
                 WHERE id = $1 \
                 RETURNING ",
                notification_returning_sql!()
            );
            sqlx::query(sql)
                .bind(existing_id)
                .bind(is_silent)
                .bind(preview)
                .bind(draft.actor_id)
                .bind(&occurred_at_str)
                .bind(draft.group_seq)
                .bind(source_event_id)
                .fetch_one(&mut *conn)
                .await?
        } else {
            let sql = concat!(
                "UPDATE notifications \
                 SET event_count = event_count + 1, \
                     is_silent = $2, \
                     updated_at = now() \
                 WHERE id = $1 \
                 RETURNING ",
                notification_returning_sql!()
            );
            sqlx::query(sql)
                .bind(existing_id)
                .bind(is_silent)
                .fetch_one(&mut *conn)
                .await?
        };

        return Ok(Some(UpsertOutcome::Updated {
            row: parse_notification_row(&row)?,
            replaced_preview: should_replace,
        }));
    }

    let sql = concat!(
        "INSERT INTO notifications ( \
             id, org_id, recipient_id, source, kind, actor_id, \
             target_type, target_id, target_parent_id, preview, \
             group_key, group_seq, event_count, source_event_id, \
             is_silent, occurred_at \
         ) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15::timestamptz) \
         RETURNING ",
        notification_returning_sql!()
    );
    let row = sqlx::query(sql)
        .bind(Uuid::now_v7())
        .bind(draft.recipient.org_id)
        .bind(draft.recipient.user_id)
        .bind(source)
        .bind(draft.kind)
        .bind(draft.actor_id)
        .bind(&draft.target.target_type)
        .bind(draft.target.id)
        .bind(draft.target.parent_id)
        .bind(preview)
        .bind(group_key)
        .bind(draft.group_seq)
        .bind(source_event_id)
        .bind(is_silent)
        .bind(&occurred_at_str)
        .fetch_one(&mut *conn)
        .await?;

    Ok(Some(UpsertOutcome::Created(parse_notification_row(&row)?)))
}

pub(crate) async fn close_group_read_in_tx(
    conn: &mut PgConnection,
    org_id: Uuid,
    recipient_id: Uuid,
    source: &str,
    kind: &str,
    group_key: &str,
    up_to_seq: i64,
) -> Result<Vec<Uuid>, sqlx::Error> {
    sqlx::query_scalar(
        "UPDATE notifications \
         SET read_at = now(), updated_at = now() \
         WHERE org_id = $1 \
           AND recipient_id = $2 \
           AND source = $3 \
           AND kind = $4 \
           AND group_key = $5 \
           AND read_at IS NULL \
           AND (group_seq IS NULL OR group_seq <= $6) \
         RETURNING id",
    )
    .bind(org_id)
    .bind(recipient_id)
    .bind(source)
    .bind(kind)
    .bind(group_key)
    .bind(up_to_seq)
    .fetch_all(&mut *conn)
    .await
}
