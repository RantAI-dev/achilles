//! Parsing and validation of `calendar.json` for `seed-dev`.

use std::collections::{HashMap, HashSet};

use achilles_auth::OrgRole;
use achilles_calendar::CreateEvent;
use achilles_calendar::events::rrule::{SeriesStart, index_of_instance_key, parse_rule};
use achilles_calendar::events::time::{
    format_timestamp_ms, parse_event_date, parse_wall_clock, resolve_allowlisted_tz, resolve_timed,
};
use achilles_calendar::events::validate::{ValidatedEvent, validate_create_event};
use achilles_calendar::holidays::{CreateHoliday, ValidatedHoliday, validate_create_holiday};
use achilles_calendar::rooms::{CreateRoom, ValidatedRoom, validate_create_room};
use achilles_calendar::settings::{ValidatedSeedSettings, validate_seed_settings};
use achilles_contacts::profile::WorkingHours;
use serde::Deserialize;
use serde_json::Value;
use sqlx::types::Uuid;

use super::{FixtureError, TeamSpec, UserSpec};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawCalendar {
    pub settings: RawCalendarSettings,
    pub holidays: Vec<RawHoliday>,
    pub rooms: Vec<RawRoom>,
    #[serde(default)]
    pub events: Vec<RawEvent>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawEvent {
    pub id: String,
    pub organizer_id: String,
    pub title: String,
    #[serde(default)]
    pub layer: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub show_as: Option<String>,
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub location: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub room_id: Option<String>,
    #[serde(default)]
    pub agenda_doc_id: Option<String>,
    #[serde(default)]
    pub conference: Option<Value>,
    #[serde(default)]
    pub attendee_ids: Option<Vec<String>>,
    pub is_all_day: bool,
    #[serde(default)]
    pub start_local: Option<String>,
    #[serde(default)]
    pub time_zone: Option<String>,
    #[serde(default)]
    pub duration_minutes: Option<i64>,
    #[serde(default)]
    pub start_on: Option<String>,
    #[serde(default)]
    pub end_on: Option<String>,
    #[serde(default)]
    pub rrule: Option<String>,
    #[serde(default)]
    pub exceptions: Option<Vec<RawException>>,
}

/// One occurrence of a series moved to a new start. `originalStartLocal` names the occurrence.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawException {
    pub original_start_local: String,
    pub start_local: String,
    pub title: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawCalendarSettings {
    pub id: String,
    pub working_hours: RawWorkingHours,
    pub week_starts_on: String,
    pub default_time_zone: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawWorkingHours {
    pub days: Vec<u8>,
    pub start: String,
    pub end: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawHoliday {
    pub id: String,
    pub occurs_on: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawRoom {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub floor: Option<String>,
    pub capacity: i64,
    #[serde(default)]
    pub equipment: Option<Vec<String>>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub is_approval_required: Option<bool>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct CalendarSpec {
    pub org_id: Uuid,
    pub settings: CalendarSettingsSpec,
    pub holidays: Vec<HolidaySpec>,
    pub rooms: Vec<RoomSpec>,
    pub events: Vec<EventSpec>,
}

#[derive(Debug, Clone)]
pub(crate) struct EventSpec {
    pub id: Uuid,
    pub organizer_id: Uuid,
    pub input: CreateEvent,
    pub validated: ValidatedEvent,
    /// The series rule in the form the stored row keeps (`Rule::canonical`). None for a single event.
    pub canonical_rrule: Option<String>,
    /// The occurrences this series moves, in fixture order. Empty for a single event.
    pub exceptions: Vec<ExceptionSpec>,
}

#[derive(Debug, Clone)]
pub(crate) struct ExceptionSpec {
    /// The occurrence it replaces, as the `instanceStart` wire instant.
    pub instance_start: String,
    pub start_local: String,
    pub title: String,
}

#[derive(Debug, Clone)]
pub(crate) struct CalendarSettingsSpec {
    pub id: Uuid,
    pub raw_working_hours: WorkingHours,
    pub validated: ValidatedSeedSettings,
}

#[derive(Debug, Clone)]
pub(crate) struct HolidaySpec {
    pub id: Uuid,
    pub validated: ValidatedHoliday,
}

#[derive(Debug, Clone)]
pub(crate) struct RoomSpec {
    pub id: Uuid,
    pub validated: ValidatedRoom,
}

/// Reads `calendar.json` if present; returns `Ok(None)` when the file does not exist.
pub(super) fn validate_calendar(
    primary_org_id: Uuid,
    raw: &RawCalendar,
    user_map: &HashMap<Uuid, &UserSpec>,
    teams: &[TeamSpec],
    seen_ids: &mut HashSet<Uuid>,
) -> Result<CalendarSpec, FixtureError> {
    let raw_wh = WorkingHours {
        days: raw.settings.working_hours.days.clone(),
        start: raw.settings.working_hours.start.clone(),
        end: raw.settings.working_hours.end.clone(),
    };
    let validated_settings = validate_seed_settings(
        &raw_wh,
        &raw.settings.week_starts_on,
        &raw.settings.default_time_zone,
    )
    .map_err(|err| FixtureError(format!("calendar.json /settings: {err}")))?;
    let settings_id = Uuid::parse_str(&raw.settings.id)
        .map_err(|_| FixtureError("calendar.json /settings/id: invalid UUID".to_owned()))?;
    if !seen_ids.insert(settings_id) {
        return Err(FixtureError(format!(
            "calendar.json /settings/id: duplicate id {settings_id}"
        )));
    }

    let mut seen_days = HashSet::with_capacity(raw.holidays.len());
    let mut holidays = Vec::with_capacity(raw.holidays.len());
    for (idx, h) in raw.holidays.iter().enumerate() {
        let id = Uuid::parse_str(&h.id)
            .map_err(|_| FixtureError(format!("calendar.json /holidays/{idx}/id: invalid UUID")))?;
        if !seen_ids.insert(id) {
            return Err(FixtureError(format!(
                "calendar.json /holidays/{idx}/id: duplicate id {id}"
            )));
        }
        let validated = validate_create_holiday(&CreateHoliday {
            occurs_on: h.occurs_on.clone(),
            name: h.name.clone(),
            kind: h.kind.clone(),
        })
        .map_err(|err| FixtureError(format!("calendar.json /holidays/{idx}: {err}")))?;

        if !seen_days.insert(validated.occurs_on.clone()) {
            return Err(FixtureError(format!(
                "calendar.json /holidays/{idx}/occursOn: duplicate holiday date {}",
                validated.occurs_on
            )));
        }
        holidays.push(HolidaySpec { id, validated });
    }

    let mut seen_room_names = HashSet::with_capacity(raw.rooms.len());
    let mut rooms = Vec::with_capacity(raw.rooms.len());
    for (idx, r) in raw.rooms.iter().enumerate() {
        let id = Uuid::parse_str(&r.id)
            .map_err(|_| FixtureError(format!("calendar.json /rooms/{idx}/id: invalid UUID")))?;
        if !seen_ids.insert(id) {
            return Err(FixtureError(format!(
                "calendar.json /rooms/{idx}/id: duplicate id {id}"
            )));
        }
        let validated = validate_create_room(&CreateRoom {
            name: r.name.clone(),
            floor: r.floor.clone(),
            capacity: r.capacity,
            equipment: r.equipment.clone(),
            color: r.color.clone(),
            is_approval_required: r.is_approval_required,
            notes: r.notes.clone(),
        })
        .map_err(|err| FixtureError(format!("calendar.json /rooms/{idx}: {err}")))?;

        if !seen_room_names.insert(validated.name.to_lowercase()) {
            return Err(FixtureError(format!(
                "calendar.json /rooms/{idx}/name: duplicate room name {:?}",
                validated.name
            )));
        }
        rooms.push(RoomSpec { id, validated });
    }

    let room_ids: HashSet<Uuid> = rooms.iter().map(|r| r.id).collect();
    let team_map: HashMap<Uuid, &TeamSpec> = teams
        .iter()
        .filter(|t| t.org_id == primary_org_id)
        .map(|t| (t.id, t))
        .collect();
    let mut events = Vec::with_capacity(raw.events.len());
    let mut room_holds: HashMap<Uuid, Vec<(i128, i128, Uuid)>> = HashMap::new();

    for (idx, ev) in raw.events.iter().enumerate() {
        let id = Uuid::parse_str(&ev.id)
            .map_err(|_| FixtureError(format!("calendar.json /events/{idx}/id: invalid UUID")))?;
        if !seen_ids.insert(id) {
            return Err(FixtureError(format!(
                "calendar.json /events/{idx}/id: duplicate id {id}"
            )));
        }
        let organizer_id = Uuid::parse_str(&ev.organizer_id).map_err(|_| {
            FixtureError(format!(
                "calendar.json /events/{idx}/organizerId: invalid UUID"
            ))
        })?;
        let Some(organizer) = user_map
            .get(&organizer_id)
            .filter(|u| u.org_id == primary_org_id)
        else {
            return Err(FixtureError(format!(
                "calendar.json /events/{idx}/organizerId: unknown org user {organizer_id}"
            )));
        };

        let input = CreateEvent {
            title: ev.title.clone(),
            layer: ev.layer.clone(),
            team_id: ev.team_id.clone(),
            kind: ev.kind.clone(),
            show_as: ev.show_as.clone(),
            visibility: ev.visibility.clone(),
            description: ev.description.clone(),
            location: ev.location.clone(),
            color: ev.color.clone(),
            room_id: ev.room_id.clone(),
            agenda_doc_id: ev.agenda_doc_id.clone(),
            conference: ev.conference.clone(),
            attendee_ids: ev.attendee_ids.clone(),
            is_all_day: Some(ev.is_all_day),
            start_local: ev.start_local.clone(),
            time_zone: ev.time_zone.clone(),
            duration_minutes: ev.duration_minutes,
            start_on: ev.start_on.clone(),
            end_on: ev.end_on.clone(),
            rrule: ev.rrule.clone(),
            reminder_minutes: None,
        };
        let validated = validate_create_event(organizer_id, &input)
            .map_err(|err| FixtureError(format!("calendar.json /events/{idx}: {err}")))?;
        let (canonical_rrule, exceptions) = validate_series(idx, ev, &validated)?;

        if organizer.role == OrgRole::Guest
            && (validated.room_id.is_some()
                || validated.layer == "rooms"
                || validated.layer == "team"
                || validated.team_id.is_some()
                || !validated.attendee_ids.is_empty())
        {
            return Err(FixtureError(format!(
                "calendar.json /events/{idx}: guest organizer violates guest event rules"
            )));
        }

        if let Some(team_id) = validated.team_id {
            let Some(team) = team_map.get(&team_id) else {
                return Err(FixtureError(format!(
                    "calendar.json /events/{idx}/teamId: unknown team {team_id}"
                )));
            };
            if !matches!(organizer.role, OrgRole::Owner | OrgRole::Admin)
                && !team.roster.contains(&organizer_id)
            {
                return Err(FixtureError(format!(
                    "calendar.json /events/{idx}/teamId: organizer is not a member of team {team_id}"
                )));
            }
        }

        for (att_idx, att_id) in validated.attendee_ids.iter().enumerate() {
            if !user_map
                .get(att_id)
                .is_some_and(|u| u.org_id == primary_org_id)
            {
                return Err(FixtureError(format!(
                    "calendar.json /events/{idx}/attendeeIds/{att_idx}: unknown org user {att_id}"
                )));
            }
        }

        if let Some(room_id) = validated.room_id {
            if !room_ids.contains(&room_id) {
                return Err(FixtureError(format!(
                    "calendar.json /events/{idx}/roomId: unknown room {room_id}"
                )));
            }
            if let (Some(start), Some(end)) = (validated.start_at, validated.end_at) {
                let start_ns = start.as_nanosecond();
                let end_ns = end.as_nanosecond();
                let holds = room_holds.entry(room_id).or_default();
                if let Some((_, _, other_id)) =
                    holds.iter().find(|(s, e, _)| *s < end_ns && start_ns < *e)
                {
                    return Err(FixtureError(format!(
                        "calendar.json /events/{idx}/roomId: room {room_id} booking overlaps event {other_id}"
                    )));
                }
                holds.push((start_ns, end_ns, id));
            }
        }

        events.push(EventSpec {
            id,
            organizer_id,
            input,
            validated,
            canonical_rrule,
            exceptions,
        });
    }

    Ok(CalendarSpec {
        org_id: primary_org_id,
        settings: CalendarSettingsSpec {
            id: settings_id,
            raw_working_hours: raw_wh,
            validated: validated_settings,
        },
        holidays,
        rooms,
        events,
    })
}

/// The series start the rule expands from: the event's own start, in its zone, or its dates when all-day.
fn series_start(validated: &ValidatedEvent) -> Result<SeriesStart, String> {
    if validated.is_all_day {
        let start_on = validated.start_on.as_deref().ok_or("startOn is required")?;
        let end_on = validated.end_on.as_deref().ok_or("endOn is required")?;
        return Ok(SeriesStart::AllDay {
            start_on: parse_event_date(start_on).map_err(str::to_owned)?,
            end_on: parse_event_date(end_on).map_err(str::to_owned)?,
        });
    }
    let start_local = validated
        .start_local
        .as_deref()
        .ok_or("startLocal is required")?;
    let time_zone = validated
        .time_zone
        .as_deref()
        .ok_or("timeZone is required")?;
    let duration = validated
        .duration_minutes
        .ok_or("durationMinutes is required")?;
    let (start_local, _) = parse_wall_clock(start_local).map_err(str::to_owned)?;
    Ok(SeriesStart::Timed {
        start_local,
        tz: resolve_allowlisted_tz(time_zone).map_err(str::to_owned)?,
        duration_minutes: i64::from(duration),
    })
}

/// Checks an event's rule and exceptions. Returns the canonical rule and the exceptions, both empty or
/// None for a single event. An exception must move an occurrence the rule generates.
fn validate_series(
    idx: usize,
    ev: &RawEvent,
    validated: &ValidatedEvent,
) -> Result<(Option<String>, Vec<ExceptionSpec>), FixtureError> {
    let raw_exceptions = ev.exceptions.as_deref().unwrap_or_default();
    let Some(raw_rule) = ev.rrule.as_deref() else {
        if raw_exceptions.is_empty() {
            return Ok((None, Vec::new()));
        }
        return Err(FixtureError(format!(
            "calendar.json /events/{idx}/exceptions: the event has no rrule, so it has no occurrences to move"
        )));
    };
    let rule_err =
        |message: &str| FixtureError(format!("calendar.json /events/{idx}/rrule: {message}"));
    let start = series_start(validated).map_err(|m| rule_err(&m))?;
    let rule = parse_rule(raw_rule, &start, validated.room_id.is_some())
        .map_err(|e| rule_err(e.message))?;
    let canonical = rule.canonical();

    if raw_exceptions.is_empty() {
        return Ok((Some(canonical), Vec::new()));
    }
    if validated.is_all_day {
        return Err(FixtureError(format!(
            "calendar.json /events/{idx}/exceptions: exceptions are supported on timed events only"
        )));
    }
    let SeriesStart::Timed {
        tz,
        duration_minutes,
        ..
    } = &start
    else {
        return Err(FixtureError(format!(
            "calendar.json /events/{idx}/exceptions: exceptions are supported on timed events only"
        )));
    };

    let mut seen = HashSet::with_capacity(raw_exceptions.len());
    let mut exceptions = Vec::with_capacity(raw_exceptions.len());
    for (j, raw) in raw_exceptions.iter().enumerate() {
        let at = format!("calendar.json /events/{idx}/exceptions/{j}");
        let (original_dt, _) = parse_wall_clock(&raw.original_start_local)
            .map_err(|msg| FixtureError(format!("{at}/originalStartLocal: {msg}")))?;
        let (instant, _) = resolve_timed(original_dt, tz, *duration_minutes)
            .map_err(|msg| FixtureError(format!("{at}/originalStartLocal: {msg}")))?;
        if index_of_instance_key(&rule, &start, instant).is_none() {
            return Err(FixtureError(format!(
                "{at}/originalStartLocal: not an occurrence of the series"
            )));
        }
        let instance_start = format_timestamp_ms(instant);
        if !seen.insert(instance_start.clone()) {
            return Err(FixtureError(format!(
                "{at}/originalStartLocal: duplicate exception for the same occurrence"
            )));
        }
        parse_wall_clock(&raw.start_local)
            .map_err(|msg| FixtureError(format!("{at}/startLocal: {msg}")))?;
        if raw.title.trim().is_empty() {
            return Err(FixtureError(format!("{at}/title: required")));
        }
        exceptions.push(ExceptionSpec {
            instance_start,
            start_local: raw.start_local.clone(),
            title: raw.title.clone(),
        });
    }
    Ok((Some(canonical), exceptions))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn sample_raw() -> RawCalendar {
        RawCalendar {
            settings: RawCalendarSettings {
                id: Uuid::now_v7().to_string(),
                working_hours: RawWorkingHours {
                    days: vec![1, 2, 3, 4, 5],
                    start: "09:00".to_owned(),
                    end: "18:00".to_owned(),
                },
                week_starts_on: "monday".to_owned(),
                default_time_zone: "Asia/Jakarta".to_owned(),
            },
            holidays: vec![RawHoliday {
                id: Uuid::now_v7().to_string(),
                occurs_on: "2026-12-25".to_owned(),
                name: "National Holiday".to_owned(),
                kind: "public".to_owned(),
            }],
            rooms: vec![RawRoom {
                id: Uuid::now_v7().to_string(),
                name: "Room A".to_owned(),
                floor: Some("Floor 1".to_owned()),
                capacity: 8,
                equipment: Some(vec!["Display".to_owned()]),
                color: Some("blue".to_owned()),
                is_approval_required: Some(false),
                notes: None,
            }],
            events: Vec::new(),
        }
    }

    #[test]
    fn validates_good_calendar_fixture_and_records_ids() {
        let org_id = Uuid::now_v7();
        let mut seen = HashSet::new();
        let spec =
            validate_calendar(org_id, &sample_raw(), &HashMap::new(), &[], &mut seen).unwrap();
        assert_eq!(spec.holidays.len(), 1);
        assert_eq!(spec.rooms.len(), 1);
        assert_eq!(seen.len(), 3);
    }

    #[test]
    fn rejects_duplicate_ids_days_and_room_names() {
        let org_id = Uuid::now_v7();
        let mut raw = sample_raw();
        let mut seen = HashSet::new();
        seen.insert(Uuid::parse_str(&raw.holidays.first().unwrap().id).unwrap());
        assert!(validate_calendar(org_id, &raw, &HashMap::new(), &[], &mut seen).is_err());

        raw.holidays.push(RawHoliday {
            id: Uuid::now_v7().to_string(),
            occurs_on: "2026-12-25".to_owned(),
            name: "Duplicate Day".to_owned(),
            kind: "company".to_owned(),
        });
        assert!(
            validate_calendar(org_id, &raw, &HashMap::new(), &[], &mut HashSet::new()).is_err()
        );

        let mut dup_room = sample_raw();
        dup_room.rooms.push(RawRoom {
            id: Uuid::now_v7().to_string(),
            name: "room a".to_owned(),
            floor: None,
            capacity: 4,
            equipment: None,
            color: None,
            is_approval_required: None,
            notes: None,
        });
        assert!(
            validate_calendar(org_id, &dup_room, &HashMap::new(), &[], &mut HashSet::new())
                .is_err()
        );
    }
}
