//! Request validation and keyset cursor encoding/decoding for meetings.

use std::collections::HashSet;

use achilles_core::error::FieldError;
use base64ct::{Base64UrlUnpadded, Encoding};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::MeetingError;
use crate::types::{CreateMeetingInput, MeetingKind};

pub(crate) const MAX_TITLE_CHARS: usize = 200;
pub(crate) const MAX_INVITED_PARTICIPANTS: usize = 99;
pub(crate) const DEFAULT_LIST_LIMIT: u32 = 50;
pub(crate) const MAX_LIST_LIMIT: u32 = 100;

/// Keyset cursor on `(created_at DESC, id DESC)`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MeetingCursor {
    pub v: u8,
    pub ca: String,
    #[serde(with = "uuid_serde")]
    pub id: Uuid,
}

pub(crate) struct MeetingPageRequest {
    pub limit: u32,
    pub cursor: Option<MeetingCursor>,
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

pub(crate) fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

pub(crate) struct CheckedCreateInput {
    pub kind: Option<MeetingKind>,
    pub title: String,
    pub participant_ids: Vec<(usize, Uuid)>,
    pub errors: Vec<FieldError>,
}

/// Validates `kind`, `title`, and `participant_ids` format/uniqueness/self-invite.
/// Active-member checks run after this so every bad field is reported together.
pub(crate) fn validate_create_input(
    caller_user_id: Uuid,
    input: &CreateMeetingInput,
) -> CheckedCreateInput {
    let mut errors = Vec::new();

    let kind = match input.kind.as_str() {
        "instant" => Some(MeetingKind::Instant),
        "scheduled" => Some(MeetingKind::Scheduled),
        _ => {
            errors.push(field_error(
                "/kind",
                "invalid",
                "Kind must be \"instant\" or \"scheduled\".",
            ));
            None
        }
    };

    let trimmed_title = input.title.trim();
    if trimmed_title.is_empty() || trimmed_title.chars().count() > MAX_TITLE_CHARS {
        errors.push(field_error(
            "/title",
            "invalid",
            "Title must be between 1 and 200 characters.",
        ));
    }

    let invitees = parse_invitee_ids(
        caller_user_id,
        &input.participant_ids,
        "/participantIds",
        "participants",
    );
    errors.extend(invitees.errors);

    CheckedCreateInput {
        kind,
        title: trimmed_title.to_owned(),
        participant_ids: invitees.ids,
        errors,
    }
}

/// Invitee ids that passed the format checks, each with its index in the request array.
pub(crate) struct CheckedInvitees {
    pub ids: Vec<(usize, Uuid)>,
    pub errors: Vec<FieldError>,
}

/// Checks a list of invited user ids: at most 99, each a UUID, not the caller, and no repeats.
/// The count error sits at `pointer_prefix`, each item error at `{pointer_prefix}/{index}`.
/// `noun` names the invitees in the count message ("participants" or "people").
pub(crate) fn parse_invitee_ids(
    caller_user_id: Uuid,
    raw_ids: &[String],
    pointer_prefix: &str,
    noun: &str,
) -> CheckedInvitees {
    let mut errors = Vec::new();

    if raw_ids.len() > MAX_INVITED_PARTICIPANTS {
        errors.push(field_error(
            pointer_prefix,
            "too_many_items",
            &format!("At most 99 {noun} may be invited."),
        ));
    }

    let mut seen = HashSet::new();
    let mut parsed_ids = Vec::with_capacity(raw_ids.len());
    for (idx, raw) in raw_ids.iter().enumerate() {
        let ptr = format!("{pointer_prefix}/{idx}");
        let Ok(uid) = Uuid::parse_str(raw) else {
            errors.push(field_error(&ptr, "invalid_uuid", "Must be a valid UUID."));
            continue;
        };
        if uid == caller_user_id {
            errors.push(field_error(
                &ptr,
                "invalid",
                "Cannot invite yourself to a meeting.",
            ));
            continue;
        }
        if !seen.insert(uid) {
            errors.push(field_error(&ptr, "duplicate", "Duplicate participant id."));
            continue;
        }
        parsed_ids.push((idx, uid));
    }

    CheckedInvitees {
        ids: parsed_ids,
        errors,
    }
}

/// Checks the body of `POST /v1/meetings/{id}/participants`: one to 99 ids, with the same item rules
/// as create. An empty list is `required` at `/userIds`.
pub(crate) fn validate_add_user_ids(caller_user_id: Uuid, raw_ids: &[String]) -> CheckedInvitees {
    let mut checked = parse_invitee_ids(caller_user_id, raw_ids, "/userIds", "people");
    if raw_ids.is_empty() {
        checked.errors.insert(
            0,
            field_error("/userIds", "required", "Name at least one person to add."),
        );
    }
    checked
}

pub(crate) fn parse_meeting_page(
    limit: Option<&str>,
    cursor: Option<&str>,
) -> Result<MeetingPageRequest, MeetingError> {
    let mut errors = Vec::new();

    let parsed_limit = match limit {
        None => DEFAULT_LIST_LIMIT,
        Some(raw) => match raw.trim().parse::<i64>() {
            Ok(n) if n >= 1 => u32::try_from(n)
                .unwrap_or(MAX_LIST_LIMIT)
                .min(MAX_LIST_LIMIT),
            Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => MAX_LIST_LIMIT,
            _ => {
                errors.push(field_error(
                    "limit",
                    "out_of_range",
                    "Limit must be a positive integer.",
                ));
                DEFAULT_LIST_LIMIT
            }
        },
    };

    let parsed_cursor = match cursor {
        None => None,
        Some(raw) => match decode_cursor(raw) {
            Some(c) => Some(c),
            None => {
                errors.push(field_error(
                    "cursor",
                    "invalid",
                    "Cursor is malformed or expired.",
                ));
                None
            }
        },
    };

    if !errors.is_empty() {
        return Err(MeetingError::Invalid(errors));
    }

    Ok(MeetingPageRequest {
        limit: parsed_limit,
        cursor: parsed_cursor,
    })
}

pub(crate) fn encode_cursor(cursor: &MeetingCursor) -> Result<String, MeetingError> {
    let json = serde_json::to_vec(cursor)
        .map_err(|err| MeetingError::Internal(format!("encode cursor: {err}")))?;
    Ok(Base64UrlUnpadded::encode_string(&json))
}

fn decode_cursor(raw: &str) -> Option<MeetingCursor> {
    let bytes = Base64UrlUnpadded::decode_vec(raw).ok()?;
    let cursor: MeetingCursor = serde_json::from_slice(&bytes).ok()?;
    if cursor.v != 1 || !is_cursor_ts(&cursor.ca) {
        return None;
    }
    Some(cursor)
}

/// Validates `YYYY-MM-DDTHH:MM:SS.ffffffZ` emitted by PostgreSQL `to_char`.
fn is_cursor_ts(ts: &str) -> bool {
    let b = ts.as_bytes();
    b.len() == 27
        && b.get(4) == Some(&b'-')
        && b.get(7) == Some(&b'-')
        && b.get(10) == Some(&b'T')
        && b.get(13) == Some(&b':')
        && b.get(16) == Some(&b':')
        && b.get(19) == Some(&b'.')
        && b.get(26) == Some(&b'Z')
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn validate_create_collects_all_bad_fields() {
        let caller = Uuid::now_v7();
        let dup = Uuid::now_v7();
        let input = CreateMeetingInput {
            kind: "call".to_owned(),
            title: "   ".to_owned(),
            participant_ids: vec![
                "not-a-uuid".to_owned(),
                caller.to_string(),
                dup.to_string(),
                dup.to_string(),
            ],
            is_lobby_enabled: false,
        };
        let checked = validate_create_input(caller, &input);
        let fields: Vec<&str> = checked.errors.iter().map(|e| e.field.as_str()).collect();
        assert_eq!(
            fields,
            vec![
                "/kind",
                "/title",
                "/participantIds/0",
                "/participantIds/1",
                "/participantIds/3",
            ]
        );
    }

    #[test]
    fn parse_page_enforces_limit_bounds_and_cursor() {
        assert_eq!(parse_meeting_page(None, None).unwrap().limit, 50);
        assert_eq!(parse_meeting_page(Some("500"), None).unwrap().limit, 100);
        assert!(matches!(
            parse_meeting_page(Some("-1"), None),
            Err(MeetingError::Invalid(_))
        ));
        assert!(matches!(
            parse_meeting_page(Some("0"), None),
            Err(MeetingError::Invalid(_))
        ));
        assert!(matches!(
            parse_meeting_page(None, Some("not-base64")),
            Err(MeetingError::Invalid(_))
        ));
    }

    fn fields(errors: &[FieldError]) -> Vec<&str> {
        errors.iter().map(|e| e.field.as_str()).collect()
    }

    #[test]
    fn invitee_pointers_and_messages_match_each_route() {
        let caller = Uuid::now_v7();
        let raw = vec!["not-a-uuid".to_owned(), caller.to_string()];

        let create = validate_create_input(
            caller,
            &CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Standup".to_owned(),
                participant_ids: raw.clone(),
                is_lobby_enabled: false,
            },
        );
        assert_eq!(
            fields(&create.errors),
            vec!["/participantIds/0", "/participantIds/1"]
        );

        let add = validate_add_user_ids(caller, &raw);
        assert_eq!(fields(&add.errors), vec!["/userIds/0", "/userIds/1"]);
        assert_eq!(add.errors[0].code, "invalid_uuid");
        assert_eq!(add.errors[1].code, "invalid");

        let hundred: Vec<String> = (0..100).map(|_| Uuid::now_v7().to_string()).collect();
        let add = validate_add_user_ids(caller, &hundred);
        assert_eq!(fields(&add.errors), vec!["/userIds"]);
        assert_eq!(add.errors[0].code, "too_many_items");
        assert_eq!(add.errors[0].message, "At most 99 people may be invited.");

        let create = validate_create_input(
            caller,
            &CreateMeetingInput {
                kind: "instant".to_owned(),
                title: "Standup".to_owned(),
                participant_ids: hundred,
                is_lobby_enabled: false,
            },
        );
        assert_eq!(fields(&create.errors), vec!["/participantIds"]);
        assert_eq!(
            create.errors[0].message,
            "At most 99 participants may be invited."
        );
    }

    #[test]
    fn add_requires_one_id_and_rejects_repeats_at_the_item() {
        let caller = Uuid::now_v7();
        let empty = validate_add_user_ids(caller, &[]);
        assert_eq!(fields(&empty.errors), vec!["/userIds"]);
        assert_eq!(empty.errors[0].code, "required");
        assert!(empty.ids.is_empty());

        let dup = Uuid::now_v7().to_string();
        let repeated = validate_add_user_ids(caller, &[dup.clone(), dup]);
        assert_eq!(fields(&repeated.errors), vec!["/userIds/1"]);
        assert_eq!(repeated.errors[0].code, "duplicate");
        assert_eq!(repeated.ids.len(), 1);
    }
}
