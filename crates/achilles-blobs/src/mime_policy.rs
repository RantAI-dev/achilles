//! Two-stage MIME allowlist (docs/ARCHITECTURE.md §6.1): [`storage_content_type`] neutralises
//! the type stored in S3 at upload, while [`response_content_type`] and [`clamp_disposition`]
//! decide what a presigned download may claim and whether it may render inline.
//!
//! The stored type is the declared type only when it is one of the thirteen storage types;
//! anything else (HTML, SVG, ZIP, ...) is stored as [`OCTET_STREAM`]. A download may claim a
//! preview type only when the sniffed type proves it, and may render inline only for the eleven
//! inline-safe types, never PDF.

use crate::validation::ContentDisposition;

/// Media type stored and served whenever no allowlisted type applies.
pub const OCTET_STREAM: &str = "application/octet-stream";

/// The thirteen types stored under their declared name at upload. `audio/mp4` and `audio/webm`
/// are voice recordings; the sniff narrows a container to them only when it holds audio alone.
pub const STORAGE_ALLOWLIST: [&str; 13] = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "application/pdf",
    "video/mp4",
    "video/webm",
    "audio/mp4",
    "audio/webm",
    "audio/mpeg",
    "audio/ogg",
    "audio/wav",
    "text/plain",
];

/// The twelve types a download may claim: the storage list minus `text/plain`.
pub const PREVIEW_ALLOWLIST: [&str; 12] = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "application/pdf",
    "video/mp4",
    "video/webm",
    "audio/mp4",
    "audio/webm",
    "audio/mpeg",
    "audio/ogg",
    "audio/wav",
];

/// The eleven types allowed to render inline: the preview list minus `application/pdf`.
pub const INLINE_SAFE_ALLOWLIST: [&str; 11] = [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "video/mp4",
    "video/webm",
    "audio/mp4",
    "audio/webm",
    "audio/mpeg",
    "audio/ogg",
    "audio/wav",
];

/// Returns `declared` when it is a storage type, else [`OCTET_STREAM`].
#[must_use]
pub fn storage_content_type(declared: &str) -> &str {
    if STORAGE_ALLOWLIST.contains(&declared) {
        declared
    } else {
        OCTET_STREAM
    }
}

/// Returns the `response-content-type` a presigned download may sign.
///
/// With `use_detected` false the declared type is signed only when the sniffed type is a
/// preview type and matches it. With `use_detected` true (Drive preview) the sniffed type is
/// signed whenever it is a preview type. Everything else is [`OCTET_STREAM`].
#[must_use]
pub fn response_content_type<'a>(
    declared: &'a str,
    detected: Option<&'a str>,
    use_detected: bool,
) -> &'a str {
    if use_detected {
        match detected {
            Some(kind) if PREVIEW_ALLOWLIST.contains(&kind) => kind,
            _ => OCTET_STREAM,
        }
    } else {
        match detected {
            Some(kind) if PREVIEW_ALLOWLIST.contains(&kind) && kind == declared => declared,
            _ => OCTET_STREAM,
        }
    }
}

