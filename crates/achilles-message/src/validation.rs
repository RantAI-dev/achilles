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
pub const MAX_MENTIONS_PER_MESSAGE: usize = 50;
pub const MAX_BUZZ_RECIPIENTS: usize = 499;
pub const MAX_BUZZES_PER_MESSAGE: i64 = 5;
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
pub fn validate_message_body(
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

/// Validates the `Idempotency-Key` header: `1..=128` chars of `[A-Za-z0-9._-]`, never `sys.*`.
pub fn validate_idempotency_key(key: Option<&str>, errors: &mut Vec<FieldError>) -> String {
    match key {
        Some(k)
            if !k.is_empty()
                && !k.starts_with("sys.")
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
                "Provide an Idempotency-Key header of 1 to 128 [A-Za-z0-9._-] characters not starting with sys..",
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

/// Computes `sha256` over the canonicalized send request: `(body, attachmentIds)`, adding
/// `threadRootId` when replying and `(mentionUserIds sorted, hasMentionAll)` only when
/// mentions are present. Mentioned groups join the mention list as `group:{id}` strings, so a
/// send without groups hashes exactly as before.
/// Parses `replyToMessageId`: a UUID that is not nil. A non-string value is reported by the HTTP
/// handler as `invalid_type`, before this runs (W2-17).
pub(crate) fn parse_reply_to_message_id(
    raw: Option<&str>,
    errors: &mut Vec<FieldError>,
) -> Option<Uuid> {
    let raw = raw?;
    match Uuid::parse_str(raw) {
        Ok(id) if !id.is_nil() => Some(id),
        _ => {
            errors.push(field_error(
                "/replyToMessageId",
                "invalid",
                "Use a valid replyToMessageId.",
            ));
            None
        }
    }
}

pub fn compute_request_hash(
    stored_body: &str,
    attachment_ids: &[Uuid],
    thread_root_id: Option<Uuid>,
    mention_user_ids: &[Uuid],
    mention_group_ids: &[Uuid],
    has_mention_all: bool,
    reply_to: Option<Uuid>,
) -> Result<[u8; 32], MessageError> {
    digest_request_parts(&request_hash_parts(
        stored_body,
        attachment_ids,
        thread_root_id,
        mention_user_ids,
        mention_group_ids,
        has_mention_all,
        reply_to,
    ))
}

/// The parts of a send's request hash, as JSON values, before they are encoded.
pub(crate) fn request_hash_parts(
    stored_body: &str,
    attachment_ids: &[Uuid],
    thread_root_id: Option<Uuid>,
    mention_user_ids: &[Uuid],
    mention_group_ids: &[Uuid],
    has_mention_all: bool,
    reply_to: Option<Uuid>,
) -> Vec<serde_json::Value> {
    let attachment_strings: Vec<String> = attachment_ids
        .iter()
        .map(|id| id.hyphenated().to_string())
        .collect();
    let mut mention_strings: Vec<String> = mention_user_ids
        .iter()
        .map(|id| id.hyphenated().to_string())
        .chain(
            mention_group_ids
                .iter()
                .map(|id| format!("group:{}", id.hyphenated())),
        )
        .collect();
    mention_strings.sort_unstable();
    let has_mentions = !mention_strings.is_empty() || has_mention_all;

    // The parts keep the order this hash has always used: body, attachments, root, mentions and the
    // @all flag. A quote appends one part, so a send without `replyToMessageId` hashes as before
    // (docs/chat.md, W2-17).
    let mut parts = vec![
        serde_json::json!(stored_body),
        serde_json::json!(attachment_strings),
    ];
    if let Some(root_id) = thread_root_id {
        parts.push(serde_json::json!(root_id.hyphenated().to_string()));
    }
    if has_mentions {
        parts.push(serde_json::json!(mention_strings));
        parts.push(serde_json::json!(has_mention_all));
    }
    if let Some(quoted_id) = reply_to {
        parts.push(serde_json::json!(format!(
            "reply:{}",
            quoted_id.hyphenated()
        )));
    }
    parts
}

/// SHA-256 of a request hash's parts, encoded as one JSON array.
pub(crate) fn digest_request_parts(parts: &[serde_json::Value]) -> Result<[u8; 32], MessageError> {
    let encoded = serde_json::to_vec(parts).map_err(|err| {
        MessageError::Internal(format!("request hash serialization failed: {err}"))
    })?;
    let digest: [u8; 32] = Sha256::digest(&encoded).into();
    Ok(digest)
}

/// The idempotency hash of a card send: `("card", cardType, normalized input)` with every object's
/// keys sorted (docs/chat.md, "Idempotency normalization"). Shares the key space with text sends,
/// whose hash has a different shape, so a key reused across the two is a conflict.
pub(crate) fn compute_card_request_hash(
    card_type: &str,
    normalized_input: &serde_json::Value,
) -> Result<[u8; 32], MessageError> {
    let encoded =
        serde_json::to_vec(&("card", card_type, sorted_keys(normalized_input))).map_err(|err| {
            MessageError::Internal(format!("request hash serialization failed: {err}"))
        })?;
    let digest: [u8; 32] = Sha256::digest(&encoded).into();
    Ok(digest)
}

/// Rebuilds `value` with every object's keys in sorted order, recursively.
fn sorted_keys(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.cmp(b.0));
            serde_json::Value::Object(
                entries
                    .into_iter()
                    .map(|(key, item)| (key.clone(), sorted_keys(item)))
                    .collect(),
            )
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(sorted_keys).collect())
        }
        other => other.clone(),
    }
}

