//! SQL queries for Urgent/Buzz records, receipts, and the pending buzz inbox.

use std::collections::HashMap;

use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use crate::cursor_w2::PendingBuzzCursor;
use crate::error::MessageError;
use crate::types::{Buzz, BuzzRecipient, PendingBuzz, event_preview};

pub(crate) async fn fetch_buzz_by_id(
    conn: &mut PgConnection,
    buzz_id: Uuid,
    message_seq: i64,
) -> Result<Option<Buzz>, MessageError> {
    let maybe_row = sqlx::query(
        "SELECT id, conversation_id, message_id, sender_id, is_all, \
                to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
         FROM message_buzzes \
         WHERE id = $1",
    )
    .bind(buzz_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = maybe_row else {
        return Ok(None);
    };

    let recipients = fetch_recipients_for_buzzes(conn, &[buzz_id], message_seq)
        .await?
        .remove(&buzz_id)
        .unwrap_or_default();

    Ok(Some(Buzz {
        id: row.try_get("id")?,
        conversation_id: row.try_get("conversation_id")?,
        message_id: row.try_get("message_id")?,
        sender_id: row.try_get("sender_id")?,
        is_all: row.try_get("is_all")?,
        created_at: row.try_get("created_at")?,
        recipients,
    }))
}

pub(crate) async fn list_message_buzzes(
    pool: &PgPool,
    conversation_id: Uuid,
    message_id: Uuid,
    caller_org_id: Uuid,
    caller_user_id: Uuid,
) -> Result<Vec<Buzz>, MessageError> {
    let (msg_seq, sender_id) = sqlx::query_as::<_, (i64, Uuid)>(
        "SELECT seq, sender_id \
         FROM messages \
         WHERE conversation_id = $1 AND id = $2",
    )
    .bind(conversation_id)
    .bind(message_id)
    .fetch_optional(pool)
    .await?
    .ok_or(MessageError::NotFound)?;

    let is_sender = sender_id == caller_user_id;
    let buzz_rows = if is_sender {
        sqlx::query(
            "SELECT id, conversation_id, message_id, sender_id, is_all, \
                    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
             FROM message_buzzes \
             WHERE conversation_id = $1 AND message_id = $2 \
             ORDER BY id ASC",
        )
        .bind(conversation_id)
        .bind(message_id)
        .fetch_all(pool)
        .await?
    } else {
        // Non-sender members can only read buzzes where they hold a recipient row newer than
        // their current roster row (docs/chat.md, PR3a).
        let rows = sqlx::query(
            "SELECT mb.id, mb.conversation_id, mb.message_id, mb.sender_id, mb.is_all, \
                    to_char(mb.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
             FROM message_buzzes mb \
             WHERE mb.conversation_id = $1 \
               AND mb.message_id = $2 \
               AND EXISTS ( \
                   SELECT 1 \
                   FROM message_buzz_recipients mbr \
                   JOIN conversation_members cm \
                     ON cm.conversation_id = mbr.conversation_id \
                    AND cm.org_id = mbr.org_id \
                    AND cm.user_id = mbr.user_id \
                   WHERE mbr.buzz_id = mb.id \
                     AND mbr.org_id = $3 \
                     AND mbr.user_id = $4 \
                     AND mbr.created_at >= cm.created_at \
               ) \
             ORDER BY mb.id ASC",
        )
        .bind(conversation_id)
        .bind(message_id)
        .bind(caller_org_id)
        .bind(caller_user_id)
        .fetch_all(pool)
        .await?;
        if rows.is_empty() {
            return Err(MessageError::NotFound);
        }
        rows
    };

    if buzz_rows.is_empty() {
        return Ok(Vec::new());
    }

    let buzz_ids: Vec<Uuid> = buzz_rows
        .iter()
        .map(|row| row.try_get("id"))
        .collect::<Result<Vec<Uuid>, _>>()?;

    let mut conn = pool.acquire().await?;
    let mut rec_map = fetch_recipients_for_buzzes(&mut conn, &buzz_ids, msg_seq).await?;

    let mut out = Vec::with_capacity(buzz_rows.len());
    for row in buzz_rows {
        let id: Uuid = row.try_get("id")?;
        out.push(Buzz {
            id,
            conversation_id: row.try_get("conversation_id")?,
            message_id: row.try_get("message_id")?,
            sender_id: row.try_get("sender_id")?,
            is_all: row.try_get("is_all")?,
            created_at: row.try_get("created_at")?,
            recipients: rec_map.remove(&id).unwrap_or_default(),
        });
    }
    Ok(out)
}

async fn fetch_recipients_for_buzzes(
    conn: &mut PgConnection,
    buzz_ids: &[Uuid],
    message_seq: i64,
) -> Result<HashMap<Uuid, Vec<BuzzRecipient>>, MessageError> {
    let mut map: HashMap<Uuid, Vec<BuzzRecipient>> = HashMap::new();
    if buzz_ids.is_empty() {
        return Ok(map);
    }

    let rows = sqlx::query(
        "SELECT mbr.buzz_id, \
                mbr.user_id, \
                COALESCE(cm.last_read_seq >= $2, false) AS is_read, \
                to_char(mbr.acknowledged_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS acknowledged_at \
         FROM message_buzz_recipients mbr \
         LEFT JOIN conversation_members cm \
           ON cm.conversation_id = mbr.conversation_id \
          AND cm.org_id = mbr.org_id \
          AND cm.user_id = mbr.user_id \
         WHERE mbr.buzz_id = ANY($1) \
           AND (cm.created_at IS NULL OR mbr.created_at >= cm.created_at) \
         ORDER BY mbr.buzz_id ASC, mbr.user_id ASC",
    )
    .bind(buzz_ids)
    .bind(message_seq)
    .fetch_all(&mut *conn)
    .await?;

    for row in rows {
        let buzz_id: Uuid = row.try_get("buzz_id")?;
        map.entry(buzz_id).or_default().push(BuzzRecipient {
            user_id: row.try_get("user_id")?,
            is_read: row.try_get("is_read")?,
            acknowledged_at: row.try_get("acknowledged_at")?,
        });
    }
    Ok(map)
}

pub(crate) async fn list_pending_buzz_rows(
    pool: &PgPool,
    org_id: Uuid,
    user_id: Uuid,
    cursor: Option<&PendingBuzzCursor>,
    fetch_limit: i64,
) -> Result<Vec<(PendingBuzz, Uuid)>, MessageError> {
    let cursor_id = cursor.map(|c| c.id);
    let rows = sqlx::query(
        "SELECT mbr.id AS recipient_row_id, \
                mbr.buzz_id, \
                mbr.conversation_id, \
                mbr.message_id, \
                mb.sender_id, \
                m.body AS message_body, \
                to_char(mb.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
         FROM message_buzz_recipients mbr \
         JOIN message_buzzes mb ON mb.id = mbr.buzz_id \
         JOIN messages m ON m.conversation_id = mbr.conversation_id AND m.id = mbr.message_id \
         JOIN conversation_members cm \
           ON cm.conversation_id = mbr.conversation_id \
          AND cm.org_id = mbr.org_id \
          AND cm.user_id = mbr.user_id \
         JOIN org_members om ON om.org_id = cm.org_id AND om.user_id = cm.user_id \
         JOIN users u ON u.id = cm.user_id \
         WHERE mbr.org_id = $1 \
           AND mbr.user_id = $2 \
           AND mbr.acknowledged_at IS NULL \
           AND mbr.created_at >= cm.created_at \
           AND om.deactivated_at IS NULL \
           AND u.status = 'active' \
           AND EXISTS ( \
               SELECT 1 FROM permission_tuples pt \
               WHERE pt.org_id = cm.org_id \
                 AND pt.object_type = 'conversation' \
                 AND pt.object_id = cm.conversation_id \
                 AND pt.relation = 'member' \
                 AND pt.subject_type = CASE WHEN om.role = 'guest' THEN 'guest' ELSE 'user' END \
                 AND pt.subject_id = cm.user_id \
                 AND pt.subject_relation IS NULL \
           ) \
           AND ($3::uuid IS NULL OR mbr.id < $3::uuid) \
         ORDER BY mbr.id DESC \
         LIMIT $4",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(cursor_id)
    .bind(fetch_limit)
    .fetch_all(pool)
    .await?;

    rows.into_iter()
        .map(|row| {
            let recipient_row_id: Uuid = row.try_get("recipient_row_id")?;
            let message_body: String = row.try_get("message_body")?;
            Ok((
                PendingBuzz {
                    buzz_id: row.try_get("buzz_id")?,
                    conversation_id: row.try_get("conversation_id")?,
                    message_id: row.try_get("message_id")?,
                    sender_id: row.try_get("sender_id")?,
                    preview: event_preview(&message_body),
                    created_at: row.try_get("created_at")?,
                },
                recipient_row_id,
            ))
        })
        .collect()
}
