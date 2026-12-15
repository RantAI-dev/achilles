//! Room availability, rooms timeline, free/busy and profile availability queries.

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use achilles_contacts::{Caller, ContactsError, Page};
use achilles_core::error::FieldError;
use achilles_core::meetings::LiveMeetingAvailability;
use base64ct::{Base64UrlUnpadded, Encoding};
use jiff::Timestamp;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::error::CalendarError;
use super::service::{DEFAULT_LIMIT, EventService, MAX_LIMIT};
use super::time::{
    MAX_DURATION_MINUTES, effective_time_zone, format_timestamp_ms, instant_in_window_range,
    parse_event_date, parse_wall_clock, parse_window, project_all_day, resolve_allowlisted_tz,
    resolve_timed,
};
use super::types::{
    AvailabilityStatus, BusyRow, FreeBusyEntry, FreeBusyRequest, RoomAvailability,
    RoomAvailabilityRequest, RoomConflict, RoomTimelineEntry, RoomTimelineQuery,
};
use super::visibility::{can_see_busy_projection, timeline_shows_event_details};

pub const MAX_FREE_BUSY_USERS: usize = 50;

impl RoomTimelineQuery {
    /// Parses `fromAt`, `toAt`, `roomId`, `limit` and `cursor` for `GET /v1/calendar/rooms/timeline`.
    pub fn parse(
        from_at: Option<&str>,
        to_at: Option<&str>,
        room_id: Option<&str>,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Self, ContactsError> {
        let mut errors = Vec::new();
        let window = parse_window(from_at, to_at, "fromAt", "toAt", &mut errors);

        let parsed_room_id = match room_id {
            None => None,
            Some(raw) => match Uuid::parse_str(raw) {
                Ok(id) => Some(id),
                Err(_) => {
                    errors.push(field_err("roomId", "invalid_format", "Use a valid UUID."));
                    None
                }
            },
        };

        let parsed_limit = match limit {
            None => DEFAULT_LIMIT,
            Some(raw) => match raw.trim().parse::<i64>() {
                Ok(n) if n >= 1 => u32::try_from(n).unwrap_or(MAX_LIMIT).min(MAX_LIMIT),
                Err(e) if *e.kind() == std::num::IntErrorKind::PosOverflow => MAX_LIMIT,
                _ => {
                    errors.push(field_err(
                        "limit",
                        "invalid",
                        "Use a whole number of at least 1.",
                    ));
                    DEFAULT_LIMIT
                }
            },
        };

        let after = match cursor {
            None => None,
            Some(raw) => match decode_timeline_cursor(raw) {
                Some(pair) => Some(pair),
                None => {
                    errors.push(field_err(
                        "cursor",
                        "invalid",
                        "Use the nextCursor of a previous page.",
                    ));
                    None
                }
            },
        };

        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors));
        }

        let Some((from_ts, to_ts)) = window else {
            return Err(ContactsError::Invalid(errors));
        };

        Ok(Self {
            from_at: format_timestamp_ms(from_ts),
            to_at: format_timestamp_ms(to_ts),
            room_id: parsed_room_id,
            limit: parsed_limit,
            after,
        })
    }
}

