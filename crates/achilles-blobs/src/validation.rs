//! Input validation and `Content-Disposition` formatting for blobs.

use std::fmt::Write as _;

use achilles_core::error::FieldError;

use crate::error::BlobError;
use crate::service::NewBlob;

const MAX_FILENAME_CHARS: usize = 255;
const MAX_MEDIA_PART_LEN: usize = 127;

/// Normalized and validated fields for a new blob.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedNewBlob {
    pub filename: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256_bytes: [u8; 32],
    pub sha256_hex: String,
}

/// `Content-Disposition` mode used for presigned download URLs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContentDisposition {
    Inline,
    Attachment,
}

impl ContentDisposition {
    /// Returns the HTTP `Content-Disposition` disposition type string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Inline => "inline",
            Self::Attachment => "attachment",
        }
    }
}

/// Validates every field of `input` at once (returning `BlobError::Invalid` if any field fails),
/// then checks `size_bytes <= max_size_bytes` (returning `BlobError::TooLarge`).
pub(crate) fn validate_new_blob(
    input: NewBlob,
    max_size_bytes: u64,
) -> Result<ValidatedNewBlob, BlobError> {
    let mut errors = Vec::new();

    let filename = match validate_filename(&input.filename) {
        Ok(name) => Some(name),
        Err(err) => {
            errors.push(err);
            None
        }
    };

    let content_type = match validate_content_type(&input.content_type) {
        Ok(ct) => Some(ct),
        Err(err) => {
            errors.push(err);
            None
        }
    };

    if input.size_bytes < 1 {
        errors.push(field_error(
            "/sizeBytes",
            "out_of_range",
            "Must be at least 1 byte.",
        ));
    }

    let sha256_bytes = parse_sha256_hex(&input.sha256);
    if sha256_bytes.is_none() {
        errors.push(field_error(
            "/sha256",
            "invalid_format",
            "Must be 64 hexadecimal characters.",
        ));
    }

    if !errors.is_empty() {
        return Err(BlobError::Invalid(errors));
    }

    let size_u64 = u64::try_from(input.size_bytes).unwrap_or(0);
    if size_u64 > max_size_bytes {
        return Err(BlobError::TooLarge);
    }

    let sha256_bytes = sha256_bytes.unwrap_or([0u8; 32]);
    let sha256_hex = hex::encode(sha256_bytes);

    Ok(ValidatedNewBlob {
        filename: filename.unwrap_or_default(),
        content_type: content_type.unwrap_or_default(),
        size_bytes: input.size_bytes,
        sha256_bytes,
        sha256_hex,
    })
}

/// The field checks [`crate::BlobService::create`] runs, for a route that answers them before it
/// looks anything up. The size limit is not judged here.
pub fn check_new_blob(input: &NewBlob) -> Result<(), BlobError> {
    validate_new_blob(input.clone(), u64::MAX).map(|_| ())
}

pub(crate) fn validate_filename(raw: &str) -> Result<String, FieldError> {
    let filename = raw.trim().to_owned();
    let char_count = filename.chars().count();
    if char_count == 0 {
        Err(field_error("/filename", "required", "Must not be empty."))
    } else if char_count > MAX_FILENAME_CHARS {
        Err(field_error(
            "/filename",
            "too_long",
            "Must be at most 255 characters.",
        ))
    } else if filename
        .chars()
        .any(|c| c == '/' || c == '\\' || c.is_control())
    {
        Err(field_error(
            "/filename",
            "invalid_format",
            "Must not contain slashes or control characters.",
        ))
    } else {
        Ok(filename)
    }
}

pub(crate) fn validate_content_type(raw: &str) -> Result<String, FieldError> {
    let content_type = raw.to_ascii_lowercase();
    if is_valid_content_type(&content_type) {
        Ok(content_type)
    } else {
        Err(field_error(
            "/contentType",
            "invalid_format",
            "Must be a valid media type such as application/pdf.",
        ))
    }
}

/// Formats `Content-Disposition` with `disposition`, an ASCII fallback, and RFC 5987 UTF-8 filename.
#[must_use]
pub fn content_disposition_for(disposition: ContentDisposition, filename: &str) -> String {
    let mut fallback = String::with_capacity(filename.len());
    for ch in filename.chars() {
        if is_fallback_char(ch) {
            fallback.push(ch);
        } else {
            fallback.push('_');
        }
    }

    let mut pct = String::with_capacity(filename.len());
    for &byte in filename.as_bytes() {
        if is_rfc5987_attr_char(byte) {
            pct.push(char::from(byte));
        } else {
            let _ = write!(pct, "%{byte:02X}");
        }
    }

    let kind = disposition.as_str();
    format!("{kind}; filename=\"{fallback}\"; filename*=UTF-8''{pct}")
}

/// Formats `Content-Disposition` (`attachment`) with an ASCII fallback and RFC 5987 UTF-8 filename.
#[must_use]
pub fn content_disposition(filename: &str) -> String {
    content_disposition_for(ContentDisposition::Attachment, filename)
}

pub(crate) fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

/// Matches `^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$`.
fn is_valid_content_type(value: &str) -> bool {
    let Some((ty, sub)) = value.split_once('/') else {
        return false;
    };
    is_media_part(ty) && is_media_part(sub)
}

fn is_media_part(part: &str) -> bool {
    if part.is_empty() || part.len() > MAX_MEDIA_PART_LEN {
        return false;
    }
    let mut bytes = part.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_lowercase() || first.is_ascii_digit())
        && bytes.all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || matches!(
                    b,
                    b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-'
                )
        })
}

fn parse_sha256_hex(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    hex::decode_to_slice(raw, &mut out).ok()?;
    Some(out)
}

