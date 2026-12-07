//! Shared window expansion and masking for `GET /v1/calendar/events`, free/busy, and profile
//! availability.

use std::collections::{HashMap, HashSet};

use achilles_contacts::{Caller, ContactsError, Page};
use jiff::SignedDuration;
use jiff::Timestamp;
use jiff::tz::TimeZone;
use sqlx::PgConnection;
use uuid::Uuid;

use super::super::error::CalendarError;
use super::super::queries::BusyOwnerProfile;
use super::super::rrule::{Occurrence, Window, expand};
use super::super::store::{EventRow, encode_event_cursor, fetch_attendees_batch, row_to_domain};
use super::super::time::{
    all_day_overlap_date_bounds, all_day_sort_at, format_timestamp_ms, parse_event_date,
    parse_rfc3339_instant, project_all_day,
};
use super::super::types::{BusyRow, CalendarEvent, EventAttendee, ListEventsQuery};
use super::{format_wall_clock, parse_row_rule, series_start_from_row};
use crate::date::format_date;

#[derive(sqlx::FromRow)]
struct ReplacedRow {
    series_id: Uuid,
    key: String,
}

/// Loads every `(series_id, instance_key)` that has any exception or tombstone row, without any
/// filter on cancellation, visibility, `show_as`, RSVP, or moved time.
pub(crate) async fn fetch_replaced_instances(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_ids: &[Uuid],
) -> Result<HashSet<(Uuid, Timestamp)>, CalendarError> {
    if master_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<ReplacedRow> = sqlx::query_as(
        "SELECT series_id, \
                to_char(recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS key \
         FROM calendar_events \
         WHERE org_id = $1 AND series_id = ANY($2)",
    )
    .bind(org_id)
    .bind(master_ids)
    .fetch_all(&mut *conn)
    .await?;

    let mut replaced = HashSet::with_capacity(rows.len());
    for row in rows {
        let ts = parse_rfc3339_instant(&row.key)
            .map_err(|_| ContactsError::Conflict("Stored recurrenceInstanceStart is invalid."))?;
        replaced.insert((row.series_id, ts));
    }
    Ok(replaced)
}

