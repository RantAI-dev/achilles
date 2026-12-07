//! `EventService`: create, read, list, update, cancel and seed-dev creation for single events.

use std::collections::HashSet;

use achilles_audit::{AuditEvent, Outcome};
use achilles_contacts::{Caller, ContactsError, Page};
use achilles_core::error::FieldError;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::error::CalendarError;
use super::store::{
    EventRow, decode_event_cursor, encode_event_cursor, ensure_attendees_exist, ensure_team_access,
    fetch_attendees_batch, fetch_event_attendees, fetch_event_row, insert_attendees,
    insert_room_booking, is_booking_conflict, is_no_op, is_retryable_tx_error, is_team_member,
    load_caller_tz, load_event_by_id, lock_active_room_for_share, row_to_domain, sync_attendees,
};
use super::time::{all_day_overlap_date_bounds, format_timestamp_ms, parse_window};
use super::types::{CalendarEvent, CreateEvent, ListEventsQuery, UpdateEvent};
use super::validate::{
    ExistingEventValues, ValidatedEvent, validate_create_event, validate_patch_event,
};
use super::visibility::{EventAccess, event_access};

pub const DEFAULT_LIMIT: u32 = 50;
pub const MAX_LIMIT: u32 = 200;

impl ListEventsQuery {
    /// Parses `fromAt`, `toAt`, `limit` and `cursor` query parameters for `GET /v1/calendar/events`.
    pub fn parse(
        from_at: Option<&str>,
        to_at: Option<&str>,
        limit: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Self, ContactsError> {
        let mut errors = Vec::new();
        let window = parse_window(from_at, to_at, "fromAt", "toAt", &mut errors);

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
            Some(raw) => match decode_event_cursor(raw) {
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
            from_ts,
            to_ts,
            limit: parsed_limit,
            after,
        })
    }
}

#[derive(Clone)]
pub struct EventService {
    pub(super) pool: PgPool,
}