const fn is_fallback_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ' ' | '-')
}

const fn is_rfc5987_attr_char(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
        )
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn good() -> NewBlob {
        NewBlob {
            filename: "notes.txt".to_owned(),
            content_type: "text/plain".to_owned(),
            size_bytes: 128,
            sha256: "a".repeat(64),
        }
    }

    #[test]
    fn valid_input_trims_filename_and_lowercases_type_and_sha() {
        let out = validate_new_blob(
            NewBlob {
                filename: "  résumé (1).txt  ".to_owned(),
                content_type: "Text/Plain".to_owned(),
                size_bytes: 26_214_400,
                sha256: "AB".repeat(32),
            },
            26_214_400,
        )
        .unwrap();
        assert_eq!(out.filename, "résumé (1).txt");
        assert_eq!(out.content_type, "text/plain");
        assert_eq!(out.sha256_hex, "ab".repeat(32));
        assert_eq!(out.size_bytes, 26_214_400);
    }

    #[test]
    fn collects_all_invalid_fields_at_once() {
        let err = validate_new_blob(
            NewBlob {
                filename: "a/b".to_owned(),
                content_type: "text plain".to_owned(),
                size_bytes: 0,
                sha256: "abc".to_owned(),
            },
            100,
        )
        .unwrap_err();
        match err {
            BlobError::Invalid(fields) => {
                let mut names: Vec<&str> = fields.iter().map(|f| f.field.as_str()).collect();
                names.sort_unstable();
                assert_eq!(
                    names,
                    vec!["/contentType", "/filename", "/sha256", "/sizeBytes"]
                );
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn filename_boundaries_and_disallowed_chars() {
        assert!(
            validate_new_blob(
                NewBlob {
                    filename: "x".repeat(255),
                    ..good()
                },
                1024
            )
            .is_ok()
        );

        for bad in [
            String::new(),
            "   ".to_owned(),
            "x".repeat(256),
            "a/b".to_owned(),
            "a\\b".to_owned(),
            "a\x07b".to_owned(),
            "a\u{0085}b".to_owned(),
        ] {
            let err = validate_new_blob(
                NewBlob {
                    filename: bad.clone(),
                    ..good()
                },
                1024,
            )
            .unwrap_err();
            assert!(
                matches!(err, BlobError::Invalid(ref fs) if fs.len() == 1 && fs[0].field == "/filename"),
                "expected /filename invalid for {bad:?}, got {err:?}"
            );
        }
    }

    #[test]
    fn content_type_rules() {
        for ok in [
            "text/plain",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "image/svg+xml",
            "Application/Octet-Stream",
            &format!("{}/{}", "a".repeat(127), "b".repeat(127)),
        ] {
            assert!(
                validate_new_blob(
                    NewBlob {
                        content_type: ok.to_owned(),
                        ..good()
                    },
                    1024
                )
                .is_ok(),
                "{ok}"
            );
        }

        for bad in [
            "text",
            "/plain",
            "text/",
            "text/plain; charset=utf-8",
            "text/plain/extra",
            "-text/plain",
            "text/-plain",
            &format!("{}/b", "a".repeat(128)),
        ] {
            let err = validate_new_blob(
                NewBlob {
                    content_type: bad.to_owned(),
                    ..good()
                },
                1024,
            )
            .unwrap_err();
            assert!(
                matches!(err, BlobError::Invalid(ref fs) if fs[0].field == "/contentType"),
                "{bad}: {err:?}"
            );
        }
    }

    #[test]
    fn size_and_sha256_boundaries() {
        let max: i64 = 26_214_400;
        let max_u64: u64 = 26_214_400;
        assert!(
            validate_new_blob(
                NewBlob {
                    size_bytes: max,
                    ..good()
                },
                max_u64
            )
            .is_ok()
        );

        assert!(matches!(
            validate_new_blob(
                NewBlob {
                    size_bytes: max + 1,
                    ..good()
                },
                max_u64
            ),
            Err(BlobError::TooLarge)
        ));

        for bad_size in [0, -1, i64::MIN] {
            let err = validate_new_blob(
                NewBlob {
                    size_bytes: bad_size,
                    ..good()
                },
                max_u64,
            )
            .unwrap_err();
            assert!(matches!(err, BlobError::Invalid(_)), "{bad_size}: {err:?}");
        }

        for bad_sha in ["a".repeat(63), "a".repeat(65), "g".repeat(64)] {
            let err = validate_new_blob(
                NewBlob {
                    sha256: bad_sha.clone(),
                    ..good()
                },
                max_u64,
            )
            .unwrap_err();
            assert!(matches!(err, BlobError::Invalid(_)), "{bad_sha}: {err:?}");
        }
    }

    #[test]
    fn content_disposition_matches_spec_example() {
        assert_eq!(
            content_disposition("résumé (1).txt"),
            "attachment; filename=\"r_sum_ _1_.txt\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.txt"
        );
        assert_eq!(
            content_disposition("a  b.pdf"),
            "attachment; filename=\"a  b.pdf\"; filename*=UTF-8''a%20%20b.pdf"
        );
        assert_eq!(
            content_disposition_for(ContentDisposition::Inline, "Q4 \"Board\" résumé (1).mp4"),
            "inline; filename=\"Q4 _Board_ r_sum_ _1_.mp4\"; filename*=UTF-8''Q4%20%22Board%22%20r%C3%A9sum%C3%A9%20%281%29.mp4"
        );
        assert_eq!(ContentDisposition::Inline.as_str(), "inline");
        assert_eq!(ContentDisposition::Attachment.as_str(), "attachment");
    }
}
