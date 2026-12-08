//! Validation and PATCH merging for single calendar events.

use achilles_contacts::ContactsError;
use achilles_core::error::FieldError;
use jiff::Timestamp;
use serde_json::Value;
use uuid::Uuid;

use super::time::{
    MAX_ALL_DAY_SPAN_DAYS, MAX_DURATION_MINUTES, all_day_sort_at, parse_event_date,
    parse_wall_clock, resolve_allowlisted_tz, resolve_timed,
};
use super::types::{CreateEvent, UpdateEvent};
use super::validate_fields::{
    check_conference_forgery, parse_opt_uuid, push_err, validate_attendee_ids, validate_conference,
    validate_description, validate_location, validate_reminder_minutes, validate_title,
};

pub const MAX_TITLE_LEN: usize = 200;
pub const MAX_DESCRIPTION_LEN: usize = 4000;
pub const MAX_LOCATION_LEN: usize = 200;
pub const MAX_ATTENDEES: usize = 100;
pub const MAX_CONFERENCE_BYTES: usize = 2048;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidatedEvent {
    pub title: String,
    pub layer: String,
    pub team_id: Option<Uuid>,
    pub kind: String,
    pub show_as: String,
    pub visibility: String,
    pub description: String,
    pub location: String,
    pub color: String,
    pub room_id: Option<Uuid>,
    pub agenda_doc_id: Option<Uuid>,
    pub conference: Option<Value>,
    pub attendee_ids: Vec<Uuid>,
    pub is_all_day: bool,
    pub start_local: Option<String>,
    pub time_zone: Option<String>,
    pub duration_minutes: Option<i32>,
    pub start_at: Option<Timestamp>,
    pub end_at: Option<Timestamp>,
    pub start_on: Option<String>,
    pub end_on: Option<String>,
    pub sort_at: Timestamp,
    pub reminder_minutes: Option<i32>,
}

#[derive(Clone, Debug)]
pub struct ExistingEventValues {
    pub title: String,
    pub layer: String,
    pub team_id: Option<Uuid>,
    pub kind: String,
    pub show_as: String,
    pub visibility: String,
    pub description: String,
    pub location: String,
    pub color: String,
    pub room_id: Option<Uuid>,
    pub agenda_doc_id: Option<Uuid>,
    pub conference: Option<Value>,
    pub attendee_ids: Vec<Uuid>,
    pub is_all_day: bool,
    pub start_local: Option<String>,
    pub time_zone: Option<String>,
    pub duration_minutes: Option<i32>,
    pub start_on: Option<String>,
    pub end_on: Option<String>,
    pub reminder_minutes: Option<i32>,
}

/// Validates a `CreateEvent` input, reporting all failing fields together (at most one error per
/// field).
pub fn validate_create_event(
    organizer_id: Uuid,
    input: &CreateEvent,
) -> Result<ValidatedEvent, ContactsError> {
    let mut errors = Vec::new();
    let kind_raw = input.kind.as_deref().unwrap_or("event");
    let default_show_as = if kind_raw == "ooo" { "ooo" } else { "busy" };

    let raw = RawMergedEvent {
        title: Some(input.title.as_str()),
        layer: input.layer.as_deref().unwrap_or("personal"),
        team_id: input.team_id.as_deref(),
        kind: kind_raw,
        show_as: input.show_as.as_deref().unwrap_or(default_show_as),
        visibility: input.visibility.as_deref().unwrap_or("default"),
        description: input.description.as_deref().unwrap_or(""),
        location: input.location.as_deref().unwrap_or(""),
        color: input.color.as_deref().unwrap_or("blue"),
        room_id: input.room_id.as_deref(),
        agenda_doc_id: input.agenda_doc_id.as_deref(),
        conference: input.conference.as_ref().filter(|v| !v.is_null()),
        attendee_ids: input.attendee_ids.as_deref().unwrap_or(&[]),
        is_all_day: input.is_all_day.unwrap_or(false),
        start_local: input.start_local.as_deref(),
        time_zone: input.time_zone.as_deref(),
        duration_minutes: input.duration_minutes,
        start_on: input.start_on.as_deref(),
        end_on: input.end_on.as_deref(),
        reminder_minutes: input.reminder_minutes,
        exception_row: false,
    };

    check_conference_forgery(input.conference.as_ref(), None, &mut errors);
    let valid = validate_merged(organizer_id, &raw, &mut errors)?;
    if let Some(raw_rrule) = input.rrule.as_deref() {
        let start = super::recurrence::series_start_from_validated(&valid)?;
        super::rrule::parse_rule(raw_rrule, &start, valid.room_id.is_some())
            .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?;
    }
    Ok(valid)
}