impl EventService {
    /// Checks whether a room is available for one timed slot, optionally excluding one event
    /// owned by the caller in the same org.
    pub async fn room_availability(
        &self,
        caller: &Caller,
        req: RoomAvailabilityRequest,
    ) -> Result<RoomAvailability, CalendarError> {
        caller.require_not_guest()?;
        let mut errors = Vec::new();

        let room_id = match Uuid::parse_str(&req.room_id) {
            Ok(id) => Some(id),
            Err(_) => {
                errors.push(field_err("/roomId", "invalid_format", "Use a valid UUID."));
                None
            }
        };
        let wall_clock = match parse_wall_clock(&req.start_local) {
            Ok(pair) => Some(pair),
            Err(msg) => {
                errors.push(field_err("/startLocal", "invalid_format", msg));
                None
            }
        };
        let tz = match resolve_allowlisted_tz(&req.time_zone) {
            Ok(tz) => Some(tz),
            Err(msg) => {
                errors.push(field_err("/timeZone", "invalid", msg));
                None
            }
        };
        let duration = if (1..=MAX_DURATION_MINUTES).contains(&req.duration_minutes) {
            Some(req.duration_minutes)
        } else {
            errors.push(field_err(
                "/durationMinutes",
                "out_of_range",
                "durationMinutes must be between 1 and 10080.",
            ));
            None
        };
        let exclude_event_id = match req.exclude_event_id.as_deref() {
            None => None,
            Some(raw) => match Uuid::parse_str(raw) {
                Ok(id) => Some(id),
                Err(_) => {
                    errors.push(field_err(
                        "/excludeEventId",
                        "invalid_format",
                        "Use a valid UUID.",
                    ));
                    None
                }
            },
        };

        let mut scope_ok = true;
        let edit_scope = match req.edit_scope.as_deref() {
            None => None,
            Some(s @ ("this" | "following" | "all")) => {
                if req.exclude_event_id.is_none() {
                    errors.push(field_err(
                        "/editScope",
                        "invalid",
                        "editScope requires excludeEventId.",
                    ));
                }
                Some(s)
            }
            Some(_) => {
                scope_ok = false;
                errors.push(field_err(
                    "/editScope",
                    "invalid",
                    "Use \"this\", \"following\", or \"all\".",
                ));
                None
            }
        };

        let instance_start = if !scope_ok {
            None
        } else {
            match (edit_scope, req.instance_start.as_deref()) {
                (None, Some(_)) => {
                    errors.push(field_err(
                        "/instanceStart",
                        "invalid",
                        "instanceStart requires editScope.",
                    ));
                    None
                }
                (Some("all"), Some(_)) => {
                    errors.push(field_err(
                        "/instanceStart",
                        "invalid",
                        "instanceStart is not allowed with editScope \"all\".",
                    ));
                    None
                }
                (Some("this" | "following"), None) => {
                    errors.push(field_err(
                        "/instanceStart",
                        "required",
                        "instanceStart is required with editScope \"this\" or \"following\".",
                    ));
                    None
                }
                (Some("this" | "following"), Some(raw)) => {
                    match super::time::parse_rfc3339_instant(raw) {
                        Ok(ts) => Some(format_timestamp_ms(ts)),
                        Err(msg) => {
                            errors.push(field_err("/instanceStart", "invalid_format", msg));
                            None
                        }
                    }
                }
                _ => None,
            }
        };

        if req.rrule.is_some() && edit_scope == Some("this") {
            errors.push(field_err(
                "/rrule",
                "invalid",
                "rrule is not allowed with editScope \"this\".",
            ));
        }

        let resolved = match (wall_clock, tz, duration) {
            (Some((dt, _)), Some(tz), Some(dur)) => match resolve_timed(dt, &tz, dur) {
                Ok(pair) => Some((dt, tz, dur, pair)),
                Err(msg) => {
                    errors.push(field_err("/startLocal", "invalid", msg));
                    None
                }
            },
            _ => None,
        };

        let parsed_rule = match (&req.rrule, &resolved) {
            (Some(raw), Some((dt, tz, dur, _))) if edit_scope != Some("this") => {
                let start = super::rrule::SeriesStart::Timed {
                    start_local: *dt,
                    tz: tz.clone(),
                    duration_minutes: *dur,
                };
                match super::rrule::parse_rule(raw, &start, true) {
                    Ok(rule) => Some((rule, start)),
                    Err(e) => {
                        errors.push(field_err("/rrule", e.code, e.message));
                        None
                    }
                }
            }
            _ => None,
        };

        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors).into());
        }

        let (Some(room_id), Some((_, _, _, (start_ts, end_ts)))) = (room_id, resolved) else {
            return Err(ContactsError::Invalid(errors).into());
        };

        let mut conn = self.pool.acquire().await?;
        let archived: Option<(bool,)> = sqlx::query_as(
            "SELECT (archived_at IS NOT NULL) AS is_archived \
             FROM meeting_rooms WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .fetch_optional(&mut *conn)
        .await?;

        match archived {
            None => return Err(ContactsError::NotFound.into()),
            Some((true,)) => {
                return Err(
                    ContactsError::Conflict("Archived meeting rooms cannot be booked.").into(),
                );
            }
            Some((false,)) => {}
        }

        // Without rrule, a "following" or "all" edit also checks the occurrences its stored rule gives:
        // the form sends no rule until its series has loaded, and a later clash must still be listed.
        let stored_tail = match (&parsed_rule, edit_scope, exclude_event_id) {
            (None, Some("following" | "all"), Some(series_id)) => {
                super::room_series::stored_tail_spans(
                    &mut conn,
                    caller.org_id,
                    caller.user_id,
                    series_id,
                    instance_start.as_deref(),
                )
                .await?
            }
            _ => Vec::new(),
        };
        let (cand_starts, cand_ends): (Vec<String>, Vec<String>) = match &parsed_rule {
            Some((rule, start)) => super::rrule::expand(rule, start, None)
                .into_iter()
                .filter_map(|occ| match occ {
                    super::rrule::Occurrence::Timed { start, end, .. } => {
                        Some((format_timestamp_ms(start), format_timestamp_ms(end)))
                    }
                    super::rrule::Occurrence::AllDay { .. } => None,
                })
                .unzip(),
            None => std::iter::once((format_timestamp_ms(start_ts), format_timestamp_ms(end_ts)))
                .chain(stored_tail)
                .unzip(),
        };

        let rows: Vec<ConflictRow> = sqlx::query_as(
            "SELECT to_char(lower(rb.slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                    to_char(upper(rb.slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                    e.organizer_id AS booked_by_id, \
                    u.display_name AS booked_by_display_name \
             FROM room_bookings rb \
             JOIN calendar_events e ON e.id = rb.event_id \
             JOIN users u ON u.id = e.organizer_id \
             WHERE rb.org_id = $1 \
               AND rb.room_id = $2 \
               AND EXISTS ( \
                   SELECT 1 FROM unnest($3::timestamptz[], $4::timestamptz[]) AS cand(s, e) \
                   WHERE rb.slot && tstzrange(cand.s, cand.e, '[)') \
               ) \
               AND ($5::uuid IS NULL OR NOT ( \
                   e.org_id = $1 AND e.organizer_id = $6 \
                   AND (e.id = $5::uuid OR e.series_id = $5::uuid) \
                   AND ( \
                       $7::text IS NULL OR $7::text = 'all' \
                       OR ($7::text = 'this' AND rb.recurrence_instance_start = $8::timestamptz) \
                       OR ($7::text = 'following' AND rb.recurrence_instance_start >= $8::timestamptz) \
                   ) \
               )) \
             ORDER BY lower(rb.slot) ASC, upper(rb.slot) ASC",
        )
        .bind(caller.org_id)
        .bind(room_id)
        .bind(&cand_starts)
        .bind(&cand_ends)
        .bind(exclude_event_id)
        .bind(caller.user_id)
        .bind(edit_scope)
        .bind(instance_start.as_deref())
        .fetch_all(&mut *conn)
        .await?;

        let conflicts: Vec<RoomConflict> = rows
            .into_iter()
            .map(|r| RoomConflict {
                start_at: r.start_at,
                end_at: r.end_at,
                booked_by_id: r.booked_by_id,
                booked_by_display_name: r.booked_by_display_name,
            })
            .collect();

        Ok(RoomAvailability {
            room_id,
            is_available: conflicts.is_empty(),
            conflicts,
        })
    }

    /// Lists room bookings in `[fromAt, toAt)` ordered by `(startAt, bookingId)`. Non-attendees
    /// only see `eventId` and `title` for `rooms` layer events.
    pub async fn room_timeline(
        &self,
        caller: &Caller,
        query: RoomTimelineQuery,
    ) -> Result<Page<RoomTimelineEntry>, CalendarError> {
        caller.require_not_guest()?;
        let (after_start_at, after_booking_id) = match &query.after {
            Some((s, id)) => (Some(s.as_str()), Some(*id)),
            None => (None, None),
        };
        let fetch_limit = i64::from(query.limit) + 1;

        let rows: Vec<TimelineRow> = sqlx::query_as(
            "SELECT rb.id AS booking_id, rb.room_id, \
                    to_char(lower(rb.slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                    to_char(upper(rb.slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                    e.organizer_id AS booked_by_id, \
                    u.display_name AS booked_by_display_name, \
                    e.id AS event_id, e.layer, e.title, \
                    EXISTS ( \
                        SELECT 1 FROM calendar_event_attendees a \
                        WHERE a.event_id = e.id AND a.user_id = $8 \
                    ) AS is_attendee \
             FROM room_bookings rb \
             JOIN calendar_events e ON e.id = rb.event_id \
             JOIN users u ON u.id = e.organizer_id \
             WHERE rb.org_id = $1 \
               AND ($2::uuid IS NULL OR rb.room_id = $2::uuid) \
               AND rb.slot && tstzrange($3::timestamptz, $4::timestamptz, '[)') \
               AND ($5::timestamptz IS NULL OR (lower(rb.slot), rb.id) > ($5::timestamptz, $6::uuid)) \
             ORDER BY lower(rb.slot) ASC, rb.id ASC \
             LIMIT $7",
        )
        .bind(caller.org_id)
        .bind(query.room_id)
        .bind(&query.from_at)
        .bind(&query.to_at)
        .bind(after_start_at)
        .bind(after_booking_id)
        .bind(fetch_limit)
        .bind(caller.user_id)
        .fetch_all(&self.pool)
        .await?;

        let limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > limit;
        let mut trimmed = rows;
        if has_more {
            trimmed.truncate(limit);
        }

        let next_cursor = if has_more {
            trimmed
                .last()
                .map(|r| encode_timeline_cursor(&r.start_at, r.booking_id))
        } else {
            None
        };

        let data = trimmed
            .into_iter()
            .map(|r| {
                let show_details = timeline_shows_event_details(
                    caller.user_id,
                    r.booked_by_id,
                    r.is_attendee,
                    &r.layer,
                );
                RoomTimelineEntry {
                    room_id: r.room_id,
                    start_at: r.start_at,
                    end_at: r.end_at,
                    booked_by_id: r.booked_by_id,
                    booked_by_display_name: r.booked_by_display_name,
                    event_id: show_details.then_some(r.event_id),
                    title: show_details.then_some(r.title),
                }
            })
            .collect();

        Ok(Page { data, next_cursor })
    }

    /// Returns masked free/busy blocks for 1..=50 user ids in request order.
    pub async fn free_busy(
        &self,
        caller: &Caller,
        req: FreeBusyRequest,
    ) -> Result<Vec<FreeBusyEntry>, CalendarError> {
        caller.require_not_guest()?;
        let mut errors = Vec::new();
        let window = parse_window(
            Some(&req.from_at),
            Some(&req.to_at),
            "/fromAt",
            "/toAt",
            &mut errors,
        );

        let mut parsed_ids = Vec::with_capacity(req.user_ids.len());
        if req.user_ids.is_empty() || req.user_ids.len() > MAX_FREE_BUSY_USERS {
            errors.push(field_err(
                "/userIds",
                "out_of_range",
                "Provide between 1 and 50 userIds.",
            ));
        } else {
            for (idx, raw) in req.user_ids.iter().enumerate() {
                match Uuid::parse_str(raw) {
                    Ok(id) => parsed_ids.push(id),
                    Err(_) => errors.push(field_err(
                        &format!("/userIds/{idx}"),
                        "invalid_format",
                        "Use a valid UUID.",
                    )),
                }
            }
        }

        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors).into());
        }
        let Some((from_ts, to_ts)) = window else {
            return Err(ContactsError::Invalid(errors).into());
        };

        let mut seen = HashSet::with_capacity(parsed_ids.len());
        let mut unique_ids = Vec::with_capacity(parsed_ids.len());
        for id in parsed_ids {
            if seen.insert(id) {
                unique_ids.push(id);
            }
        }

        let mut conn = self.pool.acquire().await?;
        let profiles = load_member_profiles(&mut conn, caller.org_id, &unique_ids).await?;
        let shared =
            load_shared_team_users(&mut conn, caller.org_id, caller.user_id, &unique_ids).await?;

        let visible_ids: Vec<Uuid> = unique_ids
            .iter()
            .copied()
            .filter(|uid| {
                let is_active = profiles.get(uid).is_some_and(|p| p.is_active);
                let shares_team = shared.contains(uid);
                can_see_busy_projection(caller, *uid, is_active, shares_team)
            })
            .collect();

        let mut busy_by_owner: HashMap<Uuid, Vec<BusyRow>> = HashMap::new();
        if !visible_ids.is_empty() {
            let from_str = format_timestamp_ms(from_ts);
            let to_str = format_timestamp_ms(to_ts);
            // Widen UTC date bounds by +-1 day so any owner timezone (-12..+14) is captured, then
            // filter exact overlap in Rust after projecting in the owner's timezone.
            let min_date = from_ts
                .to_zoned(jiff::tz::TimeZone::UTC)
                .date()
                .yesterday()
                .map(|d| d.to_string())
                .unwrap_or_else(|_| "2000-01-01".to_owned());
            let max_date = to_ts
                .to_zoned(jiff::tz::TimeZone::UTC)
                .date()
                .tomorrow()
                .map(|d| d.to_string())
                .unwrap_or_else(|_| "2100-01-01".to_owned());

            let rows: Vec<FreeBusyEventRow> = sqlx::query_as(
                "SELECT DISTINCT owner_id, e.id AS event_id, e.show_as, e.is_all_day, \
                        to_char(e.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                        to_char(e.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                        to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                        to_char(e.end_on, 'YYYY-MM-DD') AS end_on \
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
                   AND e.rrule IS NULL \
                   AND e.show_as <> 'free' \
                   AND ( \
                       (NOT e.is_all_day AND e.start_at < $4::timestamptz AND e.end_at > $3::timestamptz) \
                       OR (e.is_all_day AND e.end_on >= $5::date AND e.start_on <= $6::date) \
                   )",
            )
            .bind(caller.org_id)
            .bind(&visible_ids)
            .bind(&from_str)
            .bind(&to_str)
            .bind(&min_date)
            .bind(&max_date)
            .fetch_all(&mut *conn)
            .await?;

            for row in rows {
                let Some(profile) = profiles.get(&row.owner_id) else {
                    continue;
                };
                let (start_at, end_at) = if row.is_all_day {
                    let s_date = parse_event_date(row.start_on.as_deref().unwrap_or("2000-01-01"))
                        .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
                    let e_date = parse_event_date(row.end_on.as_deref().unwrap_or("2000-01-01"))
                        .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
                    let tz = effective_time_zone(
                        profile.member_tz.as_deref(),
                        profile.org_default_tz.as_deref(),
                    );
                    let (s_ts, e_ts) = project_all_day(s_date, e_date, &tz).map_err(|_| {
                        ContactsError::Conflict("Stored event date could not be projected.")
                    })?;
                    if !(s_ts < to_ts && e_ts > from_ts) {
                        continue;
                    }
                    (format_timestamp_ms(s_ts), format_timestamp_ms(e_ts))
                } else {
                    (
                        row.start_at.unwrap_or_default(),
                        row.end_at.unwrap_or_default(),
                    )
                };

                busy_by_owner
                    .entry(row.owner_id)
                    .or_default()
                    .push(BusyRow {
                        start_at,
                        end_at,
                        show_as: row.show_as,
                        owner_id: row.owner_id,
                        owner_display_name: profile.display_name.clone(),
                    });
            }

            super::recurrence::window::load_expanded_free_busy(
                &mut conn,
                caller.org_id,
                &visible_ids,
                from_ts,
                to_ts,
                &profiles,
                &mut busy_by_owner,
            )
            .await?;
        }

        let visible_set: HashSet<Uuid> = visible_ids.into_iter().collect();
        let mut entries = Vec::with_capacity(unique_ids.len());
        for uid in unique_ids {
            if visible_set.contains(&uid) {
                let mut rows = busy_by_owner.remove(&uid).unwrap_or_default();
                rows.sort_by(|a, b| {
                    a.start_at
                        .cmp(&b.start_at)
                        .then_with(|| a.end_at.cmp(&b.end_at))
                        .then_with(|| a.show_as.cmp(&b.show_as))
                });
                entries.push(FreeBusyEntry {
                    user_id: uid,
                    visibility: "busy",
                    busy: rows,
                });
            } else {
                entries.push(FreeBusyEntry {
                    user_id: uid,
                    visibility: "hidden",
                    busy: Vec::new(),
                });
            }
        }

        Ok(entries)
    }
}

