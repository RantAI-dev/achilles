//! `Idempotency-Key` header validation shared by the create endpoints that claim
//! idempotency keys in the database (calendar events, teams).

use crate::error::FieldError;

/// The longest client-supplied idempotency key, in bytes.
pub const MAX_IDEMPOTENCY_KEY_LEN: usize = 128;

const INVALID_MESSAGE: &str = "Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters not starting with sys..";

/// What the `Idempotency-Key` header of one request holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdempotencyHeader<'a> {
    /// The header is absent: the request is not idempotent.
    Absent,
    /// One header value, as text.
    Present(&'a str),
    /// More than one header value, or a value that is not text.
    Malformed,
}

fn push_invalid(errors: &mut Vec<FieldError>) {
    errors.push(FieldError {
        field: "Idempotency-Key".to_owned(),
        code: "invalid".to_owned(),
        message: INVALID_MESSAGE.to_owned(),
    });
}

/// Whether `key` is a usable client idempotency key: 1 to 128 ASCII bytes of
/// `[A-Za-z0-9._-]`, never starting with the reserved `sys.` prefix.
#[must_use]
pub fn is_valid_idempotency_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= MAX_IDEMPOTENCY_KEY_LEN
        && !key.starts_with("sys.")
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Validates a required idempotency key, returning it when valid. Otherwise pushes
/// one `Idempotency-Key` field error and returns an empty string.
#[must_use]
pub fn validate_idempotency_key(key: Option<&str>, errors: &mut Vec<FieldError>) -> String {
    match key {
        Some(k) if is_valid_idempotency_key(k) => k.to_owned(),
        _ => {
            push_invalid(errors);
            String::new()
        }
    }
}

/// Validates an optional idempotency header: `Absent` stays `None` with no error,
/// a valid `Present` value becomes `Some(key)`, and an invalid present or
/// `Malformed` header pushes the one `Idempotency-Key` field error and stays `None`.
#[must_use]
pub fn validate_optional_idempotency_header(
    header: IdempotencyHeader<'_>,
    errors: &mut Vec<FieldError>,
) -> Option<String> {
    match header {
        IdempotencyHeader::Absent => None,
        IdempotencyHeader::Present(raw) => {
            let before = errors.len();
            let key = validate_idempotency_key(Some(raw), errors);
            if errors.len() == before {
                Some(key)
            } else {
                None
            }
        }
        IdempotencyHeader::Malformed => {
            push_invalid(errors);
            None
        }
    }
}

/// Reads the `Idempotency-Key` header: no value is `Absent`, one text value is
/// `Present`, and more than one value or a non-text value is `Malformed`.
#[cfg(feature = "axum")]
#[must_use]
pub fn extract_idempotency_header(headers: &http::HeaderMap) -> IdempotencyHeader<'_> {
    let mut values = headers.get_all("idempotency-key").iter();
    match (values.next(), values.next()) {
        (None, _) => IdempotencyHeader::Absent,
        (Some(value), None) => match value.to_str() {
            Ok(text) => IdempotencyHeader::Present(text),
            Err(_) => IdempotencyHeader::Malformed,
        },
        (Some(_), Some(_)) => IdempotencyHeader::Malformed,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn valid_keys_pass() {
        for ok in [
            "a",
            "A",
            "0",
            "key-1_2.3",
            &"a".repeat(128),
            "sys",
            "sysx.y",
            "a.sys.",
        ] {
            assert!(is_valid_idempotency_key(ok), "expected valid: {ok}");
            let mut errors = Vec::new();
            assert_eq!(validate_idempotency_key(Some(ok), &mut errors), ok);
            assert!(errors.is_empty());
        }
    }

    #[test]
    fn invalid_keys_push_one_field_error_and_return_empty() {
        let cases: Vec<Option<String>> = vec![
            None,
            Some(String::new()),
            Some("a".repeat(129)),
            Some("has space".to_owned()),
            Some("sys.".to_owned()),
            Some("sys.foo".to_owned()),
            Some("a/b".to_owned()),
            Some("a:b".to_owned()),
            Some("café".to_owned()),
            Some("a\nb".to_owned()),
        ];
        for case in cases {
            let mut errors = Vec::new();
            let got = validate_idempotency_key(case.as_deref(), &mut errors);
            assert_eq!(got, "", "case {case:?}");
            assert_eq!(errors.len(), 1, "case {case:?}");
            assert_eq!(errors[0].field, "Idempotency-Key");
            assert_eq!(errors[0].code, "invalid");
            assert_eq!(
                errors[0].message,
                "Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters not starting with sys.."
            );
        }
    }

    #[test]
    fn optional_header_absent_is_none_without_error() {
        let mut errors = Vec::new();
        assert_eq!(
            validate_optional_idempotency_header(IdempotencyHeader::Absent, &mut errors),
            None
        );
        assert!(errors.is_empty());
    }

    #[test]
    fn optional_header_present_valid_is_some() {
        let mut errors = Vec::new();
        assert_eq!(
            validate_optional_idempotency_header(IdempotencyHeader::Present("k-1"), &mut errors),
            Some("k-1".to_owned())
        );
        assert!(errors.is_empty());
    }

    #[test]
    fn optional_header_present_invalid_and_malformed_push_error() {
        let mut errors = Vec::new();
        assert_eq!(
            validate_optional_idempotency_header(IdempotencyHeader::Present("sys.x"), &mut errors),
            None
        );
        assert_eq!(errors.len(), 1);
        assert_eq!(
            validate_optional_idempotency_header(IdempotencyHeader::Malformed, &mut errors),
            None
        );
        assert_eq!(errors.len(), 2);
        assert!(
            errors
                .iter()
                .all(|e| e.field == "Idempotency-Key" && e.code == "invalid")
        );
    }

    #[cfg(feature = "axum")]
    #[test]
    fn extract_maps_cardinality_and_encoding() {
        use http::HeaderValue;

        let mut headers = http::HeaderMap::new();
        assert_eq!(
            extract_idempotency_header(&headers),
            IdempotencyHeader::Absent
        );

        headers.insert("idempotency-key", HeaderValue::from_static("abc-1"));
        assert_eq!(
            extract_idempotency_header(&headers),
            IdempotencyHeader::Present("abc-1")
        );

        headers.append("idempotency-key", HeaderValue::from_static("abc-2"));
        assert_eq!(
            extract_idempotency_header(&headers),
            IdempotencyHeader::Malformed
        );

        let mut binary = http::HeaderMap::new();
        binary.insert(
            "idempotency-key",
            HeaderValue::from_bytes(&[0x80, 0x81]).unwrap(),
        );
        assert_eq!(
            extract_idempotency_header(&binary),
            IdempotencyHeader::Malformed
        );
    }
}
