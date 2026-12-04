//! Input validation, idempotency request hashing, and DM key computation.

use std::collections::HashSet;

use achilles_core::error::FieldError;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::MessageError;

pub const MAX_CHANNEL_NAME_LEN: usize = 80;
pub const MAX_DESCRIPTION_LEN: usize = 500;
pub const MAX_CHANNEL_MEMBERS_INPUT: usize = 499;
pub const MAX_ADD_MEMBERS_INPUT: usize = 100;
pub const MAX_MESSAGE_BODY_LEN: usize = 4000;
pub const MAX_ATTACHMENTS_PER_MESSAGE: usize = 10;
pub const MAX_IDEMPOTENCY_KEY_LEN: usize = 128;

pub(crate) fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

/// Validates channel name (`1..=80` trimmed chars, no control chars) and description (`<= 500`
/// trimmed chars, no control chars).
pub(crate) fn validate_channel_text(
    raw_name: &str,
    raw_description: &str,
    errors: &mut Vec<FieldError>,
) -> (String, String) {
    let name = raw_name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_CHANNEL_NAME_LEN
        || name.chars().any(char::is_control)
    {
        errors.push(field_error(
            "/name",
            "invalid",
            "Use 1 to 80 characters without control characters.",
        ));
    }

    let description = raw_description.trim();
    if description.chars().count() > MAX_DESCRIPTION_LEN
        || description.chars().any(char::is_control)
    {
        errors.push(field_error(
            "/description",
            "invalid",
            "Use at most 500 characters without control characters.",
        ));
    }

    (name.to_owned(), description.to_owned())
}

/// Validates a message body: trimmed, `\n` and `\t` allowed, any other control character rejected,
/// `<= 4000` chars, and non-empty when `has_attachments` is false.
pub(crate) fn validate_message_body(
    raw_body: &str,
    has_attachments: bool,
    errors: &mut Vec<FieldError>,
) -> String {
    let trimmed = raw_body.trim();
    let bad_control = trimmed
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t');
    if bad_control {
        errors.push(field_error(
            "/body",
            "invalid",
            "Message body must not contain control characters.",
        ));
    } else if trimmed.chars().count() > MAX_MESSAGE_BODY_LEN {
        errors.push(field_error(
            "/body",
            "too_long",
            "Message body must be at most 4000 characters.",
        ));
    } else if trimmed.is_empty() && !has_attachments {
        errors.push(field_error(
            "/body",
            "required",
            "Provide a message body or at least one attachment.",
        ));
    }
    trimmed.to_owned()
}

/// Validates the `Idempotency-Key` header: `1..=128` chars of `[A-Za-z0-9._-]`.
pub(crate) fn validate_idempotency_key(key: Option<&str>, errors: &mut Vec<FieldError>) -> String {
    match key {
        Some(k)
            if !k.is_empty()
                && k.len() <= MAX_IDEMPOTENCY_KEY_LEN
                && k.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) =>
        {
            k.to_owned()
        }
        _ => {
            errors.push(field_error(
                "Idempotency-Key",
                "invalid",
                "Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters.",
            ));
            String::new()
        }
    }
}

/// Parses an optional `threadRootId` UUID (non-nil), recording a `/threadRootId` error when invalid.
pub(crate) fn parse_thread_root_id(
    raw: Option<&str>,
    errors: &mut Vec<FieldError>,
) -> Option<Uuid> {
    let raw = raw?;
    match Uuid::parse_str(raw) {
        Ok(id) if !id.is_nil() => Some(id),
        _ => {
            errors.push(field_error(
                "/threadRootId",
                "invalid",
                "Use a valid threadRootId.",
            ));
            None
        }
    }
}

/// Computes `sha256(serde_json::to_vec(&(stored_body, attachment_ids)))` for plain messages, or
/// appends the lowercase hyphenated `threadRootId` when replying in a thread (decision 13b).
pub(crate) fn compute_request_hash(
    stored_body: &str,
    attachment_ids: &[Uuid],
    thread_root_id: Option<Uuid>,
) -> Result<[u8; 32], MessageError> {
    let attachment_strings: Vec<String> = attachment_ids
        .iter()
        .map(|id| id.hyphenated().to_string())
        .collect();
    let encoded = match thread_root_id {
        Some(root_id) => serde_json::to_vec(&(
            stored_body,
            attachment_strings,
            root_id.hyphenated().to_string(),
        )),
        None => serde_json::to_vec(&(stored_body, attachment_strings)),
    }
    .map_err(|err| MessageError::Internal(format!("request hash serialization failed: {err}")))?;
    let digest: [u8; 32] = Sha256::digest(&encoded).into();
    Ok(digest)
}

/// Parses a target `userId` for DM / ext_dm creation, validating format and non-self.
pub(crate) fn parse_dm_target(
    raw_user_id: Option<&str>,
    caller_id: Uuid,
) -> Result<Uuid, MessageError> {
    let Some(raw) = raw_user_id else {
        return Err(MessageError::field(
            "/userId",
            "required",
            "Provide userId.",
        ));
    };
    let target_id = Uuid::parse_str(raw)
        .map_err(|_| MessageError::field("/userId", "invalid", "Use a valid userId."))?;
    if target_id == caller_id {
        return Err(MessageError::field(
            "/userId",
            "invalid",
            "Cannot start a direct message with yourself.",
        ));
    }
    Ok(target_id)
}