/// Merges an `UpdateEvent` onto `existing` and validates the resulting event as a whole.
pub fn validate_patch_event(
    organizer_id: Uuid,
    existing: &ExistingEventValues,
    patch: &UpdateEvent,
) -> Result<ValidatedEvent, ContactsError> {
    validate_patch_event_inner(organizer_id, existing, patch, false)
}

/// Like `validate_patch_event`, but for a patch addressing an exception row: the row stores no
/// reminder of its own (item 18), so the master's inherited reminder must not fail the
/// out-of-office reminder check.
pub fn validate_patch_event_for_exception(
    organizer_id: Uuid,
    existing: &ExistingEventValues,
    patch: &UpdateEvent,
) -> Result<ValidatedEvent, ContactsError> {
    validate_patch_event_inner(organizer_id, existing, patch, true)
}

fn validate_patch_event_inner(
    organizer_id: Uuid,
    existing: &ExistingEventValues,
    patch: &UpdateEvent,
    exception_row: bool,
) -> Result<ValidatedEvent, ContactsError> {
    let mut errors = Vec::new();

    let title = match &patch.title {
        None => Some(existing.title.as_str()),
        Some(None) => {
            push_err(&mut errors, "/title", "invalid", "Title cannot be null.");
            None
        }
        Some(Some(v)) => Some(v.as_str()),
    };

    let layer = match &patch.layer {
        None => existing.layer.as_str(),
        Some(None) => {
            push_err(&mut errors, "/layer", "invalid", "Layer cannot be null.");
            existing.layer.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let leaving_team = existing.layer == "team" && layer != "team";
    let existing_team_str = existing.team_id.map(|id| id.to_string());
    let team_id_owned: Option<String> = match &patch.team_id {
        None => {
            if leaving_team {
                None
            } else {
                existing_team_str
            }
        }
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };

    let kind = match &patch.kind {
        None => existing.kind.as_str(),
        Some(None) => {
            push_err(&mut errors, "/kind", "invalid", "Kind cannot be null.");
            existing.kind.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let kind_changed = patch.kind.as_ref().is_some_and(|inner| {
        inner
            .as_deref()
            .is_some_and(|next_kind| next_kind != existing.kind)
    });
    let show_as = match &patch.show_as {
        None => {
            if kind_changed {
                if kind == "ooo" { "ooo" } else { "busy" }
            } else {
                existing.show_as.as_str()
            }
        }
        Some(None) => {
            push_err(&mut errors, "/showAs", "invalid", "showAs cannot be null.");
            existing.show_as.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let visibility = match &patch.visibility {
        None => existing.visibility.as_str(),
        Some(None) => {
            push_err(
                &mut errors,
                "/visibility",
                "invalid",
                "Visibility cannot be null.",
            );
            existing.visibility.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let description = match &patch.description {
        None => existing.description.as_str(),
        Some(None) => {
            push_err(
                &mut errors,
                "/description",
                "invalid",
                "Description cannot be null.",
            );
            existing.description.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let location = match &patch.location {
        None => existing.location.as_str(),
        Some(None) => {
            push_err(
                &mut errors,
                "/location",
                "invalid",
                "Location cannot be null.",
            );
            existing.location.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let color = match &patch.color {
        None => existing.color.as_str(),
        Some(None) => {
            push_err(&mut errors, "/color", "invalid", "Color cannot be null.");
            existing.color.as_str()
        }
        Some(Some(v)) => v.as_str(),
    };

    let existing_room_str = existing.room_id.map(|id| id.to_string());
    let room_id_owned: Option<String> = match &patch.room_id {
        None => existing_room_str,
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };

    let existing_agenda_str = existing.agenda_doc_id.map(|id| id.to_string());
    let agenda_owned: Option<String> = match &patch.agenda_doc_id {
        None => existing_agenda_str,
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };

    let supplied_conference = match &patch.conference {
        Some(Some(v)) => Some(v),
        _ => None,
    };
    check_conference_forgery(
        supplied_conference,
        existing.conference.as_ref(),
        &mut errors,
    );

    let conference = match &patch.conference {
        None => existing.conference.as_ref(),
        Some(None) => None,
        Some(Some(v)) => (!v.is_null()).then_some(v),
    };

    let existing_attendees_str: Vec<String> = existing
        .attendee_ids
        .iter()
        .map(ToString::to_string)
        .collect();
    let attendee_ids_owned: Vec<String> = match &patch.attendee_ids {
        None => existing_attendees_str,
        Some(None) => {
            push_err(
                &mut errors,
                "/attendeeIds",
                "invalid",
                "attendeeIds cannot be null.",
            );
            existing_attendees_str
        }
        Some(Some(v)) => v.clone(),
    };

    let is_all_day = match patch.is_all_day {
        None => existing.is_all_day,
        Some(None) => {
            push_err(
                &mut errors,
                "/isAllDay",
                "invalid",
                "isAllDay cannot be null.",
            );
            existing.is_all_day
        }
        Some(Some(v)) => v,
    };

    let mode_changed = is_all_day != existing.is_all_day;
    let start_local_owned: Option<String> = match &patch.start_local {
        None => {
            if mode_changed {
                None
            } else {
                existing.start_local.clone()
            }
        }
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };
    let time_zone_owned: Option<String> = match &patch.time_zone {
        None => {
            if mode_changed {
                None
            } else {
                existing.time_zone.clone()
            }
        }
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };
    let duration_minutes = match patch.duration_minutes {
        None => {
            if mode_changed {
                None
            } else {
                existing.duration_minutes.map(i64::from)
            }
        }
        Some(None) => None,
        Some(Some(v)) => Some(v),
    };
    let start_on_owned: Option<String> = match &patch.start_on {
        None => {
            if mode_changed {
                None
            } else {
                existing.start_on.clone()
            }
        }
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };
    let end_on_owned: Option<String> = match &patch.end_on {
        None => {
            if mode_changed {
                None
            } else {
                existing.end_on.clone()
            }
        }
        Some(None) => None,
        Some(Some(v)) => Some(v.clone()),
    };

    let reminder_minutes = match patch.reminder_minutes {
        None => existing.reminder_minutes.map(i64::from),
        Some(None) => None,
        Some(Some(v)) => Some(v),
    };

    let raw = RawMergedEvent {
        title,
        layer,
        team_id: team_id_owned.as_deref(),
        kind,
        show_as,
        visibility,
        description,
        location,
        color,
        room_id: room_id_owned.as_deref(),
        agenda_doc_id: agenda_owned.as_deref(),
        conference,
        attendee_ids: &attendee_ids_owned,
        is_all_day,
        start_local: start_local_owned.as_deref(),
        time_zone: time_zone_owned.as_deref(),
        duration_minutes,
        start_on: start_on_owned.as_deref(),
        end_on: end_on_owned.as_deref(),
        reminder_minutes,
        exception_row,
    };

    validate_merged(organizer_id, &raw, &mut errors)
}

struct RawMergedEvent<'a> {
    title: Option<&'a str>,
    layer: &'a str,
    team_id: Option<&'a str>,
    kind: &'a str,
    show_as: &'a str,
    visibility: &'a str,
    description: &'a str,
    location: &'a str,
    color: &'a str,
    room_id: Option<&'a str>,
    agenda_doc_id: Option<&'a str>,
    conference: Option<&'a Value>,
    attendee_ids: &'a [String],
    is_all_day: bool,
    start_local: Option<&'a str>,
    time_zone: Option<&'a str>,
    duration_minutes: Option<i64>,
    start_on: Option<&'a str>,
    end_on: Option<&'a str>,
    reminder_minutes: Option<i64>,
    exception_row: bool,
}

fn validate_merged(
    organizer_id: Uuid,
    raw: &RawMergedEvent<'_>,
    errors: &mut Vec<FieldError>,
) -> Result<ValidatedEvent, ContactsError> {
    let title = match raw.title {
        Some(t) => validate_title(t, errors),
        None => None,
    };
    let description = validate_description(raw.description, errors);
    let location = validate_location(raw.location, errors);

    let layer_ok = matches!(raw.layer, "personal" | "team" | "rooms");
    if !layer_ok {
        push_err(
            errors,
            "/layer",
            "invalid",
            "Use \"personal\", \"team\", or \"rooms\".",
        );
    }

    let kind_ok = matches!(raw.kind, "event" | "ooo");
    if !kind_ok {
        push_err(errors, "/kind", "invalid", "Use \"event\" or \"ooo\".");
    }

    let show_as_ok = matches!(raw.show_as, "busy" | "tentative" | "free" | "ooo");
    if !show_as_ok {
        push_err(
            errors,
            "/showAs",
            "invalid",
            "Use \"busy\", \"tentative\", \"free\", or \"ooo\".",
        );
    }

    let visibility_ok = matches!(raw.visibility, "default" | "private");
    if !visibility_ok {
        push_err(
            errors,
            "/visibility",
            "invalid",
            "Use \"default\" or \"private\".",
        );
    }

    let color_ok = matches!(raw.color, "blue" | "emerald" | "amber" | "sky");
    if !color_ok {
        push_err(
            errors,
            "/color",
            "invalid",
            "Use \"blue\", \"emerald\", \"amber\", or \"sky\".",
        );
    }

    let team_id = parse_opt_uuid(raw.team_id, "/teamId", errors);
    let room_id = parse_opt_uuid(raw.room_id, "/roomId", errors);
    let agenda_doc_id = parse_opt_uuid(raw.agenda_doc_id, "/agendaDocId", errors);
    let conference = validate_conference(raw.conference, errors);
    let attendee_ids = validate_attendee_ids(organizer_id, raw.attendee_ids, errors);
    let reminder_minutes =
        validate_reminder_minutes(raw.reminder_minutes, raw.kind, errors, raw.exception_row);

    // Combination rules.
    if kind_ok && raw.kind == "ooo" {
        if show_as_ok && raw.show_as != "ooo" {
            push_err(
                errors,
                "/showAs",
                "invalid",
                "Out-of-office events must use showAs \"ooo\".",
            );
        }
        if layer_ok && raw.layer != "personal" {
            push_err(
                errors,
                "/layer",
                "invalid",
                "Out-of-office events must be on the \"personal\" layer.",
            );
        }
        if raw.room_id.is_some() {
            push_err(
                errors,
                "/roomId",
                "invalid",
                "Out-of-office events cannot book a meeting room.",
            );
        }
    } else if kind_ok && raw.kind == "event" && show_as_ok && raw.show_as == "ooo" {
        push_err(
            errors,
            "/showAs",
            "invalid",
            "Only out-of-office events can use showAs \"ooo\".",
        );
    }

    if layer_ok && raw.layer == "team" {
        if raw.team_id.is_none() {
            push_err(
                errors,
                "/teamId",
                "required",
                "teamId is required on the \"team\" layer.",
            );
        }
    } else if layer_ok && raw.team_id.is_some() {
        push_err(
            errors,
            "/teamId",
            "invalid",
            "teamId is allowed only on the \"team\" layer.",
        );
    }

    if layer_ok && raw.layer == "rooms" {
        if raw.room_id.is_none() {
            push_err(
                errors,
                "/roomId",
                "required",
                "roomId is required on the \"rooms\" layer.",
            );
        }
        if visibility_ok && raw.visibility == "private" {
            push_err(
                errors,
                "/visibility",
                "invalid",
                "Events on the \"rooms\" layer cannot be private.",
            );
        }
    }

    if raw.is_all_day && raw.room_id.is_some() {
        push_err(
            errors,
            "/roomId",
            "invalid",
            "All-day events cannot book a meeting room.",
        );
    }

    // Timing validation.
    let timing = if raw.is_all_day {
        if raw.start_local.is_some() {
            push_err(
                errors,
                "/startLocal",
                "invalid",
                "startLocal is not allowed on all-day events.",
            );
        }
        if raw.time_zone.is_some() {
            push_err(
                errors,
                "/timeZone",
                "invalid",
                "timeZone is not allowed on all-day events.",
            );
        }
        if raw.duration_minutes.is_some() {
            push_err(
                errors,
                "/durationMinutes",
                "invalid",
                "durationMinutes is not allowed on all-day events.",
            );
        }

        let start_date = match raw.start_on {
            None => {
                push_err(
                    errors,
                    "/startOn",
                    "required",
                    "startOn is required for all-day events.",
                );
                None
            }
            Some(s) => match parse_event_date(s) {
                Ok(d) => Some(d),
                Err(msg) => {
                    push_err(errors, "/startOn", "invalid_format", msg);
                    None
                }
            },
        };
        let end_date = match raw.end_on {
            None => {
                push_err(
                    errors,
                    "/endOn",
                    "required",
                    "endOn is required for all-day events.",
                );
                None
            }
            Some(s) => match parse_event_date(s) {
                Ok(d) => Some(d),
                Err(msg) => {
                    push_err(errors, "/endOn", "invalid_format", msg);
                    None
                }
            },
        };

        if let (Some(s), Some(e)) = (start_date, end_date) {
            if e < s {
                push_err(
                    errors,
                    "/endOn",
                    "invalid",
                    "endOn must be on or after startOn.",
                );
                None
            } else if s.until(e).map(|span| span.get_days()).unwrap_or(i32::MAX)
                > MAX_ALL_DAY_SPAN_DAYS
            {
                push_err(
                    errors,
                    "/endOn",
                    "out_of_range",
                    "All-day events cannot span more than 366 days.",
                );
                None
            } else {
                match all_day_sort_at(s) {
                    Ok(sort_at) => Some(ValidatedTiming::AllDay {
                        start_on: s.to_string(),
                        end_on: e.to_string(),
                        sort_at,
                    }),
                    Err(msg) => {
                        push_err(errors, "/startOn", "invalid", msg);
                        None
                    }
                }
            }
        } else {
            None
        }
    } else {
        if raw.start_on.is_some() {
            push_err(
                errors,
                "/startOn",
                "invalid",
                "startOn is only allowed on all-day events.",
            );
        }
        if raw.end_on.is_some() {
            push_err(
                errors,
                "/endOn",
                "invalid",
                "endOn is only allowed on all-day events.",
            );
        }

        let parsed_local = match raw.start_local {
            None => {
                push_err(
                    errors,
                    "/startLocal",
                    "required",
                    "startLocal is required for timed events.",
                );
                None
            }
            Some(s) => match parse_wall_clock(s) {
                Ok(pair) => Some(pair),
                Err(msg) => {
                    push_err(errors, "/startLocal", "invalid_format", msg);
                    None
                }
            },
        };

        let parsed_tz = match raw.time_zone {
            None => {
                push_err(
                    errors,
                    "/timeZone",
                    "required",
                    "timeZone is required for timed events.",
                );
                None
            }
            Some(s) => match resolve_allowlisted_tz(s) {
                Ok(tz) => Some((tz, s.to_owned())),
                Err(msg) => {
                    push_err(errors, "/timeZone", "invalid", msg);
                    None
                }
            },
        };

        let parsed_duration = match raw.duration_minutes {
            None => {
                push_err(
                    errors,
                    "/durationMinutes",
                    "required",
                    "durationMinutes is required for timed events.",
                );
                None
            }
            Some(d) if (1..=MAX_DURATION_MINUTES).contains(&d) => i32::try_from(d).ok(),
            Some(_) => {
                push_err(
                    errors,
                    "/durationMinutes",
                    "out_of_range",
                    "durationMinutes must be between 1 and 10080.",
                );
                None
            }
        };

        if let (Some((dt, local_str)), Some((tz, tz_str)), Some(dur)) =
            (parsed_local, parsed_tz, parsed_duration)
        {
            match resolve_timed(dt, &tz, i64::from(dur)) {
                Ok((start_at, end_at)) => Some(ValidatedTiming::Timed {
                    start_local: local_str,
                    time_zone: tz_str,
                    duration_minutes: dur,
                    start_at,
                    end_at,
                }),
                Err(msg) => {
                    push_err(errors, "/startLocal", "invalid", msg);
                    None
                }
            }
        } else {
            None
        }
    };

    if !errors.is_empty() {
        return Err(ContactsError::Invalid(std::mem::take(errors)));
    }

    let (
        Some(title),
        Some(description),
        Some(location),
        Some(team_id),
        Some(room_id),
        Some(agenda_doc_id),
        Some(conference),
        Some(attendee_ids),
        Some(timing),
        Some(reminder_minutes),
    ) = (
        title,
        description,
        location,
        team_id,
        room_id,
        agenda_doc_id,
        conference,
        attendee_ids,
        timing,
        reminder_minutes,
    )
    else {
        return Err(ContactsError::Invalid(std::mem::take(errors)));
    };

    let (start_local, time_zone, duration_minutes, start_at, end_at, start_on, end_on, sort_at) =
        match timing {
            ValidatedTiming::Timed {
                start_local,
                time_zone,
                duration_minutes,
                start_at,
                end_at,
            } => (
                Some(start_local),
                Some(time_zone),
                Some(duration_minutes),
                Some(start_at),
                Some(end_at),
                None,
                None,
                start_at,
            ),
            ValidatedTiming::AllDay {
                start_on,
                end_on,
                sort_at,
            } => (
                None,
                None,
                None,
                None,
                None,
                Some(start_on),
                Some(end_on),
                sort_at,
            ),
        };

    Ok(ValidatedEvent {
        title,
        layer: raw.layer.to_owned(),
        team_id,
        kind: raw.kind.to_owned(),
        show_as: raw.show_as.to_owned(),
        visibility: raw.visibility.to_owned(),
        description,
        location,
        color: raw.color.to_owned(),
        room_id,
        agenda_doc_id,
        conference,
        attendee_ids,
        is_all_day: raw.is_all_day,
        start_local,
        time_zone,
        duration_minutes,
        start_at,
        end_at,
        start_on,
        end_on,
        sort_at,
        reminder_minutes,
    })
}

enum ValidatedTiming {
    Timed {
        start_local: String,
        time_zone: String,
        duration_minutes: i32,
        start_at: Timestamp,
        end_at: Timestamp,
    },
    AllDay {
        start_on: String,
        end_on: String,
        sort_at: Timestamp,
    },
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#[allow(clippy::panic, reason = "tests")]
mod tests {
    use super::*;

    fn fields(err: ContactsError) -> Vec<String> {
        match err {
            ContactsError::Invalid(list) => {
                let mut f: Vec<String> = list.into_iter().map(|e| e.field).collect();
                f.sort();
                f
            }
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[test]
    fn validates_defaults_and_ignores_single_organizer_in_attendees() {
        let org = Uuid::now_v7();
        let guest = Uuid::now_v7();
        let valid = validate_create_event(
            org,
            &CreateEvent {
                title: "  Planning  ".to_owned(),
                attendee_ids: Some(vec![org.to_string(), guest.to_string()]),
                start_local: Some("2026-12-14T09:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(valid.title, "Planning");
        assert_eq!(valid.layer, "personal");
        assert_eq!(valid.kind, "event");
        assert_eq!(valid.show_as, "busy");
        assert_eq!(valid.attendee_ids, vec![guest]);

        let dup = validate_create_event(
            org,
            &CreateEvent {
                title: "Dup".to_owned(),
                attendee_ids: Some(vec![org.to_string(), org.to_string()]),
                start_local: Some("2026-12-14T09:00:00".to_owned()),
                time_zone: Some("Asia/Jakarta".to_owned()),
                duration_minutes: Some(30),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(fields(dup), ["/attendeeIds/1"]);
    }

    #[test]
    fn patch_mode_switch_clears_old_mode_and_requires_new_mode() {
        let org = Uuid::now_v7();
        let existing = ExistingEventValues {
            title: "Sync".to_owned(),
            layer: "team".to_owned(),
            team_id: Some(Uuid::now_v7()),
            kind: "event".to_owned(),
            show_as: "busy".to_owned(),
            visibility: "default".to_owned(),
            description: String::new(),
            location: String::new(),
            color: "blue".to_owned(),
            room_id: None,
            agenda_doc_id: None,
            conference: None,
            attendee_ids: Vec::new(),
            is_all_day: false,
            start_local: Some("2026-12-14T09:00:00".to_owned()),
            time_zone: Some("Asia/Jakarta".to_owned()),
            duration_minutes: Some(30),
            start_on: None,
            end_on: None,
            reminder_minutes: None,
        };

        let missing_dates = validate_patch_event(
            org,
            &existing,
            &UpdateEvent {
                is_all_day: Some(Some(true)),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(fields(missing_dates), ["/endOn", "/startOn"]);

        let switched = validate_patch_event(
            org,
            &existing,
            &UpdateEvent {
                layer: Some(Some("personal".to_owned())),
                kind: Some(Some("ooo".to_owned())),
                is_all_day: Some(Some(true)),
                start_on: Some(Some("2026-12-21".to_owned())),
                end_on: Some(Some("2026-12-22".to_owned())),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(switched.layer, "personal");
        assert_eq!(switched.team_id, None);
        assert_eq!(switched.kind, "ooo");
        assert_eq!(switched.show_as, "ooo");
        assert!(switched.is_all_day);
    }
}
