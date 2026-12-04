//! Keyset pagination cursors and query parameter parsing for thread replies and pinned messages.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::cursor::{
    MAX_MESSAGE_LIMIT, MessageDirection, MessagePageRequest, decode_cursor, is_pg_timestamp,
    parse_limit, parse_nonneg_seq, uuid_serde,
};
use crate::error::MessageError;
use crate::types::MessageListParams;
use crate::validation::field_error;

/// Opaque cursor for `GET /v1/conversations/{id}/messages/{messageId}/replies`, bound to the
/// conversation, root message, direction, and `seq` so it cannot be swapped with route 9's cursor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReplyCursor {
    pub v: u8,
    #[serde(with = "uuid_serde")]
    pub cid: Uuid,
    #[serde(with = "uuid_serde")]
    pub rid: Uuid,
    pub dir: MessageDirection,
    pub seq: i64,
}

/// Validated query parameters for `GET /v1/conversations/{id}/pins`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PinPageRequest {
    pub limit: u32,
    pub cursor: Option<PinCursor>,
}

/// Keyset cursor on `(pinned_at DESC, id DESC)` bound to a conversation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PinCursor {
    pub v: u8,
    #[serde(with = "uuid_serde")]
    pub cid: Uuid,
    pub pa: String,
    #[serde(with = "uuid_serde")]
    pub id: Uuid,
}

/// Validated query parameters for `GET /v1/buzzes`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PendingBuzzPageRequest {
    pub limit: u32,
    pub cursor: Option<PendingBuzzCursor>,
}

/// Keyset cursor on `message_buzz_recipients.id DESC` bound to the caller's `(org_id, user_id)`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PendingBuzzCursor {
    pub v: u8,
    #[serde(with = "uuid_serde")]
    pub oid: Uuid,
    #[serde(with = "uuid_serde")]
    pub uid: Uuid,
    #[serde(with = "uuid_serde")]
    pub id: Uuid,
}

