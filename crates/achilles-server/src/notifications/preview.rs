//! Notification previews of stored messages. The attachment wording lives in
//! `achilles_message::preview`, shared with quote snippets (docs/notifications.md, "Previews of
//! attachment-only messages"). This file reads the attachments of a stored message.

use achilles_message::preview::attachment_preview;
use achilles_notify::{SourceError, trim_preview};
use sqlx::PgConnection;
use uuid::Uuid;

/// The preview of a targeted event: the event's own `preview`, or the message's attachments when
/// the event's preview is null.
pub(super) async fn event_preview(
    conn: &mut PgConnection,
    preview: Option<&str>,
    message_id: Uuid,
) -> Result<Option<String>, SourceError> {
    match preview {
        Some(text) => Ok(trim_preview(text)),
        None => message_attachment_preview(conn, message_id).await,
    }
}

/// The attachment preview of a stored message, by its attachments in position order.
async fn message_attachment_preview(
    conn: &mut PgConnection,
    message_id: Uuid,
) -> Result<Option<String>, SourceError> {
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT b.filename, b.content_type \
         FROM message_attachments ma \
         JOIN blobs b ON b.id = ma.blob_id \
         WHERE ma.message_id = $1 \
         ORDER BY ma.position",
    )
    .bind(message_id)
    .fetch_all(conn)
    .await?;
    let refs: Vec<(&str, &str)> = rows
        .iter()
        .map(|(filename, content_type)| (filename.as_str(), content_type.as_str()))
        .collect();
    Ok(attachment_preview(&refs))
}
