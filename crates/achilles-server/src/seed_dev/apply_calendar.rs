//! Applies the `calendar.json` seed plan through `achilles-calendar` services.

use std::collections::HashMap;

use achilles_calendar::{
    Caller, CreateHoliday, CreateRoom, EventService, HolidayService, RoomService, SettingsService,
    UpdateEvent,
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

    let users_by_id: HashMap<Uuid, &UserSpec> = fixtures.users.iter().map(|u| (u.id, u)).collect();
    let event_service = EventService::new(pool.clone());
    for (i, (ev, action)) in spec.events.iter().zip(&plan.calendar.events).enumerate() {
        let org_user = users_by_id.get(&ev.organizer_id).ok_or_else(|| {
            format!(
                "missing organizer {} for calendar event {}",
                ev.organizer_id, ev.id
            )
        })?;
        let ev_caller = Caller {
            user_id: org_user.id,
            org_id: org_user.org_id,
            role: org_user.role,
            request_id: None,
        };
        if *action == CalendarAction::Create {
            event_service
                .create_with_id(&ev_caller, ev.id, ev.input.clone())
                .await
                .map_err(|err| format!("failed to seed calendar event {}: {err}", ev.id))?;
        }
        let exception_actions = plan
            .calendar
            .exceptions
            .get(i)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        for (ex, ex_action) in ev.exceptions.iter().zip(exception_actions) {
            if *ex_action == CalendarAction::Create {
                // The same call the HTTP API makes to edit one occurrence: scope "this", keyed by its instant.
                let patch = UpdateEvent {
                    title: Some(Some(ex.title.clone())),
                    start_local: Some(Some(ex.start_local.clone())),
                    edit_scope: Some("this".to_owned()),
                    instance_start: Some(ex.instance_start.clone()),
                    ..UpdateEvent::default()
                };
                event_service
                    .update(&ev_caller, ev.id, patch)
                    .await
                    .map_err(|err| {
                        format!(
                            "failed to seed an exception of calendar event {}: {err}",
                            ev.id
                        )
                    })?;
            }
        }
    }

    Ok(())
}