pub(crate) fn parse_reply_page(
    conversation_id: Uuid,
    root_id: Uuid,
    params: &MessageListParams,
) -> Result<MessagePageRequest, MessageError> {
    let mut errors = Vec::new();
    let limit = parse_limit(params.limit.as_deref(), MAX_MESSAGE_LIMIT, &mut errors);

    let after_seq = parse_nonneg_seq("afterSeq", params.after_seq.as_deref(), &mut errors);
    let before_seq = parse_nonneg_seq("beforeSeq", params.before_seq.as_deref(), &mut errors);
    let cursor = match params.cursor.as_deref() {
        None => None,
        Some(raw) => match decode_cursor::<ReplyCursor>(raw) {
            Some(c) if c.v == 1 && c.cid == conversation_id && c.rid == root_id && c.seq >= 0 => {
                Some(c)
            }
            _ => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Use a valid cursor for this thread.",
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
        (MessageDirection::Forward, None)
    };

    Ok(MessagePageRequest {
        limit,
        direction,
        seq,
    })
}

pub(crate) fn parse_pin_page(
    conversation_id: Uuid,
    limit: Option<&str>,
    cursor: Option<&str>,
) -> Result<PinPageRequest, MessageError> {
    let mut errors = Vec::new();
    let limit = parse_limit(limit, MAX_MESSAGE_LIMIT, &mut errors);
    let cursor = match cursor {
        None => None,
        Some(raw) => match decode_cursor::<PinCursor>(raw) {
            Some(c)
                if c.v == 1
                    && c.cid == conversation_id
                    && !c.id.is_nil()
                    && is_pg_timestamp(&c.pa) =>
            {
                Some(c)
            }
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
        Ok(PinPageRequest { limit, cursor })
    } else {
        Err(MessageError::Invalid(errors))
    }
}

pub(crate) fn parse_pending_buzz_page(
    org_id: Uuid,
    user_id: Uuid,
    limit: Option<&str>,
    cursor: Option<&str>,
) -> Result<PendingBuzzPageRequest, MessageError> {
    let mut errors = Vec::new();
    let limit = parse_limit(limit, MAX_MESSAGE_LIMIT, &mut errors);
    let cursor = match cursor {
        None => None,
        Some(raw) => match decode_cursor::<PendingBuzzCursor>(raw) {
            Some(c) if c.v == 1 && c.oid == org_id && c.uid == user_id && !c.id.is_nil() => Some(c),
            _ => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Use a valid cursor for pending buzzes.",
                ));
                None
            }
        },
    };

    if errors.is_empty() {
        Ok(PendingBuzzPageRequest { limit, cursor })
    } else {
        Err(MessageError::Invalid(errors))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;
    use crate::cursor::{MessageCursor, encode_cursor, parse_message_page};

    #[test]
    fn reply_and_message_cursors_reject_each_other() {
        let cid = Uuid::now_v7();
        let rid = Uuid::now_v7();
        let other_rid = Uuid::now_v7();

        let msg_cursor = encode_cursor(&MessageCursor {
            v: 1,
            cid,
            dir: MessageDirection::Forward,
            seq: 5,
        })
        .unwrap();
        let err = parse_reply_page(
            cid,
            rid,
            &MessageListParams {
                cursor: Some(msg_cursor),
                ..Default::default()
            },
        )
        .unwrap_err();
        match err {
            MessageError::Invalid(errs) => assert_eq!(errs[0].field, "cursor"),
            other => panic!("unexpected: {other:?}"),
        }

        let reply_cursor = encode_cursor(&ReplyCursor {
            v: 1,
            cid,
            rid,
            dir: MessageDirection::Forward,
            seq: 5,
        })
        .unwrap();
        let err = parse_message_page(
            cid,
            &MessageListParams {
                cursor: Some(reply_cursor.clone()),
                ..Default::default()
            },
        )
        .unwrap_err();
        match err {
            MessageError::Invalid(errs) => assert_eq!(errs[0].field, "cursor"),
            other => panic!("unexpected: {other:?}"),
        }

        assert!(
            parse_reply_page(
                cid,
                other_rid,
                &MessageListParams {
                    cursor: Some(reply_cursor.clone()),
                    ..Default::default()
                },
            )
            .is_err()
        );
        assert!(
            parse_reply_page(
                cid,
                rid,
                &MessageListParams {
                    cursor: Some(reply_cursor),
                    ..Default::default()
                },
            )
            .is_ok()
        );
    }

    #[test]
    fn pin_page_validates_limit_bounds_and_cursor() {
        let cid = Uuid::now_v7();
        let mid = Uuid::now_v7();
        let cur = PinCursor {
            v: 1,
            cid,
            pa: "2026-12-04T09:00:00.123456Z".to_owned(),
            id: mid,
        };
        let encoded = encode_cursor(&cur).unwrap();
        let ok = parse_pin_page(cid, Some("100"), Some(&encoded)).unwrap();
        assert_eq!(ok.limit, 100);
        assert_eq!(ok.cursor, Some(cur));

        assert_eq!(parse_pin_page(cid, Some("101"), None).unwrap().limit, 100);
        for bad_limit in ["0", "-1", "abc"] {
            let err = parse_pin_page(cid, Some(bad_limit), None).unwrap_err();
            match err {
                MessageError::Invalid(errs) => assert_eq!(errs[0].field, "limit"),
                other => panic!("unexpected: {other:?}"),
            }
        }

        let foreign = parse_pin_page(Uuid::now_v7(), None, Some(&encoded)).unwrap_err();
        match foreign {
            MessageError::Invalid(errs) => assert_eq!(errs[0].field, "cursor"),
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn pending_buzz_page_validates_limit_bounds_and_cursor() {
        let oid = Uuid::now_v7();
        let uid = Uuid::now_v7();
        let id = Uuid::now_v7();
        let cur = PendingBuzzCursor { v: 1, oid, uid, id };
        let encoded = encode_cursor(&cur).unwrap();
        let ok = parse_pending_buzz_page(oid, uid, Some("500"), Some(&encoded)).unwrap();
        assert_eq!(ok.limit, MAX_MESSAGE_LIMIT);
        assert_eq!(ok.cursor, Some(cur));

        for bad_limit in ["0", "-1", "abc"] {
            let err = parse_pending_buzz_page(oid, uid, Some(bad_limit), None).unwrap_err();
            match err {
                MessageError::Invalid(errs) => assert_eq!(errs[0].field, "limit"),
                other => panic!("unexpected: {other:?}"),
            }
        }

        let foreign =
            parse_pending_buzz_page(oid, Uuid::now_v7(), None, Some(&encoded)).unwrap_err();
        match foreign {
            MessageError::Invalid(errs) => assert_eq!(errs[0].field, "cursor"),
            other => panic!("unexpected: {other:?}"),
        }
    }
}
