//! W2-13 chat history visibility: the cut a row gets when it joins a channel, the viewer's cut,
//! and the unread count that leaves out hidden replies. A message is visible to a member when its
//! `thread_seq` and its `seq` are both above the member's `hidden_through_seq` (docs/chat.md).

use sqlx::{Executor, PgConnection, Postgres};
use uuid::Uuid;

use crate::error::MessageError;

/// The cut for a roster row inserted into an existing channel. The caller holds the channel
/// counter lock, so `last_seq` cannot move between this read and the insert. A channel with the
/// setting on gives 0 (full history); with it off, the counter's `last_seq` (history stays hidden).
pub(crate) async fn join_cut(
    conn: &mut PgConnection,
    conversation_id: Uuid,
) -> Result<i64, MessageError> {
    let (visible, last_seq) = sqlx::query_as::<_, (bool, i64)>(
        "SELECT c.history_visible_to_new_members, COALESCE(ccc.last_seq, 0) \
         FROM conversations c \
         LEFT JOIN chat_channel_counters ccc ON ccc.conversation_id = c.id \
         WHERE c.id = $1",
    )
    .bind(conversation_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(MessageError::NotFound)?;
    Ok(if visible { 0 } else { last_seq })
}

/// The viewer's current cut, or `None` when the viewer has no roster row.
pub(crate) async fn viewer_cut<'e, E>(
    executor: E,
    conversation_id: Uuid,
    org_id: Uuid,
    user_id: Uuid,
) -> Result<Option<i64>, MessageError>
where
    E: Executor<'e, Database = Postgres>,
{
    let cut = sqlx::query_scalar::<_, i64>(
        "SELECT hidden_through_seq FROM conversation_members \
         WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
    )
    .bind(conversation_id)
    .bind(org_id)
    .bind(user_id)
    .fetch_optional(executor)
    .await?;
    Ok(cut)
}

/// Unread messages for a member: `last_seq - last_read_seq`, less the replies to hidden roots
/// that arrived after the read cursor, since the member cannot see them.
pub(crate) async fn unread_count<'e, E>(
    executor: E,
    conversation_id: Uuid,
    last_seq: i64,
    last_read_seq: i64,
    cut: i64,
) -> Result<i64, MessageError>
where
    E: Executor<'e, Database = Postgres>,
{
    if cut == 0 {
        return Ok((last_seq - last_read_seq).max(0));
    }
    // Every counted row is a reply (`last_read_seq >= cut`); the `thread_root_id` predicate lets
    // the partial index idx_messages_conversation_id_seq_replies serve the count.
    let hidden = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*)::bigint FROM messages \
         WHERE conversation_id = $1 AND seq > $2 AND seq <= $3 AND thread_seq <= $4 \
           AND thread_root_id IS NOT NULL",
    )
    .bind(conversation_id)
    .bind(last_read_seq)
    .bind(last_seq)
    .bind(cut)
    .fetch_one(executor)
    .await?;
    Ok((last_seq - last_read_seq - hidden).max(0))
}

/// The caller's cut for a message route: `NotFound` when the caller has no roster row. Pass the
/// result to the message queries, so a message hidden by the cut reads as unknown (W2-13).
pub(crate) async fn caller_cut<'e, E>(
    executor: E,
    conversation_id: Uuid,
    caller: &crate::caller::Caller,
) -> Result<i64, MessageError>
where
    E: Executor<'e, Database = Postgres>,
{
    viewer_cut(executor, conversation_id, caller.org_id, caller.user_id)
        .await?
        .ok_or(MessageError::NotFound)
}

/// The members whose cut hides `message_id`: a buzz cannot reach them (W2-13).
pub(crate) async fn hidden_members<'e, E>(
    executor: E,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Result<std::collections::HashSet<Uuid>, MessageError>
where
    E: Executor<'e, Database = Postgres>,
{
    let users = sqlx::query_scalar::<_, Uuid>(
        "SELECT cm.user_id \
         FROM conversation_members cm \
         JOIN messages m ON m.conversation_id = cm.conversation_id AND m.id = $2 \
         WHERE cm.conversation_id = $1 \
           AND (m.seq <= cm.hidden_through_seq OR m.thread_seq <= cm.hidden_through_seq)",
    )
    .bind(conversation_id)
    .bind(message_id)
    .fetch_all(executor)
    .await?;
    Ok(users.into_iter().collect())
}