/// Profile-card current availability service.
#[derive(Clone)]
pub struct AvailabilityService {
    pool: PgPool,
    live: Arc<dyn LiveMeetingAvailability>,
}

impl AvailabilityService {
    #[must_use]
    pub fn new(pool: PgPool, live: Arc<dyn LiveMeetingAvailability>) -> Self {
        Self { pool, live }
    }

    /// Computes one user's current availability (`unknown`, `ooo`, `in_meeting`, `busy`,
    /// `available`). Guests are rejected.
    pub async fn status(
        &self,
        caller: &Caller,
        user_id: Uuid,
    ) -> Result<AvailabilityStatus, CalendarError> {
        caller.require_not_guest()?;
        let mut conn = self.pool.acquire().await?;

        let profiles = load_member_profiles(&mut conn, caller.org_id, &[user_id]).await?;
        let Some(profile) = profiles.get(&user_id) else {
            return Ok(AvailabilityStatus::Unknown);
        };
        let shared =
            load_shared_team_users(&mut conn, caller.org_id, caller.user_id, &[user_id]).await?;
        if !can_see_busy_projection(
            caller,
            user_id,
            profile.is_active,
            shared.contains(&user_id),
        ) {
            return Ok(AvailabilityStatus::Unknown);
        }

        let now = current_timestamp();
        let now_str = format_timestamp_ms(now);
        let now_utc_date = now.to_zoned(jiff::tz::TimeZone::UTC).date();
        let min_date = now_utc_date
            .yesterday()
            .map(|d| d.to_string())
            .unwrap_or_else(|_| "2000-01-01".to_owned());
        let max_date = now_utc_date
            .tomorrow()
            .map(|d| d.to_string())
            .unwrap_or_else(|_| "2100-01-01".to_owned());

        let rows: Vec<AvailabilityEventRow> = sqlx::query_as(
            "SELECT e.show_as, e.is_all_day, \
                    to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                    to_char(e.end_on, 'YYYY-MM-DD') AS end_on \
             FROM calendar_events e \
             WHERE e.org_id = $1 \
               AND e.cancelled_at IS NULL \
               AND e.rrule IS NULL \
               AND e.show_as <> 'free' \
               AND ( \
                   e.organizer_id = $2 \
                   OR EXISTS ( \
                       SELECT 1 FROM calendar_event_attendees a \
                       WHERE a.event_id = e.id AND a.user_id = $2 AND a.rsvp <> 'declined' \
                   ) \
               ) \
               AND ( \
                   (NOT e.is_all_day AND e.start_at <= $3::timestamptz AND e.end_at > $3::timestamptz) \
                   OR (e.is_all_day AND e.end_on >= $4::date AND e.start_on <= $5::date) \
               )",
        )
        .bind(caller.org_id)
        .bind(user_id)
        .bind(&now_str)
        .bind(&min_date)
        .bind(&max_date)
        .fetch_all(&mut *conn)
        .await?;

        let owner_tz = effective_time_zone(
            profile.member_tz.as_deref(),
            profile.org_default_tz.as_deref(),
        );
        let mut has_ooo = false;
        let mut has_busy = false;
        for row in rows {
            if row.is_all_day {
                let s_date = parse_event_date(row.start_on.as_deref().unwrap_or("2000-01-01"))
                    .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
                let e_date = parse_event_date(row.end_on.as_deref().unwrap_or("2000-01-01"))
                    .map_err(|_| ContactsError::Conflict("Stored event date is invalid."))?;
                let (s_ts, e_ts) = project_all_day(s_date, e_date, &owner_tz).map_err(|_| {
                    ContactsError::Conflict("Stored event date could not be projected.")
                })?;
                if !(s_ts <= now && now < e_ts) {
                    continue;
                }
            }
            if row.show_as == "ooo" {
                has_ooo = true;
            } else if matches!(row.show_as.as_str(), "busy" | "tentative") {
                has_busy = true;
            }
        }

        super::recurrence::window::load_expanded_availability(
            &mut conn,
            caller.org_id,
            user_id,
            now,
            &owner_tz,
            &mut has_ooo,
            &mut has_busy,
        )
        .await?;

        if has_ooo {
            return Ok(AvailabilityStatus::Ooo);
        }

        let in_meeting = self
            .live
            .users_in_meeting(caller.org_id, &[user_id])
            .await
            .map_err(CalendarError::Availability)?;
        if in_meeting.contains(&user_id) {
            return Ok(AvailabilityStatus::InMeeting);
        }

        if has_busy {
            return Ok(AvailabilityStatus::Busy);
        }

        Ok(AvailabilityStatus::Available)
    }
}

