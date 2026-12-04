//! Opaque keyset pagination cursors and query parameter parsing for chat endpoints.

use achilles_core::error::FieldError;
use base64ct::{Base64UrlUnpadded, Encoding};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::MessageError;
use crate::types::MessageListParams;
use crate::validation::field_error;

pub const DEFAULT_LIMIT: u32 = 50;
pub const MAX_CONVERSATION_LIMIT: u32 = 200;
pub const MAX_MEMBER_LIMIT: u32 = 200;
pub const MAX_MESSAGE_LIMIT: u32 = 100;

/// Parsed `limit` and optional keyset cursor for conversations list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ConversationPageRequest {
    pub limit: u32,
    pub cursor: Option<ConversationCursor>,
}

/// Keyset cursor on `(last_message_at DESC NULLS LAST, created_at DESC, id DESC)`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ConversationCursor {
    pub v: u8,
    pub lma: Option<String>,
    pub ca: String,
    #[serde(with = "uuid_serde")]
    pub id: Uuid,
}

/// Parsed `limit` and optional keyset cursor for conversation members list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MemberPageRequest {
    pub limit: u32,
    pub cursor: Option<MemberCursor>,
}

/// Keyset cursor on `(lower(display_name) ASC, user_id ASC)` bound to a conversation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MemberCursor {
    pub v: u8,
    #[serde(with = "uuid_serde")]
    pub cid: Uuid,
    pub name: String,
    #[serde(with = "uuid_serde")]
    pub uid: Uuid,
}

/// Direction for listing messages.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MessageDirection {
    Forward,
    Backward,
}

/// Opaque cursor for messages list bound to a conversation, direction, and seq.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MessageCursor {
    pub v: u8,
    #[serde(with = "uuid_serde")]
    pub cid: Uuid,
    pub dir: MessageDirection,
    pub seq: i64,
}

mod uuid_serde {
    use serde::{Deserialize, Deserializer, Serializer};
    use uuid::Uuid;

    pub fn serialize<S: Serializer>(id: &Uuid, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(id)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Uuid, D::Error> {
        let s = String::deserialize(deserializer)?;
        Uuid::parse_str(&s).map_err(serde::de::Error::custom)
    }
}

/// Validated query parameters for `GET /v1/conversations/{id}/messages`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MessagePageRequest {
    pub limit: u32,
    pub direction: MessageDirection,
    pub seq: Option<i64>,
}

pub(crate) fn parse_limit(raw: Option<&str>, max_limit: u32, errors: &mut Vec<FieldError>) -> u32 {
    match raw {
        None => DEFAULT_LIMIT,
        Some(value) => match value.trim().parse::<i64>() {
            Ok(n) if n >= 1 => u32::try_from(n).unwrap_or(max_limit).min(max_limit),
            Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => max_limit,
            _ => {
                errors.push(field_error(
                    "limit",
                    "invalid",
                    "Use a whole number of at least 1.",
                ));
                DEFAULT_LIMIT
            }
        },
    }
}

pub(crate) fn parse_conversation_page(
    limit: Option<&str>,
    cursor: Option<&str>,
) -> Result<ConversationPageRequest, MessageError> {
    let mut errors = Vec::new();
    let limit = parse_limit(limit, MAX_CONVERSATION_LIMIT, &mut errors);
    let cursor = match cursor {
        None => None,
        Some(raw) => match decode_cursor::<ConversationCursor>(raw) {
            Some(c)
                if c.v == 1
                    && !c.id.is_nil()
                    && is_iso_like(&c.ca)
                    && c.lma.as_deref().is_none_or(is_iso_like) =>
            {
                Some(c)
            }
            _ => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Use the nextCursor of a previous page.",
                ));
                None
            }
        },
    };
    if errors.is_empty() {
        Ok(ConversationPageRequest { limit, cursor })
    } else {
        Err(MessageError::Invalid(errors))
    }
}

pub(crate) fn parse_member_page(
    conversation_id: Uuid,
    limit: Option<&str>,
    cursor: Option<&str>,
) -> Result<MemberPageRequest, MessageError> {
    let mut errors = Vec::new();
    let limit = parse_limit(limit, MAX_MEMBER_LIMIT, &mut errors);
    let cursor = match cursor {
        None => None,
        Some(raw) => match decode_cursor::<MemberCursor>(raw) {
            Some(c) if c.v == 1 && c.cid == conversation_id && !c.uid.is_nil() => Some(c),
            _ => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Use a valid cursor for this conversation.",
                ));
                None
            }
        },
    };
    if errors.is_empty() {
        Ok(MemberPageRequest { limit, cursor })
    } else {
        Err(MessageError::Invalid(errors))
    }
}

