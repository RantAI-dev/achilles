//! Next-occurrence calculation and `scheduled_jobs` upserts/cancellations for reminders.

use std::collections::HashSet;

use achilles_db::jobs::{NewScheduledJob, cancel_job, schedule_job};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::KIND_CALENDAR_REMINDER;
use crate::events::rrule::{Occurrence, SeriesStart, next_occurrence_after, parse_stored_rule};
use crate::events::store::load_caller_tz;
use crate::events::time::{
    format_timestamp_ms, parse_event_date, parse_wall_clock, project_all_day,
    resolve_allowlisted_tz,
};

#[derive(Clone, sqlx::FromRow)]
#[allow(
    dead_code,
    reason = "cancelled-by fields are projected for parity with EventRow; reminder decisions key off cancelled_at"
)]
pub(super) struct ReminderEventRow {
    pub id: Uuid,
    pub organizer_id: Uuid,
    pub kind: String,
    pub title: String,
    pub room_id: Option<Uuid>,
    pub is_all_day: bool,
    pub start_local: Option<String>,
    pub time_zone: Option<String>,
    pub duration_minutes: Option<i32>,
    pub start_at: Option<String>,
    pub end_at: Option<String>,
    pub start_on: Option<String>,
    pub end_on: Option<String>,
    pub rrule: Option<String>,
    pub series_id: Option<Uuid>,
    pub recurrence_instance_start: Option<String>,
    pub cancelled_at: Option<String>,
    pub cancelled_by_id: Option<Uuid>,
    pub cancelled_by_display_name: Option<String>,
    pub reminder_minutes: Option<i32>,
}

pub(super) struct NextOccurrence {
    pub instance_start: Option<String>,
    pub start_ts: Timestamp,
}

macro_rules! select_reminder_event_sql {
    ($where_clause:literal) => {
        concat!(
            "SELECT id, organizer_id, kind, title, room_id, is_all_day, \
                    to_char(start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                    time_zone, duration_minutes, \
                    to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                    to_char(end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                    to_char(start_on, 'YYYY-MM-DD') AS start_on, \
                    to_char(end_on, 'YYYY-MM-DD') AS end_on, \
                    rrule, series_id, \
                    to_char(recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recurrence_instance_start, \
                    to_char(cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS cancelled_at, \
                    cancelled_by_id AS cancelled_by_id, \
                    (SELECT display_name FROM users WHERE id = cancelled_by_id) AS cancelled_by_display_name, \
                    reminder_minutes \
             FROM calendar_events ",
            $where_clause
        )
    };
}

pub(super) async fn fetch_reminder_event(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
) -> Result<Option<ReminderEventRow>, sqlx::Error> {
    sqlx::query_as(select_reminder_event_sql!("WHERE org_id = $1 AND id = $2"))
        .bind(org_id)
        .bind(event_id)
        .fetch_optional(&mut *conn)
        .await
}

pub(super) async fn fetch_series_children(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
) -> Result<Vec<ReminderEventRow>, sqlx::Error> {
    sqlx::query_as(select_reminder_event_sql!(
        "WHERE org_id = $1 AND series_id = $2"
    ))
    .bind(org_id)
    .bind(master_id)
    .fetch_all(&mut *conn)
    .await
}

pub(super) fn row_start_end(
    row: &ReminderEventRow,
    org_tz: &TimeZone,
) -> Option<(Timestamp, Timestamp)> {
    if row.is_all_day {
        let s = parse_event_date(row.start_on.as_deref()?).ok()?;
        let e = parse_event_date(row.end_on.as_deref()?).ok()?;
        project_all_day(s, e, org_tz).ok()
    } else {
        let s: Timestamp = row.start_at.as_deref()?.parse().ok()?;
        let e: Timestamp = row.end_at.as_deref()?.parse().ok()?;
        Some((s, e))
    }
}

pub(super) fn series_start_from_row(row: &ReminderEventRow) -> Option<SeriesStart> {
    if row.is_all_day {
        let start_on = parse_event_date(row.start_on.as_deref()?).ok()?;
        let end_on = parse_event_date(row.end_on.as_deref()?).ok()?;
        Some(SeriesStart::AllDay { start_on, end_on })
    } else {
        let (start_local, _) = parse_wall_clock(row.start_local.as_deref()?).ok()?;
        let tz = resolve_allowlisted_tz(row.time_zone.as_deref()?).ok()?;
        let duration_minutes = i64::from(row.duration_minutes?);
        Some(SeriesStart::Timed {
            start_local,
            tz,
            duration_minutes,
        })
    }
}

pub(super) fn occurrence_start_end(
    occ: &Occurrence,
    org_tz: &TimeZone,
) -> Option<(Timestamp, Timestamp)> {
    match occ {
        Occurrence::Timed { start, end, .. } => Some((*start, *end)),
        Occurrence::AllDay { start_on, end_on } => project_all_day(*start_on, *end_on, org_tz).ok(),
    }
}

