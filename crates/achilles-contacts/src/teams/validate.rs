//! Pure validation and roster normalization for teams.

use std::collections::HashSet;

use achilles_core::error::FieldError;
use uuid::Uuid;

use crate::error::ContactsError;

const MAX_HANDLE_LEN: usize = 50;
const MAX_NAME_LEN: usize = 120;
const MAX_DESCRIPTION_LEN: usize = 500;

/// Validated pure-string fields for creating a team (before membership eligibility checks).
pub(super) struct ValidatedCreateFields {
    pub name: String,
    pub description: String,
    pub lead_id: Option<Uuid>,
    pub member_ids: Vec<(usize, Option<Uuid>)>,
}

/// Validated pure fields for updating a team (before membership eligibility checks).
#[derive(Clone)]
pub(super) struct ValidatedUpdateFields {
    pub handle: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub lead_id: Option<Uuid>,
    pub auto_space: Option<bool>,
    /// `None` leaves the default Space, `Some(None)` clears it, `Some(Some(id))` links it.
    pub default_space_id: Option<Option<Uuid>>,
}

/// The one message every refused default Space gives, so a missing, foreign, private or
/// other-team Space (or a malformed id) reveals nothing about which kind it was.
pub(crate) const DEFAULT_SPACE_MESSAGE: &str =
    "Choose a company Space or a Space that belongs to this team.";

/// Parses a UUID path parameter, mapping any failure to `400 invalid_request` on `param`.
pub fn parse_path_uuid(param: &str, raw: &str) -> Result<Uuid, ContactsError> {
    Uuid::parse_str(raw).map_err(|_| ContactsError::field(param, "invalid", "Use a valid UUID."))
}

/// Validates a team handle against `^[a-z0-9][a-z0-9_-]{0,49}$` without trimming or lowercasing.
#[must_use]
pub fn is_valid_handle(handle: &str) -> bool {
    let mut bytes = handle.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    handle.len() <= MAX_HANDLE_LEN
        && (first.is_ascii_lowercase() || first.is_ascii_digit())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

pub(crate) fn validate_name(raw: &str) -> Result<String, FieldError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_NAME_LEN
        || trimmed.chars().any(char::is_control)
    {
        return Err(field_error(
            "/name",
            "invalid",
            "Use 1 to 120 characters without control characters.",
        ));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_description(raw: &str) -> Result<String, FieldError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_DESCRIPTION_LEN || trimmed.chars().any(char::is_control) {
        return Err(field_error(
            "/description",
            "invalid",
            "Use at most 500 characters without control characters.",
        ));
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn validate_handle_field(handle: &str, errors: &mut Vec<FieldError>) {
    if !is_valid_handle(handle) {
        errors.push(field_error(
            "/handle",
            "invalid",
            "Use 1 to 50 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.",
        ));
    }
}

pub(crate) fn validate_patch_handle(
    handle: Option<Option<String>>,
    errors: &mut Vec<FieldError>,
) -> Option<String> {
    match handle {
        None => None,
        Some(None) => {
            errors.push(field_error("/handle", "invalid", "Handle cannot be null."));
            None
        }
        Some(Some(value)) if !is_valid_handle(&value) => {
            errors.push(field_error(
                "/handle",
                "invalid",
                "Use 1 to 50 lowercase letters, digits, underscores or hyphens, starting with a letter or digit.",
            ));
            None
        }
        Some(Some(value)) => Some(value),
    }
}

pub(crate) fn validate_patch_name(
    name: Option<Option<String>>,
    errors: &mut Vec<FieldError>,
) -> Option<String> {
    match name {
        None => None,
        Some(None) => {
            errors.push(field_error("/name", "invalid", "Name cannot be null."));
            None
        }
        Some(Some(value)) => match validate_name(&value) {
            Ok(trimmed) => Some(trimmed),
            Err(err) => {
                errors.push(err);
                None
            }
        },
    }
}

pub(crate) fn validate_patch_description(
    description: Option<Option<String>>,
    errors: &mut Vec<FieldError>,
) -> Option<String> {
    match description {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/description",
                "invalid",
                "Description cannot be null.",
            ));
            None
        }
        Some(Some(value)) => match validate_description(&value) {
            Ok(trimmed) => Some(trimmed),
            Err(err) => {
                errors.push(err);
                None
            }
        },
    }
}

pub(super) fn validate_create_fields(
    handle: &str,
    name: &str,
    description: &str,
    raw_lead_id: &str,
    raw_member_ids: &[String],
    errors: &mut Vec<FieldError>,
) -> ValidatedCreateFields {
    validate_handle_field(handle, errors);
    let name = match validate_name(name) {
        Ok(value) => value,
        Err(err) => {
            errors.push(err);
            String::new()
        }
    };
    let description = match validate_description(description) {
        Ok(value) => value,
        Err(err) => {
            errors.push(err);
            String::new()
        }
    };
    let lead_id = Uuid::parse_str(raw_lead_id).ok();
    let member_ids = raw_member_ids
        .iter()
        .enumerate()
        .map(|(idx, raw)| (idx, Uuid::parse_str(raw).ok()))
        .collect();
    ValidatedCreateFields {
        name,
        description,
        lead_id,
        member_ids,
    }
}

