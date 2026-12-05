//! Notification previews for attachments. A message with a blank body and files previews the files
//! instead; the table is in docs/notifications.md ("Previews of attachment-only messages").

use achilles_notify::{SourceError, trim_preview};
use sqlx::PgConnection;
use uuid::Uuid;

/// Previews a message's attachments given as `(filename, content_type)` in message order. `None`
/// when there are none. The text is cut to 140 characters.
pub(crate) fn attachment_preview(attachments: &[(&str, &str)]) -> Option<String> {
    let count = attachments.len();
    let text = match attachments {
        [] => return None,
        [(filename, content_type)] if !is_image(content_type) => {
            format!("Sent a file: {filename}")
        }
        _ if attachments
            .iter()
            .all(|(_, content_type)| is_image(content_type)) =>
        {
            if count == 1 {
                "Sent an image".to_owned()
            } else {
                format!("Sent {count} images")
            }
        }
        _ => format!("Sent {count} files"),
    };
    trim_preview(&text)
}

fn is_image(content_type: &str) -> bool {
    content_type.starts_with("image/")
}

/// The preview of a message's body, or of its attachments when the body is blank.
pub(super) fn body_preview_or_attachments(
    body: &str,
    attachments: &[(&str, &str)],
) -> Option<String> {
    trim_preview(body).or_else(|| attachment_preview(attachments))
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_preview_follows_the_table() {
        assert_eq!(
            attachment_preview(&[("plan.pdf", "application/pdf")]),
            Some("Sent a file: plan.pdf".to_owned())
        );
        assert_eq!(
            attachment_preview(&[("a.png", "image/png")]),
            Some("Sent an image".to_owned())
        );
        assert_eq!(
            attachment_preview(&[("a.png", "image/png"), ("b.jpg", "image/jpeg")]),
            Some("Sent 2 images".to_owned())
        );
        assert_eq!(
            attachment_preview(&[("plan.pdf", "application/pdf"), ("a.png", "image/png")]),
            Some("Sent 2 files".to_owned())
        );
        assert_eq!(attachment_preview(&[]), None);
    }

    #[test]
    fn body_wins_over_attachments_and_blank_body_falls_back() {
        let files = [("plan.pdf", "application/pdf")];
        assert_eq!(
            body_preview_or_attachments("  hello  ", &files),
            Some("hello".to_owned())
        );
        assert_eq!(
            body_preview_or_attachments("   ", &files),
            Some("Sent a file: plan.pdf".to_owned())
        );
        assert_eq!(body_preview_or_attachments("", &[]), None);
    }
}