fn current_timestamp() -> Timestamp {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let nanos = i128::try_from(dur.as_nanos()).unwrap_or(0);
    Timestamp::from_nanosecond(nanos).unwrap_or(Timestamp::UNIX_EPOCH)
}

pub(crate) struct BusyOwnerProfile {
    pub display_name: String,
    pub is_active: bool,
    pub member_tz: Option<String>,
    pub org_default_tz: Option<String>,
}

#[derive(sqlx::FromRow)]
struct MemberProfileRow {
    user_id: Uuid,
    display_name: String,
    is_active: bool,
    time_zone: Option<String>,
    default_time_zone: Option<String>,
}

async fn load_member_profiles(
    conn: &mut PgConnection,
    org_id: Uuid,
    user_ids: &[Uuid],
) -> Result<HashMap<Uuid, BusyOwnerProfile>, sqlx::Error> {
    if user_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<MemberProfileRow> = sqlx::query_as(
        "SELECT om.user_id, u.display_name, \
                (om.deactivated_at IS NULL AND u.status <> 'deactivated') AS is_active, \
                om.time_zone, s.default_time_zone \
         FROM org_members om \
         JOIN users u ON u.id = om.user_id \
         LEFT JOIN org_calendar_settings s ON s.org_id = om.org_id \
         WHERE om.org_id = $1 AND om.user_id = ANY($2)",
    )
    .bind(org_id)
    .bind(user_ids)
    .fetch_all(&mut *conn)
    .await?;

    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        map.insert(
            row.user_id,
            BusyOwnerProfile {
                display_name: row.display_name,
                is_active: row.is_active,
                member_tz: row.time_zone,
                org_default_tz: row.default_time_zone,
            },
        );
    }
    Ok(map)
}

