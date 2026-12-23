//! Pure access rules, field validators, recipient calculations, request hashes, and cursors.

use std::collections::BTreeSet;

use achilles_core::error::FieldError;
use achilles_workspace::assets::AssetRole;
use achilles_workspace::lists::cursor::{
    CURSOR_VERSION, decode_payload, encode_payload, is_rfc3339,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{CommentsError, SlideAnchor};

/// Maximum comment body length in Unicode scalar values after trimming.
pub const MAX_BODY_CHARS: usize = 4000;
/// Maximum quoted text length in Unicode scalar values (stored verbatim).
pub const MAX_QUOTED_TEXT_CHARS: usize = 500;
/// Maximum deduped mention ids per comment or body mention call.
pub const MAX_MENTION_IDS: usize = 20;

/// Whether the caller may resolve or reopen `thread`.
#[must_use]
pub fn can_resolve_thread(
    role: AssetRole,
    thread_created_by: Option<Uuid>,
    caller_id: Uuid,
) -> bool {
    role >= AssetRole::Editor
        || (role >= AssetRole::Commenter && thread_created_by == Some(caller_id))
}

/// Whether the caller may delete `thread` (its root comment).
#[must_use]
pub fn can_delete_thread(role: AssetRole, root_author_id: Option<Uuid>, caller_id: Uuid) -> bool {
    can_delete_comment(role, root_author_id, caller_id)
}

/// Whether the caller may edit `comment` (only the author, even for editors/owners).
#[must_use]
pub fn can_edit_comment(role: AssetRole, comment_author_id: Option<Uuid>, caller_id: Uuid) -> bool {
    role >= AssetRole::Commenter && comment_author_id == Some(caller_id)
}

/// Whether the caller may delete `comment`.
#[must_use]
pub fn can_delete_comment(
    role: AssetRole,
    comment_author_id: Option<Uuid>,
    caller_id: Uuid,
) -> bool {
    role >= AssetRole::Editor
        || (role >= AssetRole::Commenter && comment_author_id == Some(caller_id))
}

fn has_disallowed_control(text: &str) -> bool {
    text.chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
}

/// Trims `raw` and validates 1..=4000 characters, allowing `\n` and `\t` only.
pub fn validate_body(raw: &str, errors: &mut Vec<FieldError>) -> String {
    let trimmed = raw.trim();
    if has_disallowed_control(trimmed) {
        errors.push(FieldError {
            field: "/body".to_owned(),
            code: "invalid".to_owned(),
            message: "Comment body must not contain control characters.".to_owned(),
        });
    } else {
        let len = trimmed.chars().count();
        if len == 0 || len > MAX_BODY_CHARS {
            errors.push(FieldError {
                field: "/body".to_owned(),
                code: "invalid".to_owned(),
                message: "Comment body must be between 1 and 4000 characters.".to_owned(),
            });
        }
    }
    trimmed.to_owned()
}

/// Validates `quotedText` verbatim (no trimming): 1..=500 Unicode scalar values, `\n` and `\t`
/// allowed, other control characters refused.
pub fn validate_quoted_text(raw: &str, errors: &mut Vec<FieldError>) -> String {
    if has_disallowed_control(raw) {
        errors.push(FieldError {
            field: "/quotedText".to_owned(),
            code: "invalid".to_owned(),
            message: "Quoted text must not contain control characters.".to_owned(),
        });
    } else {
        let len = raw.chars().count();
        if len == 0 || len > MAX_QUOTED_TEXT_CHARS {
            errors.push(FieldError {
                field: "/quotedText".to_owned(),
                code: "invalid".to_owned(),
                message: "Quoted text must be between 1 and 500 characters.".to_owned(),
            });
        }
    }
    raw.to_owned()
}

/// Validates `generation >= 1`.
pub fn validate_generation(generation: i64, errors: &mut Vec<FieldError>) -> i64 {
    if generation < 1 {
        errors.push(FieldError {
            field: "/generation".to_owned(),
            code: "invalid".to_owned(),
            message: "Generation must be at least 1.".to_owned(),
        });
    }
    generation
}

/// Deduplicates UUIDs preserving first-seen order.
#[must_use]
pub fn dedupe_preserve_order(ids: &[Uuid]) -> Vec<Uuid> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(ids.len());
    for &id in ids {
        if seen.insert(id) {
            out.push(id);
        }
    }
    out
}

