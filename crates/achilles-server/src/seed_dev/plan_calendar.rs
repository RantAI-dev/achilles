//! Read-only preflight classification for `calendar.json`: `Create`, `Skip` or conflict error.

use sqlx::PgConnection;
use sqlx::types::Uuid;

use super::super::fixtures::{CalendarSettingsSpec, CalendarSpec, HolidaySpec, RoomSpec};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CalendarAction {
    Create,
    Skip,
}

#[derive(Debug, Default)]
pub(crate) struct CalendarPlan {
    pub settings: Option<CalendarAction>,
    pub holidays: Vec<CalendarAction>,
    pub rooms: Vec<CalendarAction>,
}

impl CalendarPlan {
    pub(super) fn created_count(&self) -> usize {
        usize::from(matches!(self.settings, Some(CalendarAction::Create)))
            + self
                .holidays
                .iter()
                .filter(|a| matches!(a, CalendarAction::Create))
                .count()
            + self
                .rooms
                .iter()
                .filter(|a| matches!(a, CalendarAction::Create))
                .count()
    }

    pub(super) fn skipped_count(&self) -> usize {
        usize::from(matches!(self.settings, Some(CalendarAction::Skip)))
            + self
                .holidays
                .iter()
                .filter(|a| matches!(a, CalendarAction::Skip))
                .count()
            + self
                .rooms
                .iter()
                .filter(|a| matches!(a, CalendarAction::Skip))
                .count()
    }
}

pub(super) async fn plan_calendar(
    conn: &mut PgConnection,
    spec: Option<&CalendarSpec>,
) -> Result<CalendarPlan, String> {
    let Some(spec) = spec else {
        return Ok(CalendarPlan::default());
    };

    let settings = Some(classify_settings(conn, spec.org_id, &spec.settings).await?);

    let mut holidays = Vec::with_capacity(spec.holidays.len());
    for holiday in &spec.holidays {
        holidays.push(classify_holiday(conn, spec.org_id, holiday).await?);
    }

    let mut rooms = Vec::with_capacity(spec.rooms.len());
    for room in &spec.rooms {
        rooms.push(classify_room(conn, spec.org_id, room).await?);
    }

    Ok(CalendarPlan {
        settings,
        holidays,
        rooms,
    })
}

#[derive(sqlx::FromRow)]
struct ExistingSettingsRow {
    id: Uuid,
    work_days: i16,
    work_start_min: i16,
    work_end_min: i16,
    week_starts_on: String,
    default_time_zone: String,
}

async fn classify_settings(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &CalendarSettingsSpec,
) -> Result<CalendarAction, String> {
    let existing: Option<ExistingSettingsRow> = sqlx::query_as(
        "SELECT id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone \
         FROM org_calendar_settings \
         WHERE org_id = $1",
    )
    .bind(org_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    let Some(row) = existing else {
        return Ok(CalendarAction::Create);
    };

    let v = &spec.validated;
    if row.id == spec.id
        && row.work_days == v.working_hours.days_mask
        && row.work_start_min == v.working_hours.start_min
        && row.work_end_min == v.working_hours.end_min
        && row.week_starts_on == v.week_starts_on
        && row.default_time_zone == v.default_time_zone
    {
        Ok(CalendarAction::Skip)
    } else {
        Err(format!(
            "conflict: calendar settings for org {org_id} already exist with different values"
        ))
    }
}

#[derive(sqlx::FromRow)]
struct ExistingHolidayRow {
    org_id: Uuid,
    occurs_on: String,
    name: String,
    kind: String,
}

async fn classify_holiday(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &HolidaySpec,
) -> Result<CalendarAction, String> {
    let by_id: Option<ExistingHolidayRow> = sqlx::query_as(
        "SELECT org_id, to_char(occurs_on, 'YYYY-MM-DD') AS occurs_on, name, kind \
         FROM org_holidays WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if let Some(row) = by_id {
        if row.org_id == org_id
            && row.occurs_on == spec.validated.occurs_on
            && row.name == spec.validated.name
            && row.kind == spec.validated.kind
        {
            return Ok(CalendarAction::Skip);
        }
        return Err(format!(
            "conflict: holiday {} already exists with different values",
            spec.id
        ));
    }

    let by_day: Option<(Uuid,)> =
        sqlx::query_as("SELECT id FROM org_holidays WHERE org_id = $1 AND occurs_on = $2::date")
            .bind(org_id)
            .bind(&spec.validated.occurs_on)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|err| err.to_string())?;

    if let Some((other_id,)) = by_day {
        return Err(format!(
            "conflict: holiday date {} is already taken by {}",
            spec.validated.occurs_on, other_id
        ));
    }

    Ok(CalendarAction::Create)
}

#[derive(sqlx::FromRow)]
struct ExistingRoomRow {
    org_id: Uuid,
    name: String,
    floor: String,
    capacity: i32,
    equipment: Vec<String>,
    color: String,
    approval_required: bool,
    notes: String,
    is_archived: bool,
}

async fn classify_room(
    conn: &mut PgConnection,
    org_id: Uuid,
    spec: &RoomSpec,
) -> Result<CalendarAction, String> {
    let by_id: Option<ExistingRoomRow> = sqlx::query_as(
        "SELECT org_id, name, floor, capacity, equipment, color, approval_required, notes, \
                (archived_at IS NOT NULL) AS is_archived \
         FROM meeting_rooms WHERE id = $1",
    )
    .bind(spec.id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if let Some(row) = by_id {
        let v = &spec.validated;
        if row.org_id == org_id
            && !row.is_archived
            && row.name == v.name
            && row.floor == v.floor
            && row.capacity == v.capacity
            && row.equipment == v.equipment
            && row.color == v.color
            && row.approval_required == v.is_approval_required
            && row.notes == v.notes
        {
            return Ok(CalendarAction::Skip);
        }
        return Err(format!(
            "conflict: meeting room {} already exists with different values or is archived",
            spec.id
        ));
    }

    let by_name: Option<(Uuid,)> = sqlx::query_as(
        "SELECT id FROM meeting_rooms \
         WHERE org_id = $1 AND archived_at IS NULL AND lower(name) = lower($2)",
    )
    .bind(org_id)
    .bind(&spec.validated.name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(|err| err.to_string())?;

    if let Some((other_id,)) = by_name {
        return Err(format!(
            "conflict: active meeting room {:?} is already taken by {}",
            spec.validated.name, other_id
        ));
    }

    Ok(CalendarAction::Create)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_plan_counts_created_and_skipped() {
        let plan = CalendarPlan {
            settings: Some(CalendarAction::Create),
            holidays: vec![CalendarAction::Create, CalendarAction::Skip],
            rooms: vec![
                CalendarAction::Skip,
                CalendarAction::Skip,
                CalendarAction::Create,
            ],
        };
        assert_eq!(plan.created_count(), 3);
        assert_eq!(plan.skipped_count(), 3);
        assert_eq!(CalendarPlan::default().created_count(), 0);
        assert_eq!(CalendarPlan::default().skipped_count(), 0);
    }
}