/// Recomputes the reminder job for `event_id` (a single event or series master) using the
/// current wall clock.
pub(crate) async fn recompute_event_reminder(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
) -> Result<(), sqlx::Error> {
    let now_ms = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_millis()),
    )
    .unwrap_or(i64::MAX);
    recompute_event_reminder_at(conn, org_id, event_id, now_ms, now_ms).await
}

/// Recomputes the reminder job for `event_id` for the next occurrence starting strictly after
/// `after_ms`, clamped to `run_at >= now_ms`.
pub(crate) async fn recompute_event_reminder_at(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    after_ms: i64,
    now_ms: i64,
) -> Result<(), sqlx::Error> {
    let after_ts = Timestamp::from_millisecond(after_ms).unwrap_or(Timestamp::MAX);
    let Some((reminder_minutes, next)) =
        next_occurrence_for_event(conn, org_id, event_id, after_ts).await?
    else {
        cancel_event_reminder(conn, org_id, event_id).await?;
        return Ok(());
    };

    let reminder_ms = i64::from(reminder_minutes) * 60_000;
    let run_at_ms = (next.start_ts.as_millisecond() - reminder_ms).max(now_ms);
    let payload: Value = json!({
        "eventId": event_id,
        "instanceStart": next.instance_start,
        "startAt": format_timestamp_ms(next.start_ts),
    });

    schedule_job(
        conn,
        &NewScheduledJob {
            id: Uuid::now_v7(),
            org_id,
            kind: KIND_CALENDAR_REMINDER.to_owned(),
            run_at_ms,
            payload,
            dedupe_key: Some(event_id.to_string()),
        },
    )
    .await?;
    Ok(())
}

/// Cancels any pending reminder job for `event_id`.
pub(crate) async fn cancel_event_reminder(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
) -> Result<(), sqlx::Error> {
    cancel_job(conn, org_id, KIND_CALENDAR_REMINDER, &event_id.to_string()).await?;
    Ok(())
}

async fn next_occurrence_for_event(
    conn: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    after_ts: Timestamp,
) -> Result<Option<(i32, NextOccurrence)>, sqlx::Error> {
    let Some(row) = fetch_reminder_event(conn, org_id, event_id).await? else {
        return Ok(None);
    };
    if row.cancelled_at.is_some() || row.kind == "ooo" || row.series_id.is_some() {
        return Ok(None);
    }
    let Some(reminder_minutes) = row.reminder_minutes else {
        return Ok(None);
    };

    let org_tz = load_caller_tz(conn, org_id, row.organizer_id).await?;
    let Some(raw_rrule) = row.rrule.as_deref() else {
        let Some((start_ts, _)) = row_start_end(&row, &org_tz) else {
            return Ok(None);
        };
        if start_ts > after_ts {
            return Ok(Some((
                reminder_minutes,
                NextOccurrence {
                    instance_start: None,
                    start_ts,
                },
            )));
        }
        return Ok(None);
    };

    let Some(series_start) = series_start_from_row(&row) else {
        return Ok(None);
    };
    let Ok(rule) = parse_stored_rule(raw_rrule, &series_start, row.room_id.is_some()) else {
        return Ok(None);
    };

    let children = fetch_series_children(conn, org_id, row.id).await?;
    let mut replaced_keys = HashSet::with_capacity(children.len());
    let mut best_exception: Option<NextOccurrence> = None;

    for child in &children {
        if let Some(key_ts) = child
            .recurrence_instance_start
            .as_deref()
            .and_then(|s| s.parse::<Timestamp>().ok())
        {
            replaced_keys.insert(key_ts);
        }
        // An out-of-office occurrence gets no reminder, like a tombstone.
        if child.cancelled_at.is_some() || child.kind == "ooo" {
            continue;
        }
        let Some((ex_start, _)) = row_start_end(child, &org_tz) else {
            continue;
        };
        if ex_start <= after_ts {
            continue;
        }
        if best_exception
            .as_ref()
            .is_none_or(|best| ex_start < best.start_ts)
        {
            best_exception = Some(NextOccurrence {
                instance_start: child.recurrence_instance_start.clone(),
                start_ts: ex_start,
            });
        }
    }

    let best_virtual = next_occurrence_after(&rule, &series_start, after_ts, &org_tz, |k| {
        replaced_keys.contains(&k)
    })
    .and_then(|occ| {
        let (start_ts, _) = occurrence_start_end(&occ, &org_tz)?;
        Some(NextOccurrence {
            instance_start: Some(format_timestamp_ms(occ.instance_key())),
            start_ts,
        })
    });

    let chosen = match (best_virtual, best_exception) {
        (Some(v), Some(e)) => {
            if e.start_ts < v.start_ts {
                Some(e)
            } else {
                Some(v)
            }
        }
        (Some(v), None) => Some(v),
        (None, Some(e)) => Some(e),
        (None, None) => None,
    };

    Ok(chosen.map(|next| (reminder_minutes, next)))
}