async fn load_shared_team_users(
    conn: &mut PgConnection,
    org_id: Uuid,
    caller_id: Uuid,
    target_ids: &[Uuid],
) -> Result<HashSet<Uuid>, sqlx::Error> {
    if target_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT tm2.user_id \
         FROM team_members tm1 \
         JOIN team_members tm2 ON tm2.org_id = tm1.org_id AND tm2.team_id = tm1.team_id \
         WHERE tm1.org_id = $1 AND tm1.user_id = $2 AND tm2.user_id = ANY($3)",
    )
    .bind(org_id)
    .bind(caller_id)
    .bind(target_ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(ids.into_iter().collect())
}

#[derive(sqlx::FromRow)]
struct ConflictRow {
    start_at: String,
    end_at: String,
    booked_by_id: Uuid,
    booked_by_display_name: String,
}

#[derive(sqlx::FromRow)]
struct TimelineRow {
    booking_id: Uuid,
    room_id: Uuid,
    start_at: String,
    end_at: String,
    booked_by_id: Uuid,
    booked_by_display_name: String,
    event_id: Uuid,
    layer: String,
    title: String,
    is_attendee: bool,
}

#[derive(sqlx::FromRow)]
pub(super) struct FreeBusyEventRow {
    owner_id: Uuid,
    #[allow(
        dead_code,
        reason = "selected for SQL DISTINCT deduplication per event"
    )]
    event_id: Uuid,
    show_as: String,
    is_all_day: bool,
    start_at: Option<String>,
    end_at: Option<String>,
    start_on: Option<String>,
    end_on: Option<String>,
}

