//! Field validators shared by create and patch validation (`validate.rs`).

use std::collections::HashSet;

use achilles_core::error::FieldError;
use serde_json::Value;
use uuid::Uuid;

use super::conference_link::achilles_meeting_id;
use super::validate::{
    MAX_ATTENDEES, MAX_CONFERENCE_BYTES, MAX_DESCRIPTION_LEN, MAX_LOCATION_LEN, MAX_TITLE_LEN,
};

pub(super) fn validate_title(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if len == 0 || len > MAX_TITLE_LEN || trimmed.chars().any(char::is_control) {
        push_err(
            errors,
            "/title",
            "invalid",
            "Title must be 1 to 200 characters without control characters.",
        );
        None
    } else {
        Some(trimmed.to_owned())
    }
}

pub(super) fn validate_description(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_DESCRIPTION_LEN
        || trimmed
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        push_err(
            errors,
            "/description",
            "invalid",
            "Description must be at most 4000 characters without control characters.",
        );
        None
    } else {
        Some(trimmed.to_owned())
    }
}

pub(super) fn validate_location(raw: &str, errors: &mut Vec<FieldError>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_LOCATION_LEN || trimmed.chars().any(char::is_control) {
        push_err(
            errors,
            "/location",
            "invalid",
            "Location must be at most 200 characters without control characters.",
        );
        None
    } else {
        Some(trimmed.to_owned())
    }
}

pub(super) fn parse_opt_uuid(
    raw: Option<&str>,
    field: &str,
    errors: &mut Vec<FieldError>,
) -> Option<Option<Uuid>> {
    match raw {
        None => Some(None),
        Some(s) => match Uuid::parse_str(s) {
            Ok(id) => Some(Some(id)),
            Err(_) => {
                push_err(errors, field, "invalid_format", "Use a valid UUID.");
                None
            }
        },
    }
}

pub(super) fn validate_conference(
    raw: Option<&Value>,
    errors: &mut Vec<FieldError>,
) -> Option<Option<Value>> {
    let Some(val) = raw else {
        return Some(None);
    };
    if !val.is_object() {
        push_err(
            errors,
            "/conference",
            "invalid",
            "conference must be a JSON object.",
        );
        return None;
    }
    if contains_nul(val) {
        push_err(
            errors,
            "/conference",
            "invalid",
            "conference cannot contain NUL characters.",
        );
        return None;
    }
    match serde_json::to_vec(val) {
        Ok(bytes) if bytes.len() <= MAX_CONFERENCE_BYTES => Some(Some(val.clone())),
        _ => {
            push_err(
                errors,
                "/conference",
                "out_of_range",
                "conference cannot exceed 2048 bytes.",
            );
            None
        }
    }
}

pub(super) fn check_conference_forgery(
    supplied: Option<&Value>,
    existing: Option<&Value>,
    errors: &mut Vec<FieldError>,
) {
    check_conference_forgery_against(supplied, &[existing], errors);
}

/// For an exception patch, the locked master's current Achilles link is also accepted
/// unchanged (whole object), so one occurrence can be given the series meeting back.
pub(super) fn check_conference_forgery_exception(
    supplied: Option<&Value>,
    existing: Option<&Value>,
    master_conference: Option<&Value>,
    errors: &mut Vec<FieldError>,
) {
    let master_link = master_conference.filter(|v| achilles_meeting_id(Some(v)).is_some());
    check_conference_forgery_against(supplied, &[existing, master_link], errors);
}

fn check_conference_forgery_against(
    supplied: Option<&Value>,
    allowed: &[Option<&Value>],
    errors: &mut Vec<FieldError>,
) {
    let Some(val) = supplied.filter(|v| !v.is_null()) else {
        return;
    };
    // A client never sets a meeting id or an occurrence's own link: the only accepted
    // echoes are the addressed row's own stored link and, for an exception, the
    // master's current link, matched as whole objects above.
    if val
        .as_object()
        .is_some_and(|map| map.contains_key("meetingId") || map.contains_key("occurrenceEventId"))
        && !allowed.contains(&Some(val))
    {
        push_err(
            errors,
            "/conference",
            "invalid",
            "conference meetingId cannot be set directly.",
        );
    }
}

pub(super) fn contains_nul(val: &Value) -> bool {
    match val {
        Value::String(s) => s.contains('\0'),
        Value::Array(arr) => arr.iter().any(contains_nul),
        Value::Object(map) => map.iter().any(|(k, v)| k.contains('\0') || contains_nul(v)),
        _ => false,
    }
}

pub(super) fn validate_attendee_ids(
    organizer_id: Uuid,
    raw: &[String],
    errors: &mut Vec<FieldError>,
) -> Option<Vec<Uuid>> {
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    let mut had_err = false;
    for (idx, item) in raw.iter().enumerate() {
        let field = format!("/attendeeIds/{idx}");
        let Ok(uid) = Uuid::parse_str(item) else {
            push_err(errors, &field, "invalid_format", "Use a valid UUID.");
            had_err = true;
            continue;
        };
        if !seen.insert(uid) {
            push_err(errors, &field, "invalid", "Duplicate attendee id.");
            had_err = true;
            continue;
        }
        if uid != organizer_id {
            out.push(uid);
        }
    }
    if out.len() > MAX_ATTENDEES {
        push_err(
            errors,
            "/attendeeIds",
            "out_of_range",
            "Invite at most 100 attendees.",
        );
        return None;
    }
    if had_err { None } else { Some(out) }
}

pub(super) fn validate_reminder_minutes(
    raw: Option<i64>,
    kind: &str,
    errors: &mut Vec<FieldError>,
    exception_row: bool,
) -> Option<Option<i32>> {
    match raw {
        None => Some(None),
        Some(v) if !(0..=40_320).contains(&v) => {
            push_err(
                errors,
                "/reminderMinutes",
                "out_of_range",
                "reminderMinutes must be between 0 and 40320.",
            );
            None
        }
        // Exception rows store no reminder of their own (item 18); an inherited master
        // reminder must not fail this check for them.
        Some(_) if kind == "ooo" && !exception_row => {
            push_err(
                errors,
                "/reminderMinutes",
                "invalid",
                "Out-of-office events cannot have a reminder.",
            );
            None
        }
        Some(v) => Some(Some(v as i32)),
    }
}

pub(super) fn push_err(errors: &mut Vec<FieldError>, field: &str, code: &str, message: &str) {
    if !errors.iter().any(|e| e.field == field) {
        errors.push(FieldError {
            field: field.to_owned(),
            code: code.to_owned(),
            message: message.to_owned(),
        });
    }
}
