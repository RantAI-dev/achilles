//! W4-12 acceptance: the two-stage MIME allowlist and the inline clamp (docs/ARCHITECTURE.md §6.1).

use achilles_blobs::ContentDisposition::{Attachment, Inline};
use achilles_blobs::mime_policy::{clamp_disposition, response_content_type, storage_content_type};
use achilles_blobs::sniff::detect_file;

const OCTET: &str = "application/octet-stream";

#[test]
fn upload_stage_keeps_only_the_eleven_storage_types() {
    for kept in [
        "image/gif",
        "application/pdf",
        "audio/wav",
        "video/webm",
        "text/plain",
    ] {
        assert_eq!(storage_content_type(kept), kept);
    }
    for neutral in [
        "text/html",
        "image/svg+xml",
        "application/zip",
        "application/xhtml+xml",
        "text/xml",
    ] {
        assert_eq!(storage_content_type(neutral), OCTET, "{neutral}");
    }
}

#[test]
fn download_stage_signs_a_type_only_for_a_sniffed_preview_type() {
    assert_eq!(
        response_content_type("image/png", Some("image/png"), false),
        "image/png"
    );
    assert_eq!(
        response_content_type("text/html", Some("image/png"), false),
        OCTET
    );
    assert_eq!(
        response_content_type("text/html", Some("image/png"), true),
        "image/png"
    );
    assert_eq!(response_content_type("text/plain", None, false), OCTET);
    assert_eq!(
        response_content_type("application/zip", Some("application/zip"), true),
        OCTET
    );
}

#[test]
fn inline_is_clamped_to_attachment_outside_the_nine_inline_safe_types() {
    assert_eq!(clamp_disposition(Inline, Some("image/gif")), Inline);
    assert_eq!(clamp_disposition(Inline, Some("audio/ogg")), Inline);
    for unsafe_type in [
        Some("application/pdf"),
        Some("text/plain"),
        Some("application/zip"),
        None,
    ] {
        assert_eq!(
            clamp_disposition(Inline, unsafe_type),
            Attachment,
            "{unsafe_type:?}"
        );
    }
    assert_eq!(clamp_disposition(Attachment, Some("image/png")), Attachment);
}

#[test]
fn detect_file_is_strict_about_pdf_offset_and_wave() {
    assert_eq!(detect_file(b"%PDF-1.7\n"), Some("application/pdf"));
    assert_eq!(detect_file(b"\n%PDF-1.7\n"), None);
    assert_eq!(
        detect_file(b"RIFF\x24\x00\x00\x00WAVEfmt "),
        Some("audio/wav")
    );
    assert_eq!(detect_file(b"RIFF\x24\x00\x00\x00AVI LIST"), None);
    assert_eq!(detect_file(b"<!doctype html><script>"), None);
}