pub(super) fn validate_update_fields(
    handle: Option<Option<String>>,
    name: Option<Option<String>>,
    description: Option<Option<String>>,
    lead_id: Option<Option<String>>,
    auto_space: Option<Option<bool>>,
    default_space_id: Option<Option<String>>,
    errors: &mut Vec<FieldError>,
) -> ValidatedUpdateFields {
    let handle = validate_patch_handle(handle, errors);
    let name = validate_patch_name(name, errors);
    let description = validate_patch_description(description, errors);

    let lead_id = match lead_id {
        None => None,
        Some(None) => {
            errors.push(field_error("/leadId", "invalid", "Lead cannot be null."));
            None
        }
        Some(Some(raw)) => match Uuid::parse_str(&raw) {
            Ok(id) => Some(id),
            Err(_) => {
                errors.push(field_error(
                    "/leadId",
                    "invalid",
                    "Lead must be an active or invited non-guest member of this organization.",
                ));
                None
            }
        },
    };

    let auto_space = match auto_space {
        None => None,
        Some(None) => {
            errors.push(field_error(
                "/autoSpace",
                "invalid",
                "autoSpace cannot be null.",
            ));
            None
        }
        Some(Some(value)) => Some(value),
    };

    // A malformed id gets the same field error as every refused Space; which kind of
    // Space it named is never said. `null` is a real value here: it clears the link.
    let default_space_id = match default_space_id {
        None => None,
        Some(None) => Some(None),
        Some(Some(raw)) => match Uuid::parse_str(&raw) {
            Ok(id) => Some(Some(id)),
            Err(_) => {
                errors.push(field_error(
                    "/defaultSpaceId",
                    "invalid",
                    DEFAULT_SPACE_MESSAGE,
                ));
                None
            }
        },
    };

    ValidatedUpdateFields {
        handle,
        name,
        description,
        lead_id,
        auto_space,
        default_space_id,
    }
}

pub(super) fn dedupe_roster(lead_id: Uuid, member_ids: &[Uuid]) -> Vec<Uuid> {
    let mut seen = HashSet::with_capacity(member_ids.len() + 1);
    let mut roster = Vec::with_capacity(member_ids.len() + 1);
    seen.insert(lead_id);
    roster.push(lead_id);
    for &id in member_ids {
        if seen.insert(id) {
            roster.push(id);
        }
    }
    roster
}

pub(crate) fn field_error(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn handle_rules_match_regex() {
        for ok in ["a", "0", "platform", "core-eng_1", &"a".repeat(50)] {
            assert!(is_valid_handle(ok), "expected valid handle: {ok}");
        }
        for bad in [
            "",
            "Upper",
            "-lead",
            "_lead",
            "has space",
            "a".repeat(51).as_str(),
            "a\n",
        ] {
            assert!(!is_valid_handle(bad), "expected invalid handle: {bad:?}");
        }
    }

    #[test]
    fn name_and_description_trim_and_reject_control_chars() {
        assert_eq!(validate_name("  Platform  ").unwrap(), "Platform");
        assert!(validate_name("   ").is_err());
        assert!(validate_name(&"x".repeat(121)).is_err());
        assert!(validate_name("bad\u{0007}name").is_err());

        assert_eq!(validate_description("  Core team  ").unwrap(), "Core team");
        assert_eq!(validate_description("   ").unwrap(), "");
        assert!(validate_description(&"x".repeat(501)).is_err());
        assert!(validate_description("bad\u{0000}desc").is_err());
    }

    #[test]
    fn update_validation_reports_every_null_and_bad_field() {
        let mut errors = Vec::new();
        validate_update_fields(
            Some(None),
            Some(None),
            Some(None),
            Some(None),
            Some(None),
            None,
            &mut errors,
        );
        let fields: Vec<&str> = errors.iter().map(|e| e.field.as_str()).collect();
        assert_eq!(
            fields,
            ["/handle", "/name", "/description", "/leadId", "/autoSpace"]
        );
    }

    #[test]
    fn path_uuid_validation_names_param() {
        let valid = Uuid::now_v7();
        assert_eq!(
            parse_path_uuid("teamId", &valid.to_string()).unwrap(),
            valid
        );
        let err = parse_path_uuid("teamId", "not-a-uuid").unwrap_err();
        match err {
            ContactsError::Invalid(errors) => assert_eq!(errors[0].field, "teamId"),
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn dedupe_roster_puts_lead_first_and_preserves_order() {
        let lead = Uuid::from_u128(1);
        let m1 = Uuid::from_u128(2);
        let m2 = Uuid::from_u128(3);
        assert_eq!(dedupe_roster(lead, &[m1, lead, m2, m1]), vec![lead, m1, m2]);
    }
}