#[derive(sqlx::FromRow)]
pub(super) struct AvailabilityEventRow {
    show_as: String,
    is_all_day: bool,
    start_on: Option<String>,
    end_on: Option<String>,
}

fn encode_timeline_cursor(start_at: &str, booking_id: Uuid) -> String {
    let raw = format!("{start_at}|{booking_id}");
    Base64UrlUnpadded::encode_string(raw.as_bytes())
}

fn decode_timeline_cursor(cursor: &str) -> Option<(String, Uuid)> {
    let bytes = Base64UrlUnpadded::decode_vec(cursor).ok()?;
    let raw = String::from_utf8(bytes).ok()?;
    let (start_at, id_str) = raw.split_once('|')?;
    let id = Uuid::parse_str(id_str).ok()?;
    let ts = Timestamp::from_str(start_at).ok()?;
    if !instant_in_window_range(ts) {
        return None;
    }
    Some((start_at.to_owned(), id))
}

fn field_err(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn timeline_cursor_encodes_only_start_and_booking_id() {
        let booking_id = Uuid::now_v7();
        let encoded = encode_timeline_cursor("2026-12-14T02:00:00.000Z", booking_id);
        assert_eq!(
            decode_timeline_cursor(&encoded),
            Some(("2026-12-14T02:00:00.000Z".to_owned(), booking_id))
        );
        assert!(decode_timeline_cursor("garbage").is_none());
        let booking_id = Uuid::now_v7();
        assert!(
            decode_timeline_cursor(&encode_timeline_cursor(
                "0000-01-01T00:00:00.000Z",
                booking_id
            ))
            .is_none()
        );
        assert!(
            decode_timeline_cursor(&encode_timeline_cursor(
                "2200-01-02T00:00:00.000Z",
                booking_id
            ))
            .is_none()
        );
        assert!(
            decode_timeline_cursor(&encode_timeline_cursor(
                "2200-01-01T00:00:00.000Z",
                booking_id
            ))
            .is_some()
        );
    }
}
