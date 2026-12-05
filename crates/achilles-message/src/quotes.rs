//! Quote summaries (W2-17). A summary is rendered at read time for one reader: the reader's cut
//! decides whether the quoted message is available. Nothing is stored, so a summary never outlives
//! the quoted row's content.

use std::collections::HashMap;

use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::MessageError;
use crate::preview::{body_preview_or_attachments, is_image};
use crate::queries::hydrate_attachments;
use crate::types::{Attachment, Message, MessageKind, QuotedAttachmentKind, QuotedMessage};

/// The summaries of `quoted_ids` as a reader whose cut is `cut` sees them (0 for full history). A
/// quoted message the cut hides renders unavailable, and so does one that no longer resolves.
pub(crate) async fn quote_summaries(
    conn: &mut PgConnection,
    quoted_ids: &[Uuid],
    cut: i64,
) -> Result<HashMap<Uuid, QuotedMessage>, MessageError> {
    let mut out = HashMap::with_capacity(quoted_ids.len());
    if quoted_ids.is_empty() {
        return Ok(out);
    }

    let rows = sqlx::query_as::<
        _,
        (
            Uuid,
            i64,
            i64,
            Option<Uuid>,
            String,
            String,
            Uuid,
            String,
            String,
        ),
    >(
        "SELECT m.id, m.seq, m.thread_seq, m.thread_root_id, m.kind, m.body, m.sender_id, \
                u.display_name, \
                to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
         FROM messages m \
         JOIN users u ON u.id = m.sender_id \
         WHERE m.id = ANY($1)",
    )
    .bind(quoted_ids)
    .fetch_all(&mut *conn)
    .await?;

    // Attachments are read only for the quotes the reader can see, so a hidden message's content
    // never reaches this function's output.
    let visible: Vec<Uuid> = rows
        .iter()
        .filter(|row| row.1 > cut && row.2 > cut)
        .map(|row| row.0)
        .collect();
    let mut attachments = hydrate_attachments(&mut *conn, &visible).await?;

    for (id, seq, thread_seq, thread_root_id, kind, body, sender_id, sender_name, created_at) in
        rows
    {
        if seq <= cut || thread_seq <= cut {
            out.insert(id, QuotedMessage::unavailable());
            continue;
        }
        let files = attachments.remove(&id).unwrap_or_default();
        let refs: Vec<(&str, &str)> = files
            .iter()
            .map(|a| (a.filename.as_str(), a.content_type.as_str()))
            .collect();
        out.insert(
            id,
            QuotedMessage {
                message_id: Some(id),
                is_available: true,
                sender_id: Some(sender_id),
                sender_display_name: Some(sender_name),
                kind: MessageKind::parse(&kind),
                snippet: body_preview_or_attachments(&body, &refs),
                attachment_kind: attachment_kind(&files),
                attachment_count: Some(i64::try_from(files.len()).unwrap_or(i64::MAX)),
                seq: Some(seq),
                thread_root_id,
                created_at: Some(created_at),
            },
        );
    }
    Ok(out)
}

/// The summary of one quoted message for a reader with cut `cut`.
pub(crate) async fn quote_for_reader(
    conn: &mut PgConnection,
    quoted_id: Uuid,
    cut: i64,
) -> Result<QuotedMessage, MessageError> {
    Ok(quote_summaries(conn, &[quoted_id], cut)
        .await?
        .remove(&quoted_id)
        .unwrap_or_else(QuotedMessage::unavailable))
}

/// The message as the outbox stores it: its quote rendered with cut 0, because the dispatcher
/// replaces the summary for each recipient whose cut hides the quoted message (W2-13, W2-17).
pub(crate) async fn outbox_view(
    conn: &mut PgConnection,
    message: &Message,
) -> Result<Message, MessageError> {
    let mut view = message.clone();
    if message.quoted_message.is_none() {
        return Ok(view);
    }
    let reply_to: Option<Uuid> =
        sqlx::query_scalar("SELECT reply_to_message_id FROM messages WHERE id = $1")
            .bind(message.id)
            .fetch_optional(&mut *conn)
            .await?
            .flatten();
    view.quoted_message = match reply_to {
        Some(quoted_id) => Some(quote_for_reader(conn, quoted_id, 0).await?),
        None => None,
    };
    Ok(view)
}

/// `image` when every attachment is an image, `file` when any is not, and `None` with none.
fn attachment_kind(files: &[Attachment]) -> Option<QuotedAttachmentKind> {
    if files.is_empty() {
        None
    } else if files.iter().all(|a| is_image(&a.content_type)) {
        Some(QuotedAttachmentKind::Image)
    } else {
        Some(QuotedAttachmentKind::File)
    }
}
