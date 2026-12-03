use std::fmt;

use uuid::Uuid;

/// Validated or generated correlation identifier attached to every request and response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RequestId(String);

impl RequestId {
    /// Preserves a safe `X-Request-Id` header value (1-128 chars of `[A-Za-z0-9._-]`),
    /// otherwise generates a fresh UUID v7.
    #[must_use]
    pub fn from_header(header: Option<&str>) -> Self {
        match header {
            Some(value) if is_valid_request_id(value) => Self(value.to_owned()),
            _ => Self(Uuid::now_v7().to_string()),
        }
    }

    /// Returns the string representation of this request id.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RequestId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for RequestId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

fn is_valid_request_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    fn is_uuid_v7(id: &str) -> bool {
        Uuid::parse_str(id).is_ok_and(|u| u.get_version_num() == 7)
    }

    #[test]
    fn accepts_valid_header_values_up_to_128_chars() {
        let valid = "abc-123_X.y";
        assert_eq!(RequestId::from_header(Some(valid)).as_str(), valid);

        let max_len = "Z".repeat(128);
        assert_eq!(RequestId::from_header(Some(&max_len)).as_str(), max_len);
    }

    #[test]
    fn generates_uuid_v7_when_missing_or_invalid() {
        let too_long = "a".repeat(129);
        for candidate in [
            None,
            Some(""),
            Some(too_long.as_str()),
            Some("has space"),
            Some("bad/slash"),
            Some("semi;colon"),
            Some("non-ascii-é"),
        ] {
            let id = RequestId::from_header(candidate);
            assert!(
                is_uuid_v7(id.as_str()),
                "{candidate:?} produced non-v7 id {:?}",
                id.as_str()
            );
        }
    }
}