/// Deduplicates and sorts UUIDs for canonical hashing and event payloads.
#[must_use]
pub fn sorted_unique(ids: &[Uuid]) -> Vec<Uuid> {
    let set: BTreeSet<Uuid> = ids.iter().copied().collect();
    set.into_iter().collect()
}

/// Validates a deduped mention list against `1..=20` (when `require_non_empty`) or `0..=20`.
pub fn validate_mention_list(
    ids: Option<&[Uuid]>,
    field: &str,
    require_non_empty: bool,
    errors: &mut Vec<FieldError>,
) -> Vec<Uuid> {
    let deduped = ids.map_or_else(Vec::new, dedupe_preserve_order);
    if (require_non_empty && deduped.is_empty()) || deduped.len() > MAX_MENTION_IDS {
        let message = if require_non_empty {
            "Provide between 1 and 20 unique user IDs."
        } else {
            "Mention at most 20 unique users."
        };
        errors.push(FieldError {
            field: field.to_owned(),
            code: "invalid".to_owned(),
            message: message.to_owned(),
        });
    }
    deduped
}

/// Recipients of a reply notification: everyone who wrote or was mentioned in the thread
/// before this reply, minus `actor_id` and minus anyone mentioned in this reply (mention wins).
#[must_use]
pub fn reply_notification_recipients(
    prior_authors_and_mentions: impl IntoIterator<Item = Uuid>,
    actor_id: Uuid,
    reply_mentions: &[Uuid],
) -> Vec<Uuid> {
    let excluded: BTreeSet<Uuid> = reply_mentions
        .iter()
        .copied()
        .chain(std::iter::once(actor_id))
        .collect();
    let recipients: BTreeSet<Uuid> = prior_authors_and_mentions
        .into_iter()
        .filter(|id| !excluded.contains(id))
        .collect();
    recipients.into_iter().collect()
}

/// Recipients newly mentioned by a comment edit (in `new_mentions` and not in `old_mentions`,
/// excluding `actor_id`).
#[must_use]
pub fn newly_mentioned_recipients(
    old_mentions: &[Uuid],
    new_mentions: &[Uuid],
    actor_id: Uuid,
) -> Vec<Uuid> {
    let existing: BTreeSet<Uuid> = old_mentions
        .iter()
        .copied()
        .chain(std::iter::once(actor_id))
        .collect();
    let added: BTreeSet<Uuid> = new_mentions
        .iter()
        .copied()
        .filter(|id| !existing.contains(id))
        .collect();
    added.into_iter().collect()
}

fn hash_slice(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_le_bytes());
    hasher.update(bytes);
}

fn hash_uuids(hasher: &mut Sha256, ids: &[Uuid]) {
    let sorted = sorted_unique(ids);
    hasher.update((sorted.len() as u64).to_le_bytes());
    for id in sorted {
        hasher.update(id.as_bytes());
    }
}

/// Canonical SHA-256 hash for `POST .../comment-threads`.
#[must_use]
pub fn thread_create_request_hash(
    asset_id: Uuid,
    anchor_start: &[u8],
    anchor_end: &[u8],
    generation: i64,
    quoted_text: &str,
    trimmed_body: &str,
    mention_user_ids: &[Uuid],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hash_slice(&mut hasher, b"doc_comment_thread_create");
    hasher.update(asset_id.as_bytes());
    hash_slice(&mut hasher, anchor_start);
    hash_slice(&mut hasher, anchor_end);
    hasher.update(generation.to_le_bytes());
    hash_slice(&mut hasher, quoted_text.as_bytes());
    hash_slice(&mut hasher, trimmed_body.as_bytes());
    hash_uuids(&mut hasher, mention_user_ids);
    hasher.finalize().into()
}