/// Returns `requested` only when it is `Inline` and `detected` is inline-safe, else `Attachment`.
#[must_use]
pub fn clamp_disposition(
    requested: ContentDisposition,
    detected: Option<&str>,
) -> ContentDisposition {
    match (requested, detected) {
        (ContentDisposition::Inline, Some(kind)) if INLINE_SAFE_ALLOWLIST.contains(&kind) => {
            ContentDisposition::Inline
        }
        _ => ContentDisposition::Attachment,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;
    use crate::validation::ContentDisposition::{Attachment, Inline};

    #[test]
    fn storage_keeps_exactly_the_thirteen_types() {
        for kept in STORAGE_ALLOWLIST {
            assert_eq!(storage_content_type(kept), kept, "{kept}");
        }
        for neutral in [
            "text/html",
            "image/svg+xml",
            "application/zip",
            "application/xhtml+xml",
            "text/xml",
            "application/octet-stream",
            "application/json",
            "",
        ] {
            assert_eq!(storage_content_type(neutral), OCTET_STREAM, "{neutral}");
        }
    }

    #[test]
    fn preview_and_inline_lists_are_the_storage_list_narrowed() {
        assert_eq!(STORAGE_ALLOWLIST.len(), 13);
        assert_eq!(PREVIEW_ALLOWLIST.len(), 12);
        assert_eq!(INLINE_SAFE_ALLOWLIST.len(), 11);
        assert!(STORAGE_ALLOWLIST.contains(&"text/plain"));
        assert!(!PREVIEW_ALLOWLIST.contains(&"text/plain"));
        assert!(PREVIEW_ALLOWLIST.contains(&"application/pdf"));
        assert!(!INLINE_SAFE_ALLOWLIST.contains(&"application/pdf"));
        for kind in INLINE_SAFE_ALLOWLIST {
            assert!(PREVIEW_ALLOWLIST.contains(&kind), "{kind}");
        }
        for kind in PREVIEW_ALLOWLIST {
            assert!(STORAGE_ALLOWLIST.contains(&kind), "{kind}");
        }
    }

    #[test]
    fn response_type_without_detected_mode_needs_a_matching_preview_sniff() {
        for kind in PREVIEW_ALLOWLIST {
            assert_eq!(
                response_content_type(kind, Some(kind), false),
                kind,
                "{kind}"
            );
        }
        // Declared and detected disagree: the claim is refused.
        assert_eq!(
            response_content_type("image/png", Some("image/jpeg"), false),
            OCTET_STREAM
        );
        // A sniffed type outside the preview list never signs, even when declared matches.
        for kind in ["text/plain", "application/zip", "text/html"] {
            assert_eq!(
                response_content_type(kind, Some(kind), false),
                OCTET_STREAM,
                "{kind}"
            );
        }
        assert_eq!(
            response_content_type("image/png", None, false),
            OCTET_STREAM
        );
    }

    #[test]
    fn response_type_with_detected_mode_signs_any_preview_sniff() {
        for kind in PREVIEW_ALLOWLIST {
            assert_eq!(
                response_content_type("application/octet-stream", Some(kind), true),
                kind,
                "{kind}"
            );
        }
        assert_eq!(
            response_content_type("image/png", Some("text/plain"), true),
            OCTET_STREAM
        );
        assert_eq!(
            response_content_type("image/png", Some("application/zip"), true),
            OCTET_STREAM
        );
        assert_eq!(response_content_type("image/png", None, true), OCTET_STREAM);
    }

    #[test]
    fn voice_recordings_keep_their_audio_type_through_storage_and_serving() {
        for kind in ["audio/mp4", "audio/webm"] {
            assert_eq!(storage_content_type(kind), kind);
            assert_eq!(response_content_type(kind, Some(kind), false), kind);
            assert_eq!(clamp_disposition(Inline, Some(kind)), Inline);
        }
        // A `.webm` sniffed as a video container never signs as the declared audio type.
        assert_eq!(
            response_content_type("audio/webm", Some("video/webm"), false),
            OCTET_STREAM
        );
    }

    #[test]
    fn inline_survives_only_for_the_eleven_safe_types() {
        for kind in INLINE_SAFE_ALLOWLIST {
            assert_eq!(clamp_disposition(Inline, Some(kind)), Inline, "{kind}");
        }
        for kind in [
            Some("application/pdf"),
            Some("text/plain"),
            Some("application/zip"),
            Some("text/html"),
            None,
        ] {
            assert_eq!(clamp_disposition(Inline, kind), Attachment, "{kind:?}");
        }
        assert_eq!(clamp_disposition(Attachment, Some("image/png")), Attachment);
        assert_eq!(clamp_disposition(Attachment, None), Attachment);
    }
}