impl EventService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Creates a new single calendar event.
    pub async fn create(
        &self,
        caller: &Caller,
        input: CreateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// Creates a single calendar event with a deterministic id (for `seed-dev` only).
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        id: Uuid,
        input: CreateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        let valid = validate_create_event(caller.user_id, &input)?;
        self.enforce_guest_event_rules(caller, &valid, "event_create")
            .await?;

        // A swap of two room holders can deadlock; rerun the whole transaction on a fresh
        // one (at most 3 attempts), then surface the last error.
        let mut attempt = 0;
        loop {
            match self.create_once(caller, id, &valid).await {
                Ok(event) => return Ok(event),
                Err(err) => {
                    attempt += 1;
                    if attempt >= 3 || !is_retryable_tx_error(&err) {
                        return Err(err);
                    }
                }
            }
        }
    }

    async fn create_once(
        &self,
        caller: &Caller,
        id: Uuid,
        valid: &ValidatedEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        if let Some(team_id) = valid.team_id {
            ensure_team_access(&mut tx, caller, team_id).await?;
        }
        ensure_attendees_exist(&mut tx, caller.org_id, &valid.attendee_ids).await?;
        if let Some(room_id) = valid.room_id {
            lock_active_room_for_share(&mut tx, caller.org_id, room_id).await?;
        }

        let start_at_str = valid.start_at.map(format_timestamp_ms);
        let end_at_str = valid.end_at.map(format_timestamp_ms);
        let sort_at_str = format_timestamp_ms(valid.sort_at);

        sqlx::query(
            "INSERT INTO calendar_events \
                (id, org_id, organizer_id, layer, team_id, kind, show_as, visibility, title, \
                 description, location, color, room_id, conference, agenda_doc_id, is_all_day, \
                 start_local, time_zone, duration_minutes, start_at, end_at, start_on, end_on, \
                 sort_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, \
                     $17::timestamp, $18, $19, $20::timestamptz, $21::timestamptz, $22::date, \
                     $23::date, $24::timestamptz)",
        )
        .bind(id)
        .bind(caller.org_id)
        .bind(caller.user_id)
        .bind(&valid.layer)
        .bind(valid.team_id)
        .bind(&valid.kind)
        .bind(&valid.show_as)
        .bind(&valid.visibility)
        .bind(&valid.title)
        .bind(&valid.description)
        .bind(&valid.location)
        .bind(&valid.color)
        .bind(valid.room_id)
        .bind(&valid.conference)
        .bind(valid.agenda_doc_id)
        .bind(valid.is_all_day)
        .bind(&valid.start_local)
        .bind(&valid.time_zone)
        .bind(valid.duration_minutes)
        .bind(&start_at_str)
        .bind(&end_at_str)
        .bind(&valid.start_on)
        .bind(&valid.end_on)
        .bind(&sort_at_str)
        .execute(&mut *tx)
        .await?;

        insert_attendees(
            &mut tx,
            caller.org_id,
            id,
            caller.user_id,
            &valid.attendee_ids,
        )
        .await?;

        if let (Some(room_id), Some(start), Some(end)) = (
            valid.room_id,
            start_at_str.as_deref(),
            end_at_str.as_deref(),
        ) && let Err(err) =
            insert_room_booking(&mut tx, caller.org_id, room_id, id, start, end).await
        {
            if is_booking_conflict(&err) {
                tx.rollback().await?;
                self.record_room_conflict(caller, room_id, "create").await?;
                return Err(CalendarError::RoomBookingConflict);
            }
            return Err(err.into());
        }

        caller
            .audit(
                &mut tx,
                "calendar.event_created",
                "calendar_event",
                id,
                json!({}),
            )
            .await?;

        let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
        let event = load_event_by_id(&mut tx, caller.org_id, id, &caller_tz)
            .await?
            .ok_or(ContactsError::NotFound)?;

        tx.commit().await?;
        Ok(event)
    }

    /// Reads one calendar event (including cancelled) if the caller has Full access; else 404.
    pub async fn get(
        &self,
        caller: &Caller,
        event_id: Uuid,
    ) -> Result<CalendarEvent, CalendarError> {
        let mut conn = self.pool.acquire().await?;
        let Some(row) = fetch_event_row(&mut conn, caller.org_id, event_id, false).await? else {
            return Err(ContactsError::NotFound.into());
        };
        let attendees = fetch_event_attendees(&mut conn, event_id).await?;
        let is_attendee = attendees.iter().any(|a| a.user_id == caller.user_id);
        let in_team = match row.team_id {
            Some(tid) if row.layer == "team" && row.visibility == "default" => {
                is_team_member(&mut conn, caller.org_id, tid, caller.user_id).await?
            }
            _ => false,
        };

        if event_access(
            caller,
            row.organizer_id,
            is_attendee,
            &row.layer,
            &row.visibility,
            in_team,
        ) == EventAccess::None
        {
            return Err(ContactsError::NotFound.into());
        }

        let caller_tz = load_caller_tz(&mut conn, caller.org_id, caller.user_id).await?;
        row_to_domain(row, attendees, &caller_tz)
    }

    /// Lists live events in `[fromAt, toAt)` where the caller has Full access, excluding `rooms`
    /// layer events where the caller is neither organizer nor attendee.
    pub async fn list(
        &self,
        caller: &Caller,
        query: ListEventsQuery,
    ) -> Result<Page<CalendarEvent>, CalendarError> {
        let mut conn = self.pool.acquire().await?;
        let caller_tz = load_caller_tz(&mut conn, caller.org_id, caller.user_id).await?;
        let (min_end_on, max_start_on) =
            match all_day_overlap_date_bounds(query.from_ts, query.to_ts, &caller_tz) {
                Some((a, b)) => (Some(a), Some(b)),
                None => (None, None),
            };
        let (after_sort_at, after_id) = match &query.after {
            Some((s, id)) => (Some(s.as_str()), Some(*id)),
            None => (None, None),
        };
        let fetch_limit = i64::from(query.limit) + 1;

        let rows: Vec<EventRow> = sqlx::query_as(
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
                    to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
             FROM calendar_events e \
             JOIN users u ON u.id = e.organizer_id \
             WHERE e.org_id = $1 \
               AND e.cancelled_at IS NULL \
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

        let limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
        let has_more = rows.len() > limit;
        let mut trimmed_rows = rows;
        if has_more {
            trimmed_rows.truncate(limit);
        }

        let event_ids: Vec<Uuid> = trimmed_rows.iter().map(|r| r.id).collect();
        let mut attendees_map = fetch_attendees_batch(&mut conn, &event_ids).await?;

        let next_cursor = if has_more {
            trimmed_rows
                .last()
                .map(|r| encode_event_cursor(&r.sort_at, r.id))
        } else {
            None
        };

        let mut data = Vec::with_capacity(trimmed_rows.len());
        for row in trimmed_rows {
            let attendees = attendees_map.remove(&row.id).unwrap_or_default();
            data.push(row_to_domain(row, attendees, &caller_tz)?);
        }

        Ok(Page { data, next_cursor })
    }

    /// Partially updates an event. Organizer only; cancelled events return 409 conflict; no-op
    /// patches return 200 with no write or audit.
    pub async fn update(
        &self,
        caller: &Caller,
        event_id: Uuid,
        patch: UpdateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        // A swap of two room holders can deadlock; rerun the whole transaction on a fresh
        // one (at most 3 attempts), then surface the last error.
        let mut attempt = 0;
        loop {
            match self.update_once(caller, event_id, &patch).await {
                Ok(event) => return Ok(event),
                Err(err) => {
                    attempt += 1;
                    if attempt >= 3 || !is_retryable_tx_error(&err) {
                        return Err(err);
                    }
                }
            }
        }
    }

    async fn update_once(
        &self,
        caller: &Caller,
        event_id: Uuid,
        patch: &UpdateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let Some(row) = fetch_event_row(&mut tx, caller.org_id, event_id, true).await? else {
            return Err(ContactsError::NotFound.into());
        };
        let attendees = fetch_event_attendees(&mut tx, event_id).await?;
        let is_attendee = attendees.iter().any(|a| a.user_id == caller.user_id);
        let in_team = match row.team_id {
            Some(tid) if row.layer == "team" && row.visibility == "default" => {
                is_team_member(&mut tx, caller.org_id, tid, caller.user_id).await?
            }
            _ => false,
        };

        if event_access(
            caller,
            row.organizer_id,
            is_attendee,
            &row.layer,
            &row.visibility,
            in_team,
        ) == EventAccess::None
        {
            return Err(ContactsError::NotFound.into());
        }
        if row.organizer_id != caller.user_id {
            return Err(ContactsError::PermissionDenied.into());
        }
        if row.cancelled_at.is_some() {
            return Err(ContactsError::Conflict("Cancelled events cannot be edited.").into());
        }

        let existing_non_org_attendees: Vec<Uuid> = attendees
            .iter()
            .filter(|a| a.user_id != row.organizer_id)
            .map(|a| a.user_id)
            .collect();
        let existing_values = ExistingEventValues {
            title: row.title.clone(),
            layer: row.layer.clone(),
            team_id: row.team_id,
            kind: row.kind.clone(),
            show_as: row.show_as.clone(),
            visibility: row.visibility.clone(),
            description: row.description.clone(),
            location: row.location.clone(),
            color: row.color.clone(),
            room_id: row.room_id,
            agenda_doc_id: row.agenda_doc_id,
            conference: row.conference.clone(),
            attendee_ids: existing_non_org_attendees.clone(),
            is_all_day: row.is_all_day,
            start_local: row.start_local.clone(),
            time_zone: row.time_zone.clone(),
            duration_minutes: row.duration_minutes,
            start_on: row.start_on.clone(),
            end_on: row.end_on.clone(),
        };

        let valid = validate_patch_event(caller.user_id, &existing_values, patch)?;
        if let Err(err) = self
            .enforce_guest_event_rules(caller, &valid, "event_update")
            .await
        {
            tx.rollback().await?;
            return Err(err);
        }

        let next_start_at_str = valid.start_at.map(format_timestamp_ms);
        let next_end_at_str = valid.end_at.map(format_timestamp_ms);
        let next_attendee_set: HashSet<Uuid> = valid.attendee_ids.iter().copied().collect();
        let old_attendee_set: HashSet<Uuid> = existing_non_org_attendees.iter().copied().collect();
        let attendees_changed = next_attendee_set != old_attendee_set;

        if is_no_op(&row, &valid, attendees_changed) {
            let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
            let current = row_to_domain(row, attendees, &caller_tz)?;
            tx.commit().await?;
            return Ok(current);
        }

        if let Some(team_id) = valid.team_id
            && (valid.team_id != row.team_id || valid.layer != row.layer)
        {
            ensure_team_access(&mut tx, caller, team_id).await?;
        }
        if attendees_changed {
            ensure_attendees_exist(&mut tx, caller.org_id, &valid.attendee_ids).await?;
        }

        let booking_changed = valid.room_id != row.room_id
            || (valid.room_id.is_some()
                && (next_start_at_str != row.start_at || next_end_at_str != row.end_at));

        if booking_changed && let Some(room_id) = valid.room_id {
            lock_active_room_for_share(&mut tx, caller.org_id, room_id).await?;
        }

        let sort_at_str = format_timestamp_ms(valid.sort_at);
        sqlx::query(
            "UPDATE calendar_events \
             SET layer = $3, team_id = $4, kind = $5, show_as = $6, visibility = $7, \
                 title = $8, description = $9, location = $10, color = $11, room_id = $12, \
                 conference = $13, agenda_doc_id = $14, is_all_day = $15, \
                 start_local = $16::timestamp, time_zone = $17, duration_minutes = $18, \
                 start_at = $19::timestamptz, end_at = $20::timestamptz, \
                 start_on = $21::date, end_on = $22::date, sort_at = $23::timestamptz, \
                 updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(event_id)
        .bind(&valid.layer)
        .bind(valid.team_id)
        .bind(&valid.kind)
        .bind(&valid.show_as)
        .bind(&valid.visibility)
        .bind(&valid.title)
        .bind(&valid.description)
        .bind(&valid.location)
        .bind(&valid.color)
        .bind(valid.room_id)
        .bind(&valid.conference)
        .bind(valid.agenda_doc_id)
        .bind(valid.is_all_day)
        .bind(&valid.start_local)
        .bind(&valid.time_zone)
        .bind(valid.duration_minutes)
        .bind(&next_start_at_str)
        .bind(&next_end_at_str)
        .bind(&valid.start_on)
        .bind(&valid.end_on)
        .bind(&sort_at_str)
        .execute(&mut *tx)
        .await?;

        if attendees_changed {
            sync_attendees(
                &mut tx,
                caller.org_id,
                event_id,
                row.organizer_id,
                &valid.attendee_ids,
            )
            .await?;
        }

        if booking_changed {
            sqlx::query(
                "DELETE FROM room_bookings \
                 WHERE event_id = $1 AND recurrence_instance_start IS NULL",
            )
            .bind(event_id)
            .execute(&mut *tx)
            .await?;

            if let (Some(room_id), Some(start), Some(end)) = (
                valid.room_id,
                next_start_at_str.as_deref(),
                next_end_at_str.as_deref(),
            ) && let Err(err) =
                insert_room_booking(&mut tx, caller.org_id, room_id, event_id, start, end).await
            {
                if is_booking_conflict(&err) {
                    tx.rollback().await?;
                    self.record_room_conflict(caller, room_id, "update").await?;
                    return Err(CalendarError::RoomBookingConflict);
                }
                return Err(err.into());
            }
        }

        caller
            .audit(
                &mut tx,
                "calendar.event_updated",
                "calendar_event",
                event_id,
                json!({}),
            )
            .await?;

        let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
        let updated = load_event_by_id(&mut tx, caller.org_id, event_id, &caller_tz)
            .await?
            .ok_or(ContactsError::NotFound)?;

        tx.commit().await?;
        Ok(updated)
    }

    /// Cancels an event (organizer only). Idempotent; deletes room bookings and writes one audit
    /// row on first cancel.
    pub async fn cancel(&self, caller: &Caller, event_id: Uuid) -> Result<(), CalendarError> {
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        let Some(row) = fetch_event_row(&mut tx, caller.org_id, event_id, true).await? else {
            return Err(ContactsError::NotFound.into());
        };
        let attendees = fetch_event_attendees(&mut tx, event_id).await?;
        let is_attendee = attendees.iter().any(|a| a.user_id == caller.user_id);
        let in_team = match row.team_id {
            Some(tid) if row.layer == "team" && row.visibility == "default" => {
                is_team_member(&mut tx, caller.org_id, tid, caller.user_id).await?
            }
            _ => false,
        };

        if event_access(
            caller,
            row.organizer_id,
            is_attendee,
            &row.layer,
            &row.visibility,
            in_team,
        ) == EventAccess::None
        {
            return Err(ContactsError::NotFound.into());
        }
        if row.organizer_id != caller.user_id {
            return Err(ContactsError::PermissionDenied.into());
        }
        if row.cancelled_at.is_some() {
            tx.commit().await?;
            return Ok(());
        }

        sqlx::query(
            "UPDATE calendar_events SET cancelled_at = now(), updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(event_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query("DELETE FROM room_bookings WHERE event_id = $1")
            .bind(event_id)
            .execute(&mut *tx)
            .await?;

        caller
            .audit(
                &mut tx,
                "calendar.event_cancelled",
                "calendar_event",
                event_id,
                json!({}),
            )
            .await?;

        tx.commit().await?;
        Ok(())
    }

    async fn enforce_guest_event_rules(
        &self,
        caller: &Caller,
        valid: &ValidatedEvent,
        operation: &str,
    ) -> Result<(), CalendarError> {
        if !caller.is_guest() {
            return Ok(());
        }
        if valid.room_id.is_some() || valid.layer == "rooms" {
            let room_id = valid.room_id.filter(|id| !id.is_nil());
            let event = AuditEvent {
                org_id: Some(caller.org_id),
                actor: caller.actor()?,
                request_id: caller.request_id.clone(),
                action: "calendar.room_booking_blocked".to_owned(),
                object_type: Some("meeting_room".to_owned()),
                object_id: room_id,
                outcome: Outcome::Blocked,
                metadata: json!({ "operation": operation }),
            };
            let mut tx = self.pool.begin().await?;
            achilles_audit::record(&mut tx, &event)
                .await
                .map_err(ContactsError::Audit)?;
            tx.commit().await?;
            return Err(ContactsError::PermissionDenied.into());
        }
        if valid.layer == "team" || valid.team_id.is_some() || !valid.attendee_ids.is_empty() {
            return Err(ContactsError::PermissionDenied.into());
        }
        Ok(())
    }

    async fn record_room_conflict(
        &self,
        caller: &Caller,
        room_id: Uuid,
        operation: &str,
    ) -> Result<(), ContactsError> {
        let event = AuditEvent {
            org_id: Some(caller.org_id),
            actor: caller.actor()?,
            request_id: caller.request_id.clone(),
            action: "calendar.room_booking_conflict".to_owned(),
            object_type: Some("meeting_room".to_owned()),
            object_id: Some(room_id),
            outcome: Outcome::Denied,
            metadata: json!({ "operation": operation }),
        };
        let mut tx = self.pool.begin().await?;
        achilles_audit::record(&mut tx, &event).await?;
        tx.commit().await?;
        Ok(())
    }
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
    fn event_cursor_round_trips_and_rejects_garbage() {
        let id = Uuid::now_v7();
        let encoded = encode_event_cursor("2026-12-14T02:30:00.000Z", id);
        assert_eq!(
            decode_event_cursor(&encoded),
            Some(("2026-12-14T02:30:00.000Z".to_owned(), id))
        );
        assert!(decode_event_cursor("not-valid").is_none());
        let id = Uuid::now_v7();
        assert!(
            decode_event_cursor(&encode_event_cursor("0000-01-01T00:00:00.000Z", id)).is_none()
        );
        assert!(
            decode_event_cursor(&encode_event_cursor("2200-01-02T00:00:00.000Z", id)).is_none()
        );
        assert!(
            decode_event_cursor(&encode_event_cursor("1900-01-01T00:00:00.000Z", id))
                .is_some_and(|(s, i)| s == "1900-01-01T00:00:00.000Z" && i == id)
        );
        assert!(
            decode_event_cursor(&encode_event_cursor("2200-01-01T00:00:00.000Z", id))
                .is_some_and(|(s, i)| s == "2200-01-01T00:00:00.000Z" && i == id)
        );
    }
}
