//! Parsing and validation of `calendar.json` for `seed-dev`.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use achilles_calendar::holidays::{CreateHoliday, ValidatedHoliday, validate_create_holiday};
use achilles_calendar::rooms::{CreateRoom, ValidatedRoom, validate_create_room};
use achilles_calendar::settings::{ValidatedSeedSettings, validate_seed_settings};
use achilles_contacts::profile::WorkingHours;
use serde::Deserialize;
use sqlx::types::Uuid;

use super::FixtureError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RawCalendar {
    pub settings: RawCalendarSettings,
    pub holidays: Vec<RawHoliday>,
    pub rooms: Vec<RawRoom>,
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
pub(super) fn read_optional(dir: &Path) -> Result<Option<RawCalendar>, FixtureError> {
    let path = dir.join("calendar.json");
    let content = match fs::read_to_string(&path) {
        Ok(c) => c,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(FixtureError(format!(
                "calendar.json: cannot read fixture file: {err}"
            )));
        }
    };
    let parsed: RawCalendar = serde_json::from_str(&content)
        .map_err(|err| FixtureError(format!("calendar.json: invalid JSON: {err}")))?;
    Ok(Some(parsed))
}

pub(super) fn validate_calendar(
    primary_org_id: Uuid,
    raw: &RawCalendar,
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

    Ok(CalendarSpec {
        org_id: primary_org_id,
        settings: CalendarSettingsSpec {
            id: settings_id,
            raw_working_hours: raw_wh,
            validated: validated_settings,
        },
        holidays,
        rooms,
    })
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
        }
    }

    #[test]
    fn validates_good_calendar_fixture_and_records_ids() {
        let org_id = Uuid::now_v7();
        let mut seen = HashSet::new();
        let spec = validate_calendar(org_id, &sample_raw(), &mut seen).unwrap();
        assert_eq!(spec.holidays.len(), 1);
        assert_eq!(spec.rooms.len(), 1);
        assert_eq!(seen.len(), 2);
    }

    #[test]
    fn rejects_duplicate_ids_days_and_room_names() {
        let org_id = Uuid::now_v7();
        let mut raw = sample_raw();
        let mut seen = HashSet::new();
        seen.insert(Uuid::parse_str(&raw.holidays.first().unwrap().id).unwrap());
        assert!(validate_calendar(org_id, &raw, &mut seen).is_err());

        raw.holidays.push(RawHoliday {
            id: Uuid::now_v7().to_string(),
            occurs_on: "2026-12-25".to_owned(),
            name: "Duplicate Day".to_owned(),
            kind: "company".to_owned(),
        });
        assert!(validate_calendar(org_id, &raw, &mut HashSet::new()).is_err());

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
        assert!(validate_calendar(org_id, &dup_room, &mut HashSet::new()).is_err());
    }
}