pub(crate) fn parse_message_page(
    conversation_id: Uuid,
    params: &MessageListParams,
) -> Result<MessagePageRequest, MessageError> {
    let mut errors = Vec::new();
    let limit = parse_limit(params.limit.as_deref(), MAX_MESSAGE_LIMIT, &mut errors);

    let after_seq = parse_nonneg_seq("afterSeq", params.after_seq.as_deref(), &mut errors);
    let before_seq = parse_nonneg_seq("beforeSeq", params.before_seq.as_deref(), &mut errors);
    let cursor = match params.cursor.as_deref() {
        None => None,
        Some(raw) => match decode_cursor::<MessageCursor>(raw) {
            Some(c) if c.v == 1 && c.cid == conversation_id && c.seq >= 0 => Some(c),
            _ => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Use a valid cursor for this conversation.",
                ));
                None
            }
        },
    };

    let present_count = usize::from(params.after_seq.is_some())
        + usize::from(params.before_seq.is_some())
        + usize::from(params.cursor.is_some());
    if present_count > 1 {
        if params.before_seq.is_some() {
            errors.push(field_error(
                "beforeSeq",
                "conflict",
                "Provide at most one of afterSeq, beforeSeq, or cursor.",
            ));
        }
        if params.cursor.is_some() {
            errors.push(field_error(
                "cursor",
                "conflict",
                "Provide at most one of afterSeq, beforeSeq, or cursor.",
            ));
        }
    }

    if !errors.is_empty() {
        return Err(MessageError::Invalid(errors));
    }

    let (direction, seq) = if let Some(n) = after_seq {
        (MessageDirection::Forward, Some(n))
    } else if let Some(n) = before_seq {
        (MessageDirection::Backward, Some(n))
    } else if let Some(c) = cursor {
        (c.dir, Some(c.seq))
    } else {
        (MessageDirection::Backward, None)
    };

    Ok(MessagePageRequest {
        limit,
        direction,
        seq,
    })
}

fn parse_nonneg_seq(field: &str, raw: Option<&str>, errors: &mut Vec<FieldError>) -> Option<i64> {
    let raw = raw?;
    match raw.trim().parse::<i64>() {
        Ok(n) if n >= 0 => Some(n),
        _ => {
            errors.push(field_error(
                field,
                "invalid",
                "Use an integer greater than or equal to 0.",
            ));
            None
        }
    }
}

pub(crate) fn encode_cursor<T: Serialize>(cursor: &T) -> Result<String, MessageError> {
    let bytes = serde_json::to_vec(cursor)
        .map_err(|err| MessageError::Internal(format!("cursor encode failed: {err}")))?;
    Ok(Base64UrlUnpadded::encode_string(&bytes))
}

fn decode_cursor<T: for<'de> Deserialize<'de>>(raw: &str) -> Option<T> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn is_iso_like(s: &str) -> bool {
    // Expects YYYY-MM-DDTHH:MM:SS(.ffffff)?Z from PostgreSQL to_char
    s.len() >= 20 && s.ends_with('Z') && s.is_ascii()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn conversation_cursor_round_trips_and_rejects_foreign_data() {
        let id = Uuid::now_v7();
        let cur = ConversationCursor {
            v: 1,
            lma: Some("2026-12-03T10:00:00.123456Z".to_owned()),
            ca: "2026-12-03T09:00:00.000000Z".to_owned(),
            id,
        };
        let encoded = encode_cursor(&cur).unwrap();
        let parsed = parse_conversation_page(Some("500"), Some(&encoded)).unwrap();
        assert_eq!(parsed.limit, MAX_CONVERSATION_LIMIT);
        assert_eq!(parsed.cursor, Some(cur));

        // Base64 of "not-a-cursor"
        let err = parse_conversation_page(None, Some("bm90LWEtY3Vyc29y")).unwrap_err();
        match err {
            MessageError::Invalid(errs) => assert_eq!(errs[0].field, "cursor"),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn member_cursor_is_bound_to_conversation_id() {
        let cid = Uuid::now_v7();
        let other = Uuid::now_v7();
        let uid = Uuid::now_v7();
        let cur = MemberCursor {
            v: 1,
            cid,
            name: "alice".to_owned(),
            uid,
        };
        let encoded = encode_cursor(&cur).unwrap();
        assert!(parse_member_page(cid, None, Some(&encoded)).is_ok());
        let err = parse_member_page(other, None, Some(&encoded)).unwrap_err();
        match err {
            MessageError::Invalid(errs) => assert_eq!(errs[0].field, "cursor"),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn message_page_rejects_conflicting_or_bad_params() {
        let cid = Uuid::now_v7();
        let other = Uuid::now_v7();
        let encoded = encode_cursor(&MessageCursor {
            v: 1,
            cid,
            dir: MessageDirection::Forward,
            seq: 5,
        })
        .unwrap();

        let ok = parse_message_page(
            cid,
            &MessageListParams {
                cursor: Some(encoded.clone()),
                limit: Some("999".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(ok.limit, MAX_MESSAGE_LIMIT);
        assert_eq!(ok.direction, MessageDirection::Forward);
        assert_eq!(ok.seq, Some(5));

        assert!(
            parse_message_page(
                other,
                &MessageListParams {
                    cursor: Some(encoded),
                    ..Default::default()
                }
            )
            .is_err()
        );

        assert!(
            parse_message_page(
                cid,
                &MessageListParams {
                    after_seq: Some("1".to_owned()),
                    before_seq: Some("3".to_owned()),
                    ..Default::default()
                }
            )
            .is_err()
        );

        assert!(
            parse_message_page(
                cid,
                &MessageListParams {
                    after_seq: Some("-1".to_owned()),
                    ..Default::default()
                }
            )
            .is_err()
        );
    }
}