/// Canonical SHA-256 hash for `POST .../comment-threads` of a deck. It shares the scope of the
/// Docs one; the asset id and the kind of the anchor keep the two apart.
#[must_use]
pub fn slide_thread_create_request_hash(
    asset_id: Uuid,
    anchor: &SlideAnchor,
    quoted_text: Option<&str>,
    trimmed_body: &str,
    mention_user_ids: &[Uuid],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hash_slice(&mut hasher, b"doc_comment_thread_create");
    hasher.update(asset_id.as_bytes());
    hash_slice(&mut hasher, b"slide");
    hash_slice(&mut hasher, anchor.page_id.as_bytes());
    // An absent value hashes apart from every text: no id or quote is empty.
    hash_slice(
        &mut hasher,
        anchor.element_id.as_deref().unwrap_or_default().as_bytes(),
    );
    hash_slice(&mut hasher, quoted_text.unwrap_or_default().as_bytes());
    hash_slice(&mut hasher, trimmed_body.as_bytes());
    hash_uuids(&mut hasher, mention_user_ids);
    hasher.finalize().into()
}

/// Canonical SHA-256 hash for `POST .../comment-threads/{threadId}/comments`.
#[must_use]
pub fn comment_create_request_hash(
    asset_id: Uuid,
    thread_id: Uuid,
    trimmed_body: &str,
    mention_user_ids: &[Uuid],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hash_slice(&mut hasher, b"doc_comment_create");
    hasher.update(asset_id.as_bytes());
    hasher.update(thread_id.as_bytes());
    hash_slice(&mut hasher, trimmed_body.as_bytes());
    hash_uuids(&mut hasher, mention_user_ids);
    hasher.finalize().into()
}

/// Canonical SHA-256 hash for `POST .../mentions`.
#[must_use]
pub fn mention_notify_request_hash(asset_id: Uuid, user_ids: &[Uuid]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hash_slice(&mut hasher, b"doc_mention_notify");
    hasher.update(asset_id.as_bytes());
    hash_uuids(&mut hasher, user_ids);
    hasher.finalize().into()
}

/// Keyset cursor for `GET .../comment-threads`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadCursor {
    pub v: u32,
    pub s: String,
    pub k: String,
    pub id: Uuid,
}

/// Keyset cursor for `GET .../comment-threads/{threadId}/comments`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentCursor {
    pub v: u32,
    pub t: Uuid,
    pub k: String,
    pub id: Uuid,
}

/// Keyset cursor for `GET .../mention-candidates`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CandidateCursor {
    pub v: u32,
    pub name: String,
    pub id: Uuid,
}

/// The one `400` of a cursor this list did not mint.
fn bad_cursor() -> CommentsError {
    CommentsError::field("cursor", "invalid", "Cursor is invalid.")
}

/// The shared decoder names the field `/cursor`; a query parameter is named bare.
fn decode_cursor<T: DeserializeOwned>(raw: &str) -> Result<T, CommentsError> {
    decode_payload(raw).map_err(|_| bad_cursor())
}

pub fn encode_thread_cursor(
    status: &str,
    created_at: &str,
    id: Uuid,
) -> Result<String, CommentsError> {
    let cursor = ThreadCursor {
        v: CURSOR_VERSION,
        s: status.to_owned(),
        k: created_at.to_owned(),
        id,
    };
    encode_payload(&cursor).map_err(CommentsError::from)
}

pub fn decode_thread_cursor(
    raw: &str,
    expected_status: &str,
) -> Result<ThreadCursor, CommentsError> {
    let cursor: ThreadCursor = decode_cursor(raw)?;
    if cursor.v != CURSOR_VERSION || cursor.s != expected_status || !is_rfc3339(&cursor.k) {
        return Err(bad_cursor());
    }
    Ok(cursor)
}

pub fn encode_comment_cursor(
    thread_id: Uuid,
    created_at: &str,
    id: Uuid,
) -> Result<String, CommentsError> {
    let cursor = CommentCursor {
        v: CURSOR_VERSION,
        t: thread_id,
        k: created_at.to_owned(),
        id,
    };
    encode_payload(&cursor).map_err(CommentsError::from)
}

pub fn decode_comment_cursor(
    raw: &str,
    expected_thread_id: Uuid,
) -> Result<CommentCursor, CommentsError> {
    let cursor: CommentCursor = decode_cursor(raw)?;
    if cursor.v != CURSOR_VERSION || cursor.t != expected_thread_id || !is_rfc3339(&cursor.k) {
        return Err(bad_cursor());
    }
    Ok(cursor)
}