/// Parses `mentionUserIds` (at most 50 UUIDs, no repeats). A repeated id is `duplicate` on its
/// index, as for attachments (W2-15). A nil UUID parses and is later dropped as a non-member, as
/// docs/chat.md rejects only a non-UUID entry.
pub(crate) fn parse_mention_user_ids(
    raw_ids: &[String],
    errors: &mut Vec<FieldError>,
) -> Vec<Uuid> {
    if raw_ids.len() > MAX_MENTIONS_PER_MESSAGE {
        errors.push(field_error(
            "/mentionUserIds",
            "too_many",
            "Mention at most 50 users per message.",
        ));
        return Vec::new();
    }

    let mut seen = HashSet::with_capacity(raw_ids.len());
    let mut parsed = Vec::with_capacity(raw_ids.len());
    for (idx, raw) in raw_ids.iter().enumerate() {
        match Uuid::parse_str(raw) {
            Ok(id) if seen.insert(id) => parsed.push(id),
            Ok(_) => errors.push(field_error(
                &format!("/mentionUserIds/{idx}"),
                "duplicate",
                "Duplicate user id.",
            )),
            Err(_) => errors.push(field_error(
                &format!("/mentionUserIds/{idx}"),
                "invalid",
                "Use a valid userId.",
            )),
        }
    }
    parsed
}

/// Parses `recipientIds` for a buzz (1 to 499 distinct non-nil UUIDs).
pub(crate) fn parse_buzz_recipients(raw_ids: &[String], errors: &mut Vec<FieldError>) -> Vec<Uuid> {
    if raw_ids.is_empty() {
        errors.push(field_error(
            "/recipientIds",
            "invalid",
            "Provide at least 1 recipientId.",
        ));
        return Vec::new();
    }
    if raw_ids.len() > MAX_BUZZ_RECIPIENTS {
        errors.push(field_error(
            "/recipientIds",
            "too_many",
            "Buzz at most 499 recipients at once.",
        ));
        return Vec::new();
    }

    let mut seen = HashSet::with_capacity(raw_ids.len());
    let mut parsed = Vec::with_capacity(raw_ids.len());
    for (idx, raw) in raw_ids.iter().enumerate() {
        match Uuid::parse_str(raw) {
            Ok(id) if !id.is_nil() => {
                if seen.insert(id) {
                    parsed.push(id);
                } else {
                    errors.push(field_error(
                        &format!("/recipientIds/{idx}"),
                        "duplicate",
                        "Duplicate recipient id.",
                    ));
                }
            }
            _ => errors.push(field_error(
                &format!("/recipientIds/{idx}"),
                "invalid",
                "Use a valid recipientId.",
            )),
        }
    }
    parsed
}