/// Lists live single events, live exceptions, and expanded master occurrences in `[fromAt, toAt)`.
pub(crate) async fn list_events_with_recurrence(
    conn: &mut PgConnection,
    caller: &Caller,
    query: &ListEventsQuery,
    caller_tz: &TimeZone,
) -> Result<Page<CalendarEvent>, CalendarError> {
    let (min_end_on, max_start_on) =
        match all_day_overlap_date_bounds(query.from_ts, query.to_ts, caller_tz) {
            Some((a, b)) => (Some(a), Some(b)),
            None => (None, None),
        };
    let (after_sort_at, after_id) = match &query.after {
        Some((s, id)) => (Some(s.as_str()), Some(*id)),
        None => (None, None),
    };
    let fetch_limit = i64::from(query.limit) + 1;

    // Query 1: single events and live exceptions.
    let single_rows: Vec<EventRow> = sqlx::query_as(
        "SELECT e.id, e.organizer_id, u.display_name AS organizer_display_name, \
                e.layer, e.team_id, e.kind, e.show_as, e.visibility, e.title, \
                e.description, e.location, e.color, e.room_id, e.conference, \
                e.agenda_doc_id, e.is_all_day, \
                to_char(e.start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                e.time_zone, e.duration_minutes, \
                to_char(e.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                to_char(e.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
                to_char(e.sort_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sort_at, \
                to_char(e.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS cancelled_at, \
                to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                e.rrule, e.series_id, \
                to_char(e.recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recurrence_instance_start \
         FROM calendar_events e \
         JOIN users u ON u.id = e.organizer_id \
         WHERE e.org_id = $1 \
           AND e.cancelled_at IS NULL \
           AND e.rrule IS NULL \
           AND ( \
               e.organizer_id = $2 \
               OR EXISTS ( \
                   SELECT 1 FROM calendar_event_attendees a \
                   WHERE a.event_id = e.id AND a.user_id = $2 \
               ) \
               OR ( \
                   NOT $3::bool \
                   AND e.layer = 'team' \
                   AND e.visibility = 'default' \
                   AND EXISTS ( \
                       SELECT 1 FROM team_members tm \
                       WHERE tm.org_id = e.org_id AND tm.team_id = e.team_id AND tm.user_id = $2 \
                   ) \
               ) \
           ) \
           AND ( \
               (NOT e.is_all_day AND e.start_at < $5::timestamptz AND e.end_at > $4::timestamptz) \
               OR ( \
                   e.is_all_day \
                   AND $6::date IS NOT NULL \
                   AND e.end_on >= $6::date \
                   AND e.start_on <= $7::date \
               ) \
           ) \
           AND ($8::timestamptz IS NULL OR (e.sort_at, e.id) > ($8::timestamptz, $9::uuid)) \
         ORDER BY e.sort_at ASC, e.id ASC \
         LIMIT $10",
    )
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(caller.is_guest())
    .bind(&query.from_at)
    .bind(&query.to_at)
    .bind(min_end_on.as_deref())
    .bind(max_start_on.as_deref())
    .bind(after_sort_at)
    .bind(after_id)
    .bind(fetch_limit)
    .fetch_all(&mut *conn)
    .await?;

    // Query 2: masters whose [sort_at, recurrence_end_at) can touch the window (2-day slack).
    let two_days = SignedDuration::from_hours(48);
    let slack_from = format_timestamp_ms(query.from_ts - two_days);
    let slack_to = format_timestamp_ms(query.to_ts + two_days);

    let master_rows: Vec<EventRow> = sqlx::query_as(
        "SELECT e.id, e.organizer_id, u.display_name AS organizer_display_name, \
                e.layer, e.team_id, e.kind, e.show_as, e.visibility, e.title, \
                e.description, e.location, e.color, e.room_id, e.conference, \
                e.agenda_doc_id, e.is_all_day, \
                to_char(e.start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                e.time_zone, e.duration_minutes, \
                to_char(e.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                to_char(e.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
                to_char(e.sort_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sort_at, \
                to_char(e.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS cancelled_at, \
                to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                e.rrule, e.series_id, \
                to_char(e.recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recurrence_instance_start \
         FROM calendar_events e \
         JOIN users u ON u.id = e.organizer_id \
         WHERE e.org_id = $1 \
           AND e.cancelled_at IS NULL \
           AND e.rrule IS NOT NULL \
           AND e.sort_at < $5::timestamptz \
           AND (e.recurrence_end_at IS NULL OR e.recurrence_end_at > $4::timestamptz) \
           AND ( \
               e.organizer_id = $2 \
               OR EXISTS ( \
                   SELECT 1 FROM calendar_event_attendees a \
                   WHERE a.event_id = e.id AND a.user_id = $2 \
               ) \
               OR ( \
                   NOT $3::bool \
                   AND e.layer = 'team' \
                   AND e.visibility = 'default' \
                   AND EXISTS ( \
                       SELECT 1 FROM team_members tm \
                       WHERE tm.org_id = e.org_id AND tm.team_id = e.team_id AND tm.user_id = $2 \
                   ) \
               ) \
           )",
    )
    .bind(caller.org_id)
    .bind(caller.user_id)
    .bind(caller.is_guest())
    .bind(&slack_from)
    .bind(&slack_to)
    .fetch_all(&mut *conn)
    .await?;

    let mut all_ids: Vec<Uuid> = single_rows.iter().map(|r| r.id).collect();
    let master_ids: Vec<Uuid> = master_rows.iter().map(|r| r.id).collect();
    all_ids.extend_from_slice(&master_ids);

    let mut attendees_map = fetch_attendees_batch(conn, &all_ids).await?;
    let replaced = fetch_replaced_instances(conn, caller.org_id, &master_ids).await?;

    let mut items: Vec<(Timestamp, CalendarEvent)> = Vec::with_capacity(single_rows.len());
    for row in single_rows {
        let sort_ts = parse_rfc3339_instant(&row.sort_at)
            .map_err(|_| ContactsError::Conflict("Stored sortAt is invalid."))?;
        let attendees = attendees_map.remove(&row.id).unwrap_or_default();
        items.push((sort_ts, row_to_domain(row, attendees, caller_tz)?));
    }

    let all_day_window = all_day_overlap_date_bounds(query.from_ts, query.to_ts, caller_tz)
        .and_then(|(s, e)| Some((parse_event_date(&s).ok()?, parse_event_date(&e).ok()?)));

    for master in master_rows {
        let attendees = attendees_map.remove(&master.id).unwrap_or_default();
        let series_start = series_start_from_row(&master)?;
        let rule = parse_row_rule(&master, &series_start)?;

        let window = if master.is_all_day {
            let Some((from_on, to_on)) = all_day_window else {
                continue;
            };
            Window::Dates(from_on, to_on)
        } else {
            Window::Instants(query.from_ts, query.to_ts)
        };

        for occ in expand(&rule, &series_start, Some(&window)) {
            let key = occ.instance_key();
            if replaced.contains(&(master.id, key)) {
                continue;
            }
            let (sort_ts, ev) = occurrence_to_domain(&master, &attendees, &occ, key, caller_tz)?;
            items.push((sort_ts, ev));
        }
    }

    let after_parsed = match &query.after {
        Some((s, id)) => {
            let ts = parse_rfc3339_instant(s)
                .map_err(|_| ContactsError::field("cursor", "invalid", "Invalid cursor."))?;
            Some((ts, *id))
        }
        None => None,
    };

    Ok(merge_and_page_events(items, after_parsed, query.limit))
}

fn occurrence_to_domain(
    master: &EventRow,
    attendees: &[EventAttendee],
    occ: &Occurrence,
    instance_key: Timestamp,
    caller_tz: &TimeZone,
) -> Result<(Timestamp, CalendarEvent), CalendarError> {
    let key_str = format_timestamp_ms(instance_key);
    match occ {
        Occurrence::Timed {
            start_local,
            start,
            end,
        } => Ok((
            *start,
            CalendarEvent {
                id: master.id,
                organizer_id: master.organizer_id,
                organizer_display_name: master.organizer_display_name.clone(),
                layer: master.layer.clone(),
                team_id: master.team_id,
                kind: master.kind.clone(),
                show_as: master.show_as.clone(),
                visibility: master.visibility.clone(),
                title: master.title.clone(),
                description: master.description.clone(),
                location: master.location.clone(),
                color: master.color.clone(),
                room_id: master.room_id,
                conference: master.conference.clone(),
                agenda_doc_id: master.agenda_doc_id,
                is_all_day: false,
                start_local: Some(format_wall_clock(*start_local)),
                time_zone: master.time_zone.clone(),
                duration_minutes: master.duration_minutes,
                start_at: format_timestamp_ms(*start),
                end_at: format_timestamp_ms(*end),
                start_on: None,
                end_on: None,
                attendees: attendees.to_vec(),
                cancelled_at: master.cancelled_at.clone(),
                created_at: master.created_at.clone(),
                updated_at: master.updated_at.clone(),
                rrule: master.rrule.clone(),
                series_id: Some(master.id),
                recurrence_instance_start: Some(key_str),
            },
        )),
        Occurrence::AllDay { start_on, end_on } => {
            let sort_ts = all_day_sort_at(*start_on)
                .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
            let (s_ts, e_ts) = project_all_day(*start_on, *end_on, caller_tz).map_err(|_| {
                ContactsError::Conflict("Stored event date could not be projected.")
            })?;
            Ok((
                sort_ts,
                CalendarEvent {
                    id: master.id,
                    organizer_id: master.organizer_id,
                    organizer_display_name: master.organizer_display_name.clone(),
                    layer: master.layer.clone(),
                    team_id: master.team_id,
                    kind: master.kind.clone(),
                    show_as: master.show_as.clone(),
                    visibility: master.visibility.clone(),
                    title: master.title.clone(),
                    description: master.description.clone(),
                    location: master.location.clone(),
                    color: master.color.clone(),
                    room_id: master.room_id,
                    conference: master.conference.clone(),
                    agenda_doc_id: master.agenda_doc_id,
                    is_all_day: true,
                    start_local: None,
                    time_zone: None,
                    duration_minutes: None,
                    start_at: format_timestamp_ms(s_ts),
                    end_at: format_timestamp_ms(e_ts),
                    start_on: Some(format_date(*start_on)),
                    end_on: Some(format_date(*end_on)),
                    attendees: attendees.to_vec(),
                    cancelled_at: master.cancelled_at.clone(),
                    created_at: master.created_at.clone(),
                    updated_at: master.updated_at.clone(),
                    rrule: master.rrule.clone(),
                    series_id: Some(master.id),
                    recurrence_instance_start: Some(key_str),
                },
            ))
        }
    }
}

pub(crate) fn merge_and_page_events(
    mut items: Vec<(Timestamp, CalendarEvent)>,
    after: Option<(Timestamp, Uuid)>,
    limit: u32,
) -> Page<CalendarEvent> {
    if let Some((after_ts, after_id)) = after {
        items.retain(|(ts, ev)| (*ts, ev.id) > (after_ts, after_id));
    }
    items.sort_by(|(ts_a, ev_a), (ts_b, ev_b)| ts_a.cmp(ts_b).then_with(|| ev_a.id.cmp(&ev_b.id)));

    let limit_usize = usize::try_from(limit).unwrap_or(usize::MAX);
    let has_more = items.len() > limit_usize;
    if has_more {
        items.truncate(limit_usize);
    }
    let next_cursor = if has_more {
        items
            .last()
            .map(|(ts, ev)| encode_event_cursor(&format_timestamp_ms(*ts), ev.id))
    } else {
        None
    };

    Page {
        data: items.into_iter().map(|(_, ev)| ev).collect(),
        next_cursor,
    }
}

#[derive(sqlx::FromRow)]
struct FreeBusyMasterRow {
    owner_id: Uuid,
    id: Uuid,
    show_as: String,
    is_all_day: bool,
    start_local: Option<String>,
    time_zone: Option<String>,
    duration_minutes: Option<i32>,
    start_on: Option<String>,
    end_on: Option<String>,
    rrule: String,
}

/// Expands recurring masters into `busy_by_owner` for `free_busy`, applying the same masking and
/// un-filtered exception replacement set.
pub(crate) async fn load_expanded_free_busy(
    conn: &mut PgConnection,
    org_id: Uuid,
    visible_ids: &[Uuid],
    from_ts: Timestamp,
    to_ts: Timestamp,
    profiles: &HashMap<Uuid, BusyOwnerProfile>,
    busy_by_owner: &mut HashMap<Uuid, Vec<BusyRow>>,
) -> Result<(), CalendarError> {
    if visible_ids.is_empty() {
        return Ok(());
    }

    let two_days = SignedDuration::from_hours(48);
    let slack_from = format_timestamp_ms(from_ts - two_days);
    let slack_to = format_timestamp_ms(to_ts + two_days);

    let rows: Vec<FreeBusyMasterRow> = sqlx::query_as(
        "SELECT DISTINCT owner_id, e.id, e.show_as, e.is_all_day, \
                to_char(e.start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                e.time_zone, e.duration_minutes, \
                to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
                e.rrule \
         FROM calendar_events e \
         CROSS JOIN LATERAL ( \
             SELECT e.organizer_id AS owner_id \
             WHERE e.organizer_id = ANY($2) \
             UNION \
             SELECT a.user_id AS owner_id \
             FROM calendar_event_attendees a \
             WHERE a.event_id = e.id AND a.rsvp <> 'declined' AND a.user_id = ANY($2) \
         ) owners \
         WHERE e.org_id = $1 \
           AND e.cancelled_at IS NULL \
           AND e.rrule IS NOT NULL \
           AND e.show_as <> 'free' \
           AND e.sort_at < $4::timestamptz \
           AND (e.recurrence_end_at IS NULL OR e.recurrence_end_at > $3::timestamptz)",
    )
    .bind(org_id)
    .bind(visible_ids)
    .bind(&slack_from)
    .bind(&slack_to)
    .fetch_all(&mut *conn)
    .await?;

    let master_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let replaced = fetch_replaced_instances(conn, org_id, &master_ids).await?;

    let min_utc_date = from_ts
        .to_zoned(TimeZone::UTC)
        .date()
        .yesterday()
        .unwrap_or(jiff::civil::Date::constant(2000, 1, 1));
    let max_utc_date = to_ts
        .to_zoned(TimeZone::UTC)
        .date()
        .tomorrow()
        .unwrap_or(jiff::civil::Date::constant(2100, 1, 1));

    for row in rows {
        let Some(profile) = profiles.get(&row.owner_id) else {
            continue;
        };
        let series_start = series_start_from_fb_row(
            row.is_all_day,
            row.start_local.as_deref(),
            row.time_zone.as_deref(),
            row.duration_minutes,
            row.start_on.as_deref(),
            row.end_on.as_deref(),
        )?;
        let rule = super::super::rrule::parse_stored_rule(&row.rrule, &series_start, false)
            .map_err(|_| ContactsError::Conflict("Stored rrule is invalid."))?;

        let window = if row.is_all_day {
            Window::Dates(min_utc_date, max_utc_date)
        } else {
            Window::Instants(from_ts, to_ts)
        };

        let owner_tz = super::super::time::effective_time_zone(
            profile.member_tz.as_deref(),
            profile.org_default_tz.as_deref(),
        );

        for occ in expand(&rule, &series_start, Some(&window)) {
            let key = occ.instance_key();
            if replaced.contains(&(row.id, key)) {
                continue;
            }
            let (start_at, end_at) = match occ {
                Occurrence::Timed { start, end, .. } => {
                    (format_timestamp_ms(start), format_timestamp_ms(end))
                }
                Occurrence::AllDay { start_on, end_on } => {
                    let (s_ts, e_ts) =
                        project_all_day(start_on, end_on, &owner_tz).map_err(|_| {
                            ContactsError::Conflict("Stored event date could not be projected.")
                        })?;
                    if !(s_ts < to_ts && e_ts > from_ts) {
                        continue;
                    }
                    (format_timestamp_ms(s_ts), format_timestamp_ms(e_ts))
                }
            };
            busy_by_owner
                .entry(row.owner_id)
                .or_default()
                .push(BusyRow {
                    start_at,
                    end_at,
                    show_as: row.show_as.clone(),
                    owner_id: row.owner_id,
                    owner_display_name: profile.display_name.clone(),
                });
        }
    }

    Ok(())
}

#[derive(sqlx::FromRow)]
struct AvailabilityMasterRow {
    id: Uuid,
    show_as: String,
    is_all_day: bool,
    start_local: Option<String>,
    time_zone: Option<String>,
    duration_minutes: Option<i32>,
    start_on: Option<String>,
    end_on: Option<String>,
    rrule: String,
}

/// Checks recurring masters for `AvailabilityService::status` over `[now, now + 1s)`.
pub(crate) async fn load_expanded_availability(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_id: Uuid,
    now: Timestamp,
    owner_tz: &TimeZone,
    has_ooo: &mut bool,
    has_busy: &mut bool,
) -> Result<(), CalendarError> {
    let two_days = SignedDuration::from_hours(48);
    let slack_from = format_timestamp_ms(now - two_days);
    let slack_to = format_timestamp_ms(now + two_days);

    let rows: Vec<AvailabilityMasterRow> = sqlx::query_as(
        "SELECT e.id, e.show_as, e.is_all_day, \
                to_char(e.start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                e.time_zone, e.duration_minutes, \
                to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
                e.rrule \
         FROM calendar_events e \
         WHERE e.org_id = $1 \
           AND e.cancelled_at IS NULL \
           AND e.rrule IS NOT NULL \
           AND e.show_as <> 'free' \
           AND e.sort_at < $4::timestamptz \
           AND (e.recurrence_end_at IS NULL OR e.recurrence_end_at > $3::timestamptz) \
           AND ( \
               e.organizer_id = $2 \
               OR EXISTS ( \
                   SELECT 1 FROM calendar_event_attendees a \
                   WHERE a.event_id = e.id AND a.user_id = $2 AND a.rsvp <> 'declined' \
               ) \
           )",
    )
    .bind(org_id)
    .bind(user_id)
    .bind(&slack_from)
    .bind(&slack_to)
    .fetch_all(&mut *conn)
    .await?;

    if rows.is_empty() {
        return Ok(());
    }

    let master_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let replaced = fetch_replaced_instances(conn, org_id, &master_ids).await?;

    let now_plus_1s = now + SignedDuration::from_secs(1);
    let all_day_window = all_day_overlap_date_bounds(now, now_plus_1s, owner_tz)
        .and_then(|(s, e)| Some((parse_event_date(&s).ok()?, parse_event_date(&e).ok()?)));

    for row in rows {
        let series_start = series_start_from_fb_row(
            row.is_all_day,
            row.start_local.as_deref(),
            row.time_zone.as_deref(),
            row.duration_minutes,
            row.start_on.as_deref(),
            row.end_on.as_deref(),
        )?;
        let rule = super::super::rrule::parse_stored_rule(&row.rrule, &series_start, false)
            .map_err(|_| ContactsError::Conflict("Stored rrule is invalid."))?;

        let window = if row.is_all_day {
            let Some((from_on, to_on)) = all_day_window else {
                continue;
            };
            Window::Dates(from_on, to_on)
        } else {
            Window::Instants(now, now_plus_1s)
        };

        for occ in expand(&rule, &series_start, Some(&window)) {
            if replaced.contains(&(row.id, occ.instance_key())) {
                continue;
            }
            let active = match occ {
                Occurrence::Timed { start, end, .. } => start <= now && now < end,
                Occurrence::AllDay { start_on, end_on } => {
                    let (s_ts, e_ts) =
                        project_all_day(start_on, end_on, owner_tz).map_err(|_| {
                            ContactsError::Conflict("Stored event date could not be projected.")
                        })?;
                    s_ts <= now && now < e_ts
                }
            };
            if active {
                if row.show_as == "ooo" {
                    *has_ooo = true;
                } else if matches!(row.show_as.as_str(), "busy" | "tentative") {
                    *has_busy = true;
                }
            }
        }
    }

    Ok(())
}

fn series_start_from_fb_row(
    is_all_day: bool,
    start_local: Option<&str>,
    time_zone: Option<&str>,
    duration_minutes: Option<i32>,
    start_on: Option<&str>,
    end_on: Option<&str>,
) -> Result<super::super::rrule::SeriesStart, CalendarError> {
    if is_all_day {
        let s = parse_event_date(start_on.unwrap_or("2000-01-01"))
            .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
        let e = parse_event_date(end_on.unwrap_or("2000-01-01"))
            .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
        Ok(super::super::rrule::SeriesStart::AllDay {
            start_on: s,
            end_on: e,
        })
    } else {
        let (dt, _) = super::super::time::parse_wall_clock(start_local.unwrap_or(""))
            .map_err(|_| ContactsError::Conflict("Stored startLocal is invalid."))?;
        let tz = super::super::time::resolve_allowlisted_tz(time_zone.unwrap_or(""))
            .map_err(|_| ContactsError::Conflict("Stored timeZone is invalid."))?;
        let dur = duration_minutes.unwrap_or(60);
        Ok(super::super::rrule::SeriesStart::Timed {
            start_local: dt,
            tz,
            duration_minutes: i64::from(dur),
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn dummy_event(id: Uuid, start_at: &str) -> (Timestamp, CalendarEvent) {
        let ts: Timestamp = start_at.parse().unwrap();
        let ev = CalendarEvent {
            id,
            organizer_id: Uuid::nil(),
            organizer_display_name: "Test".to_owned(),
            layer: "personal".to_owned(),
            team_id: None,
            kind: "event".to_owned(),
            show_as: "busy".to_owned(),
            visibility: "default".to_owned(),
            title: "T".to_owned(),
            description: String::new(),
            location: String::new(),
            color: "blue".to_owned(),
            room_id: None,
            conference: None,
            agenda_doc_id: None,
            is_all_day: false,
            start_local: None,
            time_zone: None,
            duration_minutes: None,
            start_at: start_at.to_owned(),
            end_at: start_at.to_owned(),
            start_on: None,
            end_on: None,
            attendees: Vec::new(),
            cancelled_at: None,
            created_at: start_at.to_owned(),
            updated_at: start_at.to_owned(),
            rrule: None,
            series_id: None,
            recurrence_instance_start: None,
        };
        (ts, ev)
    }

    #[test]
    fn merge_and_page_sorts_by_timestamp_then_id_and_pages_cleanly() {
        let id_a = Uuid::from_u128(1);
        let id_b = Uuid::from_u128(2);
        let items = vec![
            dummy_event(id_b, "2027-01-04T03:00:00.000Z"),
            dummy_event(id_a, "2027-01-04T03:00:00.000Z"),
            dummy_event(id_a, "2027-01-11T03:00:00.000Z"),
        ];

        let p1 = merge_and_page_events(items.clone(), None, 1);
        assert_eq!(p1.data.len(), 1);
        assert_eq!(p1.data.first().unwrap().id, id_a);
        assert!(p1.next_cursor.is_some());

        let after_1 = ("2027-01-04T03:00:00.000Z".parse().unwrap(), id_a);
        let p2 = merge_and_page_events(items.clone(), Some(after_1), 1);
        assert_eq!(p2.data.len(), 1);
        assert_eq!(p2.data.first().unwrap().id, id_b);
        assert!(p2.next_cursor.is_some());

        let after_2 = ("2027-01-04T03:00:00.000Z".parse().unwrap(), id_b);
        let p3 = merge_and_page_events(items, Some(after_2), 1);
        assert_eq!(p3.data.len(), 1);
        assert_eq!(
            p3.data.first().unwrap().start_at,
            "2027-01-11T03:00:00.000Z"
        );
        assert!(p3.next_cursor.is_none());
    }
}
