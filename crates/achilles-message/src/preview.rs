//! Attachment and body previews for notifications and quote snippets (docs/notifications.md,
//! "Previews of attachment-only messages"). The server's notification source and the quote summary
//! both call these, so the wording exists once.

use crate::types::event_preview;

/// Previews a message's attachments given as `(filename, content_type)` in message order. `None`
/// when there are none. The text is cut to 140 characters.
#[must_use]
pub fn attachment_preview(attachments: &[(&str, &str)]) -> Option<String> {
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
    event_preview(&text)
}

/// Whether a content type is an image (`image/*`).
pub(crate) fn is_image(content_type: &str) -> bool {
    content_type.starts_with("image/")
}

/// The preview of a message's body, or of its attachments when the body is blank.
#[must_use]
pub fn body_preview_or_attachments(body: &str, attachments: &[(&str, &str)]) -> Option<String> {
    event_preview(body).or_else(|| attachment_preview(attachments))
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