/// Computes `sha256` over the canonicalized buzz request `(isAll, sorted recipientIds)`.
pub(crate) fn compute_buzz_request_hash(
    is_all: bool,
    recipient_ids: &[Uuid],
) -> Result<[u8; 32], MessageError> {
    let mut recipient_strings: Vec<String> = if is_all {
        Vec::new()
    } else {
        recipient_ids
            .iter()
            .map(|id| id.hyphenated().to_string())
            .collect()
    };
    recipient_strings.sort_unstable();
    recipient_strings.dedup();
    let encoded = serde_json::to_vec(&(is_all, recipient_strings))
        .map_err(|err| MessageError::Internal(format!("buzz hash serialization failed: {err}")))?;
    let digest: [u8; 32] = Sha256::digest(&encoded).into();
    Ok(digest)
}

/// Computes `sha256` over the canonicalized channel create: `(name, description, isExternal, the
/// distinct memberIds sorted)`. A member id that is not a UUID is kept as sent; validation has
/// already refused it before this runs.
pub(crate) fn compute_channel_request_hash(
    name: &str,
    description: &str,
    is_external: bool,
    member_ids: &[String],
) -> Result<[u8; 32], MessageError> {
    let mut ids: Vec<String> = member_ids
        .iter()
        .map(|raw| {
            Uuid::parse_str(raw).map_or_else(|_| raw.clone(), |id| id.hyphenated().to_string())
        })
        .collect();
    ids.sort_unstable();
    ids.dedup();
    let encoded =
        serde_json::to_vec(&("channel", name, description, is_external, ids)).map_err(|err| {
            MessageError::Internal(format!("channel hash serialization failed: {err}"))
        })?;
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
        let h1 = compute_request_hash("hello", &[a, b], None, &[], &[], false, None).unwrap();
        let h2 = compute_request_hash("hello", &[a, b], None, &[], &[], false, None).unwrap();
        let h_reordered =
            compute_request_hash("hello", &[b, a], None, &[], &[], false, None).unwrap();
        let h_body = compute_request_hash("world", &[a, b], None, &[], &[], false, None).unwrap();
        let h_reply =
            compute_request_hash("hello", &[a, b], Some(root), &[], &[], false, None).unwrap();
        assert_eq!(h1, h2);
        assert_ne!(h1, h_reordered);
        assert_ne!(h1, h_body);
        assert_ne!(h1, h_reply);
    }

    #[test]
    fn mention_ids_accept_nil_and_reject_non_uuid() {
        let mut errors = Vec::new();
        let raw = vec![Uuid::nil().to_string(), "nope".to_string()];
        let parsed = parse_mention_user_ids(&raw, &mut errors);
        assert_eq!(parsed, vec![Uuid::nil()]);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].field, "/mentionUserIds/1");
    }

    #[test]
    fn mention_ids_reject_a_repeat_on_its_own_index() {
        let mut errors = Vec::new();
        let a = Uuid::from_u128(1).to_string();
        let b = Uuid::from_u128(2).to_string();
        let parsed = parse_mention_user_ids(&[a.clone(), b, a], &mut errors);
        assert_eq!(parsed, vec![Uuid::from_u128(1), Uuid::from_u128(2)]);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].field, "/mentionUserIds/2");
        assert_eq!(errors[0].code, "duplicate");
    }

    #[test]
    fn mention_and_buzz_hash_normalization() {
        let a = Uuid::from_u128(10);
        let b = Uuid::from_u128(20);
        let root = Uuid::from_u128(30);

        // Empty mentions match omitted mentions, both top-level and reply.
        assert_eq!(
            compute_request_hash("hi", &[], None, &[], &[], false, None).unwrap(),
            compute_request_hash("hi", &[], None, &[], &[], false, None).unwrap()
        );
        // Order normalizes away in the request hash. Repeats never reach it: parsing rejects them.
        let m1 = compute_request_hash("hi", &[], None, &[b, a], &[], false, None).unwrap();
        let m2 = compute_request_hash("hi", &[], None, &[a, b], &[], false, None).unwrap();
        assert_eq!(m1, m2);

        // Mentioning someone differs from no mentions and from hasMentionAll.
        assert_ne!(
            m1,
            compute_request_hash("hi", &[], None, &[], &[], false, None).unwrap()
        );
        assert_ne!(
            m1,
            compute_request_hash("hi", &[], None, &[a, b], &[], true, None).unwrap()
        );
        // Reply + mentions differs from reply-only and top-level + mentions.
        let r_m = compute_request_hash("hi", &[], Some(root), &[a], &[], false, None).unwrap();
        assert_ne!(
            r_m,
            compute_request_hash("hi", &[], Some(root), &[], &[], false, None).unwrap()
        );
        assert_ne!(
            r_m,
            compute_request_hash("hi", &[], None, &[a], &[], false, None).unwrap()
        );

        // A group mention changes the hash, so a retry naming other groups conflicts instead of
        // replaying. A group id never collides with a user id, which has no `group:` prefix.
        let g = Uuid::from_u128(40);
        let with_group = compute_request_hash("hi", &[], None, &[], &[g], false, None).unwrap();
        assert_ne!(
            with_group,
            compute_request_hash("hi", &[], None, &[], &[], false, None).unwrap()
        );
        assert_ne!(
            with_group,
            compute_request_hash("hi", &[], None, &[g], &[], false, None).unwrap()
        );

        // Buzz hash normalizes recipient order and separates isAll from explicit recipients.
        let bz1 = compute_buzz_request_hash(false, &[b, a]).unwrap();
        let bz2 = compute_buzz_request_hash(false, &[a, b]).unwrap();
        assert_eq!(bz1, bz2);
        assert_ne!(bz1, compute_buzz_request_hash(true, &[]).unwrap());
        assert_ne!(bz1, compute_buzz_request_hash(false, &[a]).unwrap());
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
        for bad in [
            None,
            Some(""),
            Some("bad key!"),
            Some("sys."),
            Some("sys.reserved"),
            Some(&"x".repeat(129)),
        ] {
            let mut errs = Vec::new();
            validate_idempotency_key(bad, &mut errs);
            assert_eq!(errs.len(), 1, "{bad:?}");
            assert_eq!(errs[0].field, "Idempotency-Key");
        }
    }
}

