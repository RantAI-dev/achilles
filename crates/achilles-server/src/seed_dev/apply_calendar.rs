//! Applies the `calendar.json` seed plan through `achilles-calendar` services.

use std::collections::HashMap;

use achilles_calendar::{
    Caller, CreateHoliday, CreateRoom, HolidayService, RoomService, SettingsService,
};
use sqlx::PgPool;
use sqlx::types::Uuid;

use super::super::fixtures::{UserSpec, ValidatedFixtures};
use super::super::plan::{CalendarAction, SeedPlan};

pub(super) async fn apply_calendar(
    pool: &PgPool,
    fixtures: &ValidatedFixtures,
    plan: &SeedPlan,
    owners_by_org: &HashMap<Uuid, &UserSpec>,
) -> Result<(), String> {
    let Some(spec) = &fixtures.calendar else {
        return Ok(());
    };
    let owner = owners_by_org
        .get(&spec.org_id)
        .ok_or_else(|| format!("missing owner for calendar org {}", spec.org_id))?;
    let caller = Caller {
        user_id: owner.id,
        org_id: owner.org_id,
        role: owner.role,
        request_id: None,
    };

    if matches!(plan.calendar.settings, Some(CalendarAction::Create)) {
        let settings = SettingsService::new(pool.clone());
        settings
            .seed_with_id(
                &caller,
                spec.settings.id,
                spec.settings.raw_working_hours.clone(),
                spec.settings.validated.week_starts_on.clone(),
                spec.settings.validated.default_time_zone.clone(),
            )
            .await
            .map_err(|err| format!("failed to seed calendar settings: {err}"))?;
    }

    let holiday_service = HolidayService::new(pool.clone());
    for (holiday, action) in spec.holidays.iter().zip(&plan.calendar.holidays) {
        if *action == CalendarAction::Create {
            holiday_service
                .create_with_id(
                    &caller,
                    holiday.id,
                    CreateHoliday {
                        occurs_on: holiday.validated.occurs_on.clone(),
                        name: holiday.validated.name.clone(),
                        kind: holiday.validated.kind.clone(),
                    },
                )
                .await
                .map_err(|err| format!("failed to seed holiday {}: {err}", holiday.id))?;
        }
    }

    let room_service = RoomService::new(pool.clone());
    for (room, action) in spec.rooms.iter().zip(&plan.calendar.rooms) {
        if *action == CalendarAction::Create {
            room_service
                .create_with_id(
                    &caller,
                    room.id,
                    CreateRoom {
                        name: room.validated.name.clone(),
                        floor: Some(room.validated.floor.clone()),
                        capacity: i64::from(room.validated.capacity),
                        equipment: Some(room.validated.equipment.clone()),
                        color: Some(room.validated.color.clone()),
                        is_approval_required: Some(room.validated.is_approval_required),
                        notes: Some(room.validated.notes.clone()),
                    },
                )
                .await
                .map_err(|err| format!("failed to seed meeting room {}: {err}", room.id))?;
        }
    }

    Ok(())
}