/// Computes `org:{org_id}:{min_user}:{max_user}` for same-org DMs.
#[must_use]
pub fn org_dm_key(org_id: Uuid, user_a: Uuid, user_b: Uuid) -> String {
    let a = user_a.hyphenated().to_string();
    let b = user_b.hyphenated().to_string();
    let (min_u, max_u) = if a <= b { (a, b) } else { (b, a) };
    format!("org:{org_id}:{min_u}:{max_u}")
}

/// Computes `ext:{min_pair}:{max_pair}` where a pair is `{org_id}/{user_id}`.
#[must_use]
pub fn ext_dm_key(org_a: Uuid, user_a: Uuid, org_b: Uuid, user_b: Uuid) -> String {
    let pair_a = format!("{org_a}/{user_a}");
    let pair_b = format!("{org_b}/{user_b}");
    let (min_p, max_p) = if pair_a <= pair_b {
        (pair_a, pair_b)
    } else {
        (pair_b, pair_a)
    };
    format!("ext:{min_p}:{max_p}")
}

/// Parses attachment UUIDs in request order, rejecting `> 10` items on `/attachmentIds` and
/// duplicates or malformed UUIDs on `/attachmentIds/<i>`.
pub(crate) fn parse_attachment_ids(
    raw_ids: &[String],
    errors: &mut Vec<FieldError>,
) -> Vec<(usize, Option<Uuid>)> {
    if raw_ids.len() > MAX_ATTACHMENTS_PER_MESSAGE {
        errors.push(field_error(
            "/attachmentIds",
            "too_many",
            "Attach at most 10 files per message.",
        ));
        return Vec::new();
    }

    let mut seen = HashSet::with_capacity(raw_ids.len());
    let mut parsed = Vec::with_capacity(raw_ids.len());
    for (idx, raw) in raw_ids.iter().enumerate() {
        match Uuid::parse_str(raw) {
            Ok(id) if !id.is_nil() => {
                if seen.insert(id) {
                    parsed.push((idx, Some(id)));
                } else {
                    errors.push(field_error(
                        &format!("/attachmentIds/{idx}"),
                        "duplicate",
                        "Duplicate attachment id.",
                    ));
                    parsed.push((idx, None));
                }
            }
            _ => {
                errors.push(field_error(
                    &format!("/attachmentIds/{idx}"),
                    "invalid",
                    "Use a valid attachment id.",
                ));
                parsed.push((idx, None));
            }
        }
    }
    parsed
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn dm_keys_are_symmetric_and_canonical() {
        let org1 = Uuid::from_u128(1);
        let org2 = Uuid::from_u128(2);
        let u1 = Uuid::from_u128(10);
        let u2 = Uuid::from_u128(20);

        assert_eq!(org_dm_key(org1, u1, u2), org_dm_key(org1, u2, u1));
        assert!(org_dm_key(org1, u1, u2).starts_with(&format!("org:{org1}:")));

        assert_eq!(
            ext_dm_key(org1, u1, org2, u2),
            ext_dm_key(org2, u2, org1, u1)
        );
        // Same users in different org pair yields a different key.
        let org3 = Uuid::from_u128(3);
        assert_ne!(
            ext_dm_key(org1, u1, org2, u2),
            ext_dm_key(org1, u1, org3, u2)
        );
    }

    #[test]
    fn request_hash_is_deterministic_and_sensitive_to_order_body_and_root() {
        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        let root = Uuid::from_u128(3);
        let h1 = compute_request_hash("hello", &[a, b], None).unwrap();
        let h2 = compute_request_hash("hello", &[a, b], None).unwrap();
        let h_reordered = compute_request_hash("hello", &[b, a], None).unwrap();
        let h_body = compute_request_hash("world", &[a, b], None).unwrap();
        let h_reply = compute_request_hash("hello", &[a, b], Some(root)).unwrap();
        assert_eq!(h1, h2);
        assert_ne!(h1, h_reordered);
        assert_ne!(h1, h_body);
        assert_ne!(h1, h_reply);
    }

    #[test]
    fn message_body_allows_newline_and_tab_and_rejects_other_controls() {
        let mut errs = Vec::new();
        let ok = validate_message_body("  hi\nthere\t!  ", false, &mut errs);
        assert!(errs.is_empty());
        assert_eq!(ok, "hi\nthere\t!");

        let mut errs = Vec::new();
        validate_message_body("   ", false, &mut errs);
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].field, "/body");

        // Empty body is allowed when attachments are present.
        let mut errs = Vec::new();
        let empty_with_att = validate_message_body("   ", true, &mut errs);
        assert!(errs.is_empty());
        assert_eq!(empty_with_att, "");

        let mut errs = Vec::new();
        validate_message_body("bell\u{0007}", false, &mut errs);
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].field, "/body");

        let mut errs = Vec::new();
        validate_message_body(&"x".repeat(4001), false, &mut errs);
        assert_eq!(errs.len(), 1);
        assert_eq!(errs[0].field, "/body");
    }

    #[test]
    fn idempotency_key_validates_charset_and_length() {
        for ok in ["a", "k-123.abc_XYZ", &"x".repeat(128)] {
            let mut errs = Vec::new();
            validate_idempotency_key(Some(ok), &mut errs);
            assert!(errs.is_empty(), "{ok}");
        }
        for bad in [None, Some(""), Some("bad key!"), Some(&"x".repeat(129))] {
            let mut errs = Vec::new();
            validate_idempotency_key(bad, &mut errs);
            assert_eq!(errs.len(), 1, "{bad:?}");
            assert_eq!(errs[0].field, "Idempotency-Key");
        }
    }
}
