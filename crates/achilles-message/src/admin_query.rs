//! The admin Chats list (W2-11, `GET /v1/admin/conversations`): the state filter, the query parsing
//! that runs before the role check, and the keyset cursor bound to its state. The SQL lives in
//! `service/admin_list.rs`.

use achilles_core::error::FieldError;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::cursor::{decode_cursor, encode_cursor, is_pg_timestamp, parse_limit};
use crate::error::MessageError;
use crate::validation::field_error;

/// The largest page of the admin list, as on `/v1/admin/users`.
const MAX_ADMIN_CHAT_LIMIT: u32 = 200;

/// The filter of the admin list. Each state lists channels of the caller's org only, never DMs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AdminChatState {
    /// Live channels with no eligible member on the roster.
    Orphaned,
    /// Archived channels that are not dissolved.
    Archived,
    /// Dissolved channels.
    Dissolved,
}

impl AdminChatState {
    /// Parses the `state` query value. Anything else, including an empty value, is `None`.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "orphaned" => Some(Self::Orphaned),
            "archived" => Some(Self::Archived),
            "dissolved" => Some(Self::Dissolved),
            _ => None,
        }
    }

    /// The wire value of the state.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Orphaned => "orphaned",
            Self::Archived => "archived",
            Self::Dissolved => "dissolved",
        }
    }
}

/// One row of the admin list: channel metadata only, never a body, a preview or a description.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminChatRow {
    pub id: Uuid,
    pub name: Option<String>,
    /// The filter this row was fetched under.
    pub state: AdminChatState,
    /// The current roster count; zero once dissolved.
    pub member_count: i64,
    /// The roster's owner, eligible or not. `None` when the channel has no owner.
    pub owner_id: Option<Uuid>,
    /// No eligible member is on the roster.
    pub is_orphaned: bool,
    pub created_by: Uuid,
    pub created_at: String,
    pub archived_at: Option<String>,
    pub archived_by: Option<Uuid>,
    pub dissolved_at: Option<String>,
    pub dissolved_by: Option<Uuid>,
    /// The sort key as Postgres text with microseconds, used by the next cursor. Not sent to clients.
    pub(crate) sort_key: String,
}

/// The cursor of the admin list: the state it belongs to, the sort key of its last row and that
/// row's id. Opaque to clients.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AdminChatCursor {
    pub v: u8,
    pub s: String,
    pub t: String,
    pub id: Uuid,
}

/// A validated admin list request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AdminChatPageRequest {
    pub state: AdminChatState,
    pub limit: u32,
    pub(crate) cursor: Option<AdminChatCursor>,
}

/// Parses the raw `state`, `limit` and `cursor` query values. Every error is reported together.
/// `limit` defaults to 50 and is capped at 200, as on `/v1/admin/users`.
pub fn parse_admin_chat_query(
    state: Option<&str>,
    limit: Option<&str>,
    cursor: Option<&str>,
) -> Result<AdminChatPageRequest, MessageError> {
    let mut errors: Vec<FieldError> = Vec::new();
    let parsed_state = match state {
        Some(raw) => AdminChatState::parse(raw),
        None => None,
    };
    if parsed_state.is_none() {
        errors.push(field_error(
            "state",
            "invalid",
            "Use state=orphaned, archived or dissolved.",
        ));
    }
    let limit = parse_limit(limit, MAX_ADMIN_CHAT_LIMIT, &mut errors);
    let cursor = match (cursor, parsed_state) {
        (None, _) => None,
        (Some(raw), Some(state)) => match decode_cursor::<AdminChatCursor>(raw) {
            Some(c)
                if c.v == 1 && c.s == state.as_str() && !c.id.is_nil() && is_pg_timestamp(&c.t) =>
            {
                Some(c)
            }
            _ => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Use the nextCursor of a previous page of this state.",
                ));
                None
            }
        },
        (Some(_), None) => None,
    };

    match parsed_state {
        Some(state) if errors.is_empty() => Ok(AdminChatPageRequest {
            state,
            limit,
            cursor,
        }),
        _ => Err(MessageError::Invalid(errors)),
    }
}

/// The cursor that resumes after `row`, the last row of a page of `state`.
pub(crate) fn cursor_after(
    state: AdminChatState,
    row: &AdminChatRow,
) -> Result<String, MessageError> {
    encode_cursor(&AdminChatCursor {
        v: 1,
        s: state.as_str().to_owned(),
        t: row.sort_key.clone(),
        id: row.id,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;

    fn fields(err: MessageError) -> Vec<String> {
        match err {
            MessageError::Invalid(errors) => errors.into_iter().map(|e| e.field).collect(),
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn state_is_required_and_must_be_known() {
        assert_eq!(
            fields(parse_admin_chat_query(None, None, None).unwrap_err()),
            ["state"]
        );
        assert_eq!(
            fields(parse_admin_chat_query(Some(""), None, None).unwrap_err()),
            ["state"]
        );
        assert_eq!(
            fields(parse_admin_chat_query(Some("active"), None, None).unwrap_err()),
            ["state"]
        );
        let ok = parse_admin_chat_query(Some("archived"), None, None).unwrap();
        assert_eq!(ok.state, AdminChatState::Archived);
        assert_eq!(ok.limit, 50);
    }

    #[test]
    fn limit_is_capped_and_negative_is_refused() {
        assert_eq!(
            parse_admin_chat_query(Some("dissolved"), Some("500"), None)
                .unwrap()
                .limit,
            200
        );
        assert_eq!(
            parse_admin_chat_query(Some("dissolved"), Some("1"), None)
                .unwrap()
                .limit,
            1
        );
        assert_eq!(
            fields(parse_admin_chat_query(Some("dissolved"), Some("-1"), None).unwrap_err()),
            ["limit"]
        );
        assert_eq!(
            fields(parse_admin_chat_query(Some("dissolved"), Some("0"), None).unwrap_err()),
            ["limit"]
        );
    }

    #[test]
    fn a_garbage_cursor_is_refused() {
        assert_eq!(
            fields(parse_admin_chat_query(Some("dissolved"), None, Some("garbage")).unwrap_err()),
            ["cursor"]
        );
    }

    #[test]
    fn a_cursor_of_another_state_is_refused() {
        let cursor = encode_cursor(&AdminChatCursor {
            v: 1,
            s: "archived".to_owned(),
            t: "2026-12-04T18:01:14.123456Z".to_owned(),
            id: Uuid::now_v7(),
        })
        .unwrap();
        assert!(parse_admin_chat_query(Some("archived"), None, Some(&cursor)).is_ok());
        assert_eq!(
            fields(parse_admin_chat_query(Some("orphaned"), None, Some(&cursor)).unwrap_err()),
            ["cursor"]
        );
    }
}