pub fn encode_candidate_cursor(name: &str, id: Uuid) -> Result<String, CommentsError> {
    let cursor = CandidateCursor {
        v: CURSOR_VERSION,
        name: name.to_owned(),
        id,
    };
    encode_payload(&cursor).map_err(CommentsError::from)
}

pub fn decode_candidate_cursor(raw: &str) -> Result<CandidateCursor, CommentsError> {
    let cursor: CandidateCursor = decode_cursor(raw)?;
    if cursor.v != CURSOR_VERSION {
        return Err(bad_cursor());
    }
    Ok(cursor)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn role_rules_table_matches_plan_matrix() {
        let alice = Uuid::from_u128(1);
        let bob = Uuid::from_u128(2);

        // Viewer cannot edit, delete, or resolve anything.
        assert!(!can_edit_comment(AssetRole::Viewer, Some(alice), alice));
        assert!(!can_delete_comment(AssetRole::Viewer, Some(alice), alice));
        assert!(!can_resolve_thread(AssetRole::Viewer, Some(alice), alice));

        // Commenter: own only for edit, delete, resolve.
        assert!(can_edit_comment(AssetRole::Commenter, Some(alice), alice));
        assert!(!can_edit_comment(AssetRole::Commenter, Some(bob), alice));
        assert!(can_delete_comment(AssetRole::Commenter, Some(alice), alice));
        assert!(!can_delete_comment(AssetRole::Commenter, Some(bob), alice));
        assert!(can_resolve_thread(AssetRole::Commenter, Some(alice), alice));
        assert!(!can_resolve_thread(AssetRole::Commenter, Some(bob), alice));
        assert!(!can_resolve_thread(AssetRole::Commenter, None, alice));

        // Editor: edit own only, delete and resolve any.
        assert!(can_edit_comment(AssetRole::Editor, Some(alice), alice));
        assert!(!can_edit_comment(AssetRole::Editor, Some(bob), alice));
        assert!(can_delete_comment(AssetRole::Editor, Some(bob), alice));
        assert!(can_delete_comment(AssetRole::Editor, None, alice));
        assert!(can_resolve_thread(AssetRole::Editor, Some(bob), alice));
        assert!(can_resolve_thread(AssetRole::Editor, None, alice));
    }

    #[test]
    fn reply_recipients_exclude_actor_and_let_mention_win() {
        let author = Uuid::from_u128(1);
        let prior_replier = Uuid::from_u128(2);
        let prior_mentioned = Uuid::from_u128(3);
        let actor = Uuid::from_u128(4);
        let newly_mentioned = Uuid::from_u128(5);

        let recipients = reply_notification_recipients(
            [author, prior_replier, prior_mentioned, actor, prior_replier],
            actor,
            &[prior_replier, newly_mentioned, actor],
        );
        // `prior_replier` is mentioned in this reply so mention wins -> excluded from reply list.
        // `actor` is excluded even if they wrote/were mentioned earlier.
        assert_eq!(recipients, vec![author, prior_mentioned]);
    }

    #[test]
    fn newly_mentioned_excludes_existing_and_actor() {
        let old = [Uuid::from_u128(1), Uuid::from_u128(2)];
        let actor = Uuid::from_u128(3);
        let new = [
            Uuid::from_u128(2),
            Uuid::from_u128(3),
            Uuid::from_u128(4),
            Uuid::from_u128(4),
        ];
        assert_eq!(
            newly_mentioned_recipients(&old, &new, actor),
            vec![Uuid::from_u128(4)]
        );
    }

    #[test]
    fn thread_hash_canonicalizes_mentions_and_differs_on_any_part() {
        let asset = Uuid::from_u128(10);
        let other_asset = Uuid::from_u128(11);
        let u1 = Uuid::from_u128(100);
        let u2 = Uuid::from_u128(200);
        let a_start = b"\x00\x01\x00\x00";
        let a_end = b"\x00\x01\x05\x41";

        let base =
            thread_create_request_hash(asset, a_start, a_end, 1, "quote", "hello", &[u1, u2]);
        let reordered =
            thread_create_request_hash(asset, a_start, a_end, 1, "quote", "hello", &[u2, u1, u2]);
        assert_eq!(base, reordered);

        assert_ne!(
            base,
            thread_create_request_hash(other_asset, a_start, a_end, 1, "quote", "hello", &[u1, u2])
        );
        assert_ne!(
            base,
            thread_create_request_hash(asset, a_end, a_end, 1, "quote", "hello", &[u1, u2])
        );
        assert_ne!(
            base,
            thread_create_request_hash(asset, a_start, a_start, 1, "quote", "hello", &[u1, u2])
        );
        assert_ne!(
            base,
            thread_create_request_hash(asset, a_start, a_end, 2, "quote", "hello", &[u1, u2])
        );
        assert_ne!(
            base,
            thread_create_request_hash(asset, a_start, a_end, 1, "quote ", "hello", &[u1, u2])
        );
        assert_ne!(
            base,
            thread_create_request_hash(asset, a_start, a_end, 1, "quote", "hello!", &[u1, u2])
        );
        assert_ne!(
            base,
            thread_create_request_hash(asset, a_start, a_end, 1, "quote", "hello", &[u1])
        );
    }

    #[test]
    fn comment_and_mention_hashes_canonicalize_order_and_differ_across_ids() {
        let asset = Uuid::from_u128(10);
        let t1 = Uuid::from_u128(20);
        let t2 = Uuid::from_u128(21);
        let u1 = Uuid::from_u128(100);
        let u2 = Uuid::from_u128(200);

        let c1 = comment_create_request_hash(asset, t1, "Done", &[u1, u2]);
        assert_eq!(
            c1,
            comment_create_request_hash(asset, t1, "Done", &[u2, u1, u1])
        );
        assert_ne!(
            c1,
            comment_create_request_hash(asset, t2, "Done", &[u1, u2])
        );
        assert_ne!(
            c1,
            comment_create_request_hash(asset, t1, "Other", &[u1, u2])
        );

        let m1 = mention_notify_request_hash(asset, &[u1, u2]);
        assert_eq!(m1, mention_notify_request_hash(asset, &[u2, u1, u2]));
        assert_ne!(
            m1,
            mention_notify_request_hash(Uuid::from_u128(11), &[u1, u2])
        );
        assert_ne!(m1, mention_notify_request_hash(asset, &[u1]));
    }

    fn forged<T: Serialize>(cursor: &T) -> String {
        encode_payload(cursor).unwrap()
    }

    /// Every forged cursor is a `400` that names the `cursor` query parameter.
    #[track_caller]
    fn assert_bad_cursor<T: std::fmt::Debug>(decoded: Result<T, CommentsError>, what: &str) {
        let err = achilles_core::error::ApiError::from(decoded.expect_err(what));
        assert_eq!(err.status(), 400, "{what}");
        let fields: Vec<&str> = err
            .field_errors()
            .iter()
            .map(|e| e.field.as_str())
            .collect();
        assert_eq!(fields, ["cursor"], "{what}");
    }

    #[test]
    fn a_forged_candidate_cursor_with_nul_in_the_name_is_refused() {
        let raw = forged(&CandidateCursor {
            v: CURSOR_VERSION,
            name: "Ada\0".to_owned(),
            id: Uuid::from_u128(1),
        });
        assert_bad_cursor(decode_candidate_cursor(&raw), "NUL in the name");
        assert_bad_cursor(decode_candidate_cursor("not-a-cursor"), "garbage");
    }

    #[test]
    fn a_forged_thread_or_comment_cursor_with_an_impossible_date_is_refused() {
        let id = Uuid::from_u128(1);
        for k in [
            "2026-13-01T00:00:00Z",
            "2026-02-30T00:00:00Z",
            "99999-01-01T00:00:00Z",
            "0000-01-01T00:00:00Z",
            "2026-12-01T00:00:00+16:00",
            "2026-12-01T00:00:00Z\0",
        ] {
            let thread = forged(&ThreadCursor {
                v: CURSOR_VERSION,
                s: "open".to_owned(),
                k: k.to_owned(),
                id,
            });
            assert_bad_cursor(decode_thread_cursor(&thread, "open"), k);
            let comment = forged(&CommentCursor {
                v: CURSOR_VERSION,
                t: id,
                k: k.to_owned(),
                id,
            });
            assert_bad_cursor(decode_comment_cursor(&comment, id), k);
        }
    }
}