/// Pinned digests (W2-17): a send without `replyToMessageId` must hash exactly as it did before the
/// quote feature, so an idempotent replay keeps matching. The expected values were computed from the
/// bodies of the pre-quote encoding, `["hello",["<a>"]]` and so on.
#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod quote_hash_tests {
    use super::*;
    use crate::attachment_input::compute_send_request_hash;
    use crate::types::Attachment;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn id(last: u8) -> Uuid {
        Uuid::parse_str(&format!("0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d{last:02x}"))
            .unwrap_or(Uuid::nil())
    }

    #[test]
    fn a_send_without_a_quote_hashes_as_it_did_before_quotes() {
        let a = id(0x90);
        let root = id(0x91);
        let member = id(0x92);
        let plain = compute_request_hash("hello", &[a], None, &[], &[], false, None).unwrap();
        assert_eq!(
            hex(&plain),
            "ed4a2dbea83283977e0d65dd139bbad2dc3b2db8d526efd16826bfec3579f5ce"
        );
        let mentioned =
            compute_request_hash("hi", &[], Some(root), &[member], &[], true, None).unwrap();
        assert_eq!(
            hex(&mentioned),
            "dfbacc44b82a0fd8642792d9e4dfc91ba822c32da710dfc6ae67cbacb375541b"
        );
    }

    fn voice(blob: Uuid, duration_ms: Option<i32>, waveform: Option<Vec<u8>>) -> Attachment {
        Attachment {
            blob_id: blob,
            filename: "voice.webm".to_owned(),
            content_type: "audio/webm".to_owned(),
            size_bytes: 1,
            duration_ms,
            waveform,
        }
    }

    /// W4-24: an attachment with no media hashes as the id list did, so `attachments:[{blobId}]`
    /// and `attachmentIds:[blobId]` replay under one key.
    #[test]
    fn a_send_with_attachment_objects_and_no_media_hashes_as_before() {
        let a = id(0x90);
        let objects = compute_send_request_hash(
            "hello",
            &[voice(a, None, None)],
            None,
            &[],
            &[],
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            hex(&objects),
            "ed4a2dbea83283977e0d65dd139bbad2dc3b2db8d526efd16826bfec3579f5ce"
        );
    }

    /// W4-24: `["hello",["<a>"],["media",[["<a>",1500,[0,255]]]]]`, hashed outside the code under
    /// test with sha256sum.
    #[test]
    fn a_send_with_media_appends_one_media_part_last() {
        let a = id(0x90);
        let media = compute_send_request_hash(
            "hello",
            &[voice(a, Some(1500), Some(vec![0, 255]))],
            None,
            &[],
            &[],
            false,
            None,
        )
        .unwrap();
        assert_eq!(
            hex(&media),
            "60d6abe4555044bd0f54287b71aae67d49ad5d9405d787dff246dfaf4f9811b4"
        );
    }

    #[test]
    fn a_quote_is_part_of_the_hash() {
        let a = id(0x90);
        let root = id(0x91);
        let quoted =
            compute_request_hash("hello", &[a], None, &[], &[], false, Some(root)).unwrap();
        assert_eq!(
            hex(&quoted),
            "e52cbd7d1484a53519a384beeab737146cc338f51f9f9596c2197cb79953f4b7"
        );
        let plain = compute_request_hash("hello", &[a], None, &[], &[], false, None).unwrap();
        assert_ne!(quoted, plain);
    }

    #[test]
    fn channel_hash_ignores_member_order_duplicates_and_uuid_case() {
        let lower = "0f0e0d0c-0b0a-0908-0706-050403020100".to_string();
        let upper = "0F0E0D0C-0B0A-0908-0706-050403020100".to_string();
        let other = "aabbccdd-0000-4000-8000-000000000001".to_string();

        let base =
            compute_channel_request_hash("Roadmap", "", false, &[lower.clone(), other.clone()])
                .unwrap();
        let reordered =
            compute_channel_request_hash("Roadmap", "", false, &[other.clone(), lower.clone()])
                .unwrap();
        let duplicated = compute_channel_request_hash(
            "Roadmap",
            "",
            false,
            &[other.clone(), lower.clone(), other.clone()],
        )
        .unwrap();
        let upper_case =
            compute_channel_request_hash("Roadmap", "", false, &[upper, other.clone()]).unwrap();
        assert_eq!(base, reordered);
        assert_eq!(base, duplicated);
        assert_eq!(base, upper_case);

        let renamed =
            compute_channel_request_hash("Roadmap B", "", false, &[lower, other]).unwrap();
        assert_ne!(base, renamed);
    }

    #[test]
    fn reply_to_message_id_rejects_nil_and_non_uuid() {
        let mut errors = Vec::new();
        assert_eq!(parse_reply_to_message_id(None, &mut errors), None);
        assert!(errors.is_empty());
        assert_eq!(parse_reply_to_message_id(Some("nope"), &mut errors), None);
        assert_eq!(
            parse_reply_to_message_id(Some("00000000-0000-0000-0000-000000000000"), &mut errors),
            None
        );
        assert_eq!(errors.len(), 2);
        assert!(
            errors
                .iter()
                .all(|e| e.field == "/replyToMessageId" && e.code == "invalid")
        );
        let mut ok = Vec::new();
        assert!(
            parse_reply_to_message_id(Some(&id(0x90).hyphenated().to_string()), &mut ok).is_some()
        );
        assert!(ok.is_empty());
    }
}
