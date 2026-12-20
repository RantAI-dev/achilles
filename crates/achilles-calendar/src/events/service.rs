//! `EventService`: create, read, list, update, cancel and seed-dev creation for single events.

use std::sync::Arc;

use achilles_audit::{AuditEvent, Outcome};
use achilles_contacts::{Caller, ContactsError, Page};
use achilles_core::error::FieldError;
use achilles_core::idempotency::{IdempotencyHeader, validate_optional_idempotency_header};
use achilles_core::meetings::{ConferenceProvisioner, MeetingOpenCheck, NoopConferenceProvisioner};
use achilles_db::idempotency::IdempotencyClaim;
use serde_json::json;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::Notify;
use uuid::Uuid;

use super::error::CalendarError;
use super::idempotency::calendar_event_request_hash;
use super::retry::{commit_failed, with_tx_retry};
use super::store::{
    decode_event_cursor, ensure_attendees_exist, ensure_team_access, fetch_event_attendees,
    fetch_event_row, insert_attendees, insert_room_booking, is_booking_conflict, is_team_member,
    load_caller_tz, load_event_by_id, lock_active_room_for_booking, row_to_domain,
};
use super::time::{format_timestamp_ms, parse_window};
use super::types::{CalendarEvent, CreateEvent, EditTarget, ListEventsQuery, UpdateEvent};
use super::validate::{ExistingEventValues, ValidatedEvent, validate_create_event};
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
        Self::parse_inner(from_at, to_at, limit, cursor, None)
    }

    /// Parses the list parameters plus `includeCancelled` (`"true"` or `"false"`, default false).
    pub fn parse_with_include_cancelled(
        from_at: Option<&str>,
        to_at: Option<&str>,
        limit: Option<&str>,
        cursor: Option<&str>,
        include_cancelled: Option<&str>,
    ) -> Result<Self, ContactsError> {
        Self::parse_inner(from_at, to_at, limit, cursor, include_cancelled)
    }

    fn parse_inner(
        from_at: Option<&str>,
        to_at: Option<&str>,
        limit: Option<&str>,
        cursor: Option<&str>,
        include_cancelled: Option<&str>,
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

        let parsed_include_cancelled = match include_cancelled {
            None | Some("false") => false,
            Some("true") => true,
            Some(_) => {
                errors.push(field_err(
                    "includeCancelled",
                    "invalid",
                    "Use \"true\" or \"false\".",
                ));
                false
            }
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
            include_cancelled: parsed_include_cancelled,
        })
    }
}

/// Test seam around the event-create transaction's commit: replaces `tx.commit()`
/// so a test can lose the commit response deterministically while the transaction lands.
#[doc(hidden)]
pub type CommitSeam = Arc<
    dyn Fn(
            Transaction<'static, Postgres>,
        ) -> achilles_db::BoxFuture<'static, Result<(), sqlx::Error>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct EventService {
    pub(super) pool: PgPool,
    /// Makes the meeting behind "Add Achilles Meeting"; the no-op answers `Unavailable`.
    pub(crate) conference: Arc<dyn ConferenceProvisioner>,
    /// The store guard: whether a just-provisioned meeting is still open before
    /// its link is stored. Unbound means no check.
    pub(crate) meeting_open_check: Option<Arc<dyn MeetingOpenCheck<PgConnection>>>,
    /// The shared dispatcher wake, notified after a commit that wrote outbox rows.
    pub(crate) outbox_wake: Option<Arc<Notify>>,
    pub(crate) commit_seam: Option<CommitSeam>,
}

/// Why a guest event write is refused; see `check_guest_event_rules`.
pub(super) enum GuestEventBlock {
    /// A room booking (or the rooms layer) was attempted. Carries the room id to audit.
    Room(Option<Uuid>),
    /// A team or attendees were attempted. No audit row is written.
    Denied,
}

impl EventService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            conference: Arc::new(NoopConferenceProvisioner),
            meeting_open_check: None,
            outbox_wake: None,
            commit_seam: None,
        }
    }

    /// Binds the conference provisioner that "Add Achilles Meeting" and its follow-ups call.
    #[must_use]
    pub fn with_conference(mut self, conference: Arc<dyn ConferenceProvisioner>) -> Self {
        self.conference = conference;
        self
    }

    /// Binds the store guard checked after a provision and before its link is stored.
    #[must_use]
    pub fn with_meeting_open_check(
        mut self,
        check: Arc<dyn MeetingOpenCheck<PgConnection>>,
    ) -> Self {
        self.meeting_open_check = Some(check);
        self
    }

    /// Binds the dispatcher wake that every outbox writer shares.
    #[must_use]
    pub fn with_outbox_wake(mut self, wake: Arc<Notify>) -> Self {
        self.outbox_wake = Some(wake);
        self
    }

    /// Installs the commit seam used by the lost-COMMIT acceptance test. Hidden:
    /// production wiring never sets it, and the real commit runs when it is absent.
    #[doc(hidden)]
    #[must_use]
    pub fn with_commit_seam_for_test(mut self, seam: CommitSeam) -> Self {
        self.commit_seam = Some(seam);
        self
    }

    /// Wakes the outbox dispatcher; call it after a commit that wrote outbox rows.
    pub fn wake_outbox(&self) {
        if let Some(wake) = &self.outbox_wake {
            wake.notify_one();
        }
    }

    /// Creates a new single calendar event.
    pub async fn create(
        &self,
        caller: &Caller,
        input: CreateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        self.create_with_id(caller, Uuid::now_v7(), input).await
    }

    /// Creates a single or recurring calendar event with a deterministic id (for `seed-dev` only).
    pub async fn create_with_id(
        &self,
        caller: &Caller,
        id: Uuid,
        input: CreateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        self.create_inner(caller, id, input, IdempotencyHeader::Absent)
            .await
    }

    /// Creates a calendar event, replaying the event an earlier create with the
    /// same `Idempotency-Key` and canonical request produced.
    pub async fn create_with_key(
        &self,
        caller: &Caller,
        input: CreateEvent,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<CalendarEvent, CalendarError> {
        self.create_inner(caller, Uuid::now_v7(), input, idempotency_header)
            .await
    }

    async fn create_inner(
        &self,
        caller: &Caller,
        id: Uuid,
        input: CreateEvent,
        idempotency_header: IdempotencyHeader<'_>,
    ) -> Result<CalendarEvent, CalendarError> {
        let mut errors = Vec::new();
        let request_key = validate_optional_idempotency_header(idempotency_header, &mut errors);
        let valid = match validate_create_event(caller.user_id, &input) {
            Ok(valid) => valid,
            Err(ContactsError::Invalid(domain_errors)) => {
                errors.extend(domain_errors);
                return Err(ContactsError::Invalid(errors).into());
            }
            Err(err) => return Err(err.into()),
        };
        if !errors.is_empty() {
            return Err(ContactsError::Invalid(errors).into());
        }
        self.enforce_guest_event_rules(caller, &valid, "event_create")
            .await?;

        // Parse the RRULE before any transaction, so a malformed rule is a 400
        // that never claims (or replays) an idempotency key.
        let parsed_rule = match input.rrule.as_deref() {
            None => None,
            Some(raw) => {
                let start = super::recurrence::series_start_from_validated(&valid)?;
                let rule = super::rrule::parse_rule(raw, &start, valid.room_id.is_some())
                    .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?;
                Some((rule, start))
            }
        };
        let rrule_canonical = parsed_rule.as_ref().map(|(rule, _)| rule.canonical());
        let request_hash = request_key
            .as_ref()
            .map(|_| calendar_event_request_hash(&valid, rrule_canonical.as_deref()));

        // A swap of two room holders can deadlock; rerun the whole transaction on a fresh
        // one (at most 3 attempts), then surface the last error.
        with_tx_retry(|| {
            self.create_once(
                caller,
                id,
                &valid,
                &parsed_rule,
                request_key.as_deref(),
                request_hash.as_ref(),
            )
        })
        .await
    }

    async fn create_once(
        &self,
        caller: &Caller,
        id: Uuid,
        valid: &ValidatedEvent,
        parsed_rule: &Option<(super::rrule::Rule, super::rrule::SeriesStart)>,
        request_key: Option<&str>,
        request_hash: Option<&[u8; 32]>,
    ) -> Result<CalendarEvent, CalendarError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        if let (Some(key), Some(hash)) = (request_key, request_hash) {
            match achilles_db::idempotency::claim_idempotency_key(
                &mut tx,
                caller.org_id,
                caller.user_id,
                achilles_db::idempotency::SCOPE_CALENDAR_EVENT_CREATE,
                key,
                hash,
                id,
                achilles_db::idempotency::DEFAULT_IDEMPOTENCY_TTL_SECS,
            )
            .await?
            {
                IdempotencyClaim::Claimed => {}
                IdempotencyClaim::HashMismatch => {
                    return Err(ContactsError::Conflict(
                        "Idempotency-Key was already used for a different request.",
                    )
                    .into());
                }
                IdempotencyClaim::Replay(existing_id) => {
                    let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
                    return match load_event_by_id(&mut tx, caller.org_id, existing_id, &caller_tz)
                        .await?
                    {
                        Some(ev) => Ok(ev),
                        None => Err(ContactsError::NotFound.into()),
                    };
                }
            }
        }

        if let Some(team_id) = valid.team_id {
            ensure_team_access(&mut tx, caller, team_id).await?;
        }
        ensure_attendees_exist(&mut tx, caller.org_id, &valid.attendee_ids).await?;
        if let Some(room_id) = valid.room_id {
            lock_active_room_for_booking(&mut tx, caller.org_id, room_id).await?;
        }

        let rrule_canonical = parsed_rule.as_ref().map(|(r, _)| r.canonical());
        let recurrence_end_at = parsed_rule
            .as_ref()
            .and_then(|(r, s)| super::recurrence::compute_recurrence_end_at(r, s))
            .map(format_timestamp_ms);

        let start_at_str = valid.start_at.map(format_timestamp_ms);
        let end_at_str = valid.end_at.map(format_timestamp_ms);
        let sort_at_str = format_timestamp_ms(valid.sort_at);

        sqlx::query(
            "INSERT INTO calendar_events \
                (id, org_id, organizer_id, layer, team_id, kind, show_as, visibility, title, \
                 description, location, color, room_id, conference, agenda_doc_id, is_all_day, \
                 start_local, time_zone, duration_minutes, start_at, end_at, start_on, end_on, \
                 sort_at, rrule, recurrence_end_at, reminder_minutes) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, \
                     $17::timestamp, $18, $19, $20::timestamptz, $21::timestamptz, $22::date, \
                     $23::date, $24::timestamptz, $25, $26::timestamptz, $27)",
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
        .bind(&rrule_canonical)
        .bind(&recurrence_end_at)
        .bind(valid.reminder_minutes)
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

        if let Some((rule, start)) = parsed_rule {
            let wanted =
                super::recurrence::holds::wanted_holds_for_series(id, rule, start, valid.room_id);
            if let Some(conflict_room) =
                super::recurrence::holds::insert_holds(&mut tx, caller.org_id, &wanted).await?
            {
                tx.rollback().await?;
                self.record_room_conflict(caller, conflict_room, "create")
                    .await?;
                return Err(CalendarError::RoomBookingConflict);
            }
        } else if let (Some(room_id), Some(start), Some(end)) = (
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

        crate::reminders::recompute_event_reminder(&mut tx, caller.org_id, id).await?;

        let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
        let event = load_event_by_id(&mut tx, caller.org_id, id, &caller_tz)
            .await?
            .ok_or(ContactsError::NotFound)?;

        let result = match &self.commit_seam {
            Some(seam) => seam(tx).await,
            None => tx.commit().await,
        };
        result.map_err(commit_failed)?;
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
    /// layer events where the caller is neither organizer nor attendee. With
    /// `include_cancelled`, cancelled rows the caller organizes or attends are listed too,
    /// minus the caller's own removals.
    pub async fn list(
        &self,
        caller: &Caller,
        query: ListEventsQuery,
    ) -> Result<Page<CalendarEvent>, CalendarError> {
        let mut conn = self.pool.acquire().await?;
        let caller_tz = load_caller_tz(&mut conn, caller.org_id, caller.user_id).await?;
        super::recurrence::window::list_events_with_recurrence(
            &mut conn, caller, &query, &caller_tz,
        )
        .await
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
        with_tx_retry(|| self.update_once(caller, event_id, &patch)).await
    }

    async fn update_once(
        &self,
        caller: &Caller,
        event_id: Uuid,
        patch: &UpdateEvent,
    ) -> Result<CalendarEvent, CalendarError> {
        super::recurrence::edit::update_once(self, caller, event_id, patch).await
    }

    /// Cancels an event or a scoped part of a recurring series (organizer only). Idempotent.
    pub async fn cancel_scoped(
        &self,
        caller: &Caller,
        event_id: Uuid,
        target: EditTarget,
    ) -> Result<(), CalendarError> {
        with_tx_retry(|| {
            super::recurrence::cancel::cancel_scoped_once(self, caller, event_id, &target)
        })
        .await
    }

    /// Cancels an event (organizer only). Idempotent; deletes room bookings and writes one audit
    /// row on first cancel.
    pub async fn cancel(&self, caller: &Caller, event_id: Uuid) -> Result<(), CalendarError> {
        self.cancel_scoped(caller, event_id, EditTarget::default())
            .await
    }

    /// Removes a cancelled event from the caller's own calendar. Idempotent. The caller must
    /// organize or attend the addressed row (or its master); strangers get 404 and a live event
    /// gets 409. An exception of a cancelled series stores the removal on the master, so every
    /// occurrence of the series is hidden for the caller; any other row stores it on itself.
    pub async fn remove_from_calendar(
        &self,
        caller: &Caller,
        event_id: Uuid,
    ) -> Result<(), CalendarError> {
        with_tx_retry(|| self.remove_from_calendar_once(caller, event_id)).await
    }

    async fn remove_from_calendar_once(
        &self,
        caller: &Caller,
        event_id: Uuid,
    ) -> Result<(), CalendarError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        // Peek only to learn the master, then lock the master and the addressed row in
        // that order (the order cancel uses) in this transaction. A concurrent delete of
        // either waits for us, or has already happened and the locked read finds nothing
        // and returns 404 below, instead of failing the removal insert on its foreign key.
        let Some(peek) = fetch_event_row(&mut tx, caller.org_id, event_id, false).await? else {
            return Err(ContactsError::NotFound.into());
        };
        let master_id = peek.series_id.unwrap_or(peek.id);
        let Some(master) = fetch_event_row(&mut tx, caller.org_id, master_id, true).await? else {
            return Err(ContactsError::NotFound.into());
        };
        let row = if master_id == peek.id {
            master.clone()
        } else {
            match fetch_event_row(&mut tx, caller.org_id, event_id, true).await? {
                Some(row) => row,
                None => return Err(ContactsError::NotFound.into()),
            }
        };

        let is_organizer =
            caller.user_id == row.organizer_id || caller.user_id == master.organizer_id;
        let is_attendee: bool = sqlx::query_scalar(
            "SELECT EXISTS ( \
                 SELECT 1 FROM calendar_event_attendees \
                 WHERE org_id = $1 AND event_id = ANY($2) AND user_id = $3 \
             )",
        )
        .bind(caller.org_id)
        .bind([row.id, master.id])
        .bind(caller.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !is_organizer && !is_attendee {
            return Err(ContactsError::NotFound.into());
        }
        if row.cancelled_at.is_none() && master.cancelled_at.is_none() {
            return Err(ContactsError::Conflict("Event is not cancelled.").into());
        }

        let target_id = if row.series_id.is_some() && master.cancelled_at.is_some() {
            master.id
        } else {
            row.id
        };
        sqlx::query(
            "INSERT INTO calendar_event_removals (id, org_id, event_id, user_id) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (event_id, user_id) DO NOTHING",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(target_id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await.map_err(commit_failed)?;
        Ok(())
    }

    /// The guest rules with no I/O, shared by create and edit. `Room` also writes a blocked
    /// audit row, recorded by the caller once it holds no transaction or lock; `Denied` writes
    /// none.
    pub(super) fn check_guest_event_rules(
        &self,
        caller: &Caller,
        valid: &ValidatedEvent,
    ) -> Result<(), GuestEventBlock> {
        if !caller.is_guest() {
            return Ok(());
        }
        if valid.room_id.is_some() || valid.layer == "rooms" {
            return Err(GuestEventBlock::Room(valid.room_id));
        }
        if valid.layer == "team" || valid.team_id.is_some() || !valid.attendee_ids.is_empty() {
            return Err(GuestEventBlock::Denied);
        }
        Ok(())
    }

    /// The booking part of a guest edit, judged before validation: a requested room other
    /// than the stored one (a malformed id names no room, as on the raw guard), or a move
    /// onto the `rooms` layer, is a blocked booking even when another field would fail
    /// validation. Repeating the stored room, removing it, or staying on `rooms` passes.
    pub(super) fn check_guest_room_booking_before_validation(
        &self,
        caller: &Caller,
        patch: &UpdateEvent,
        existing: &ExistingEventValues,
    ) -> Result<(), GuestEventBlock> {
        if !caller.is_guest() {
            return Ok(());
        }
        let requested_room = patch
            .room_id
            .as_ref()
            .and_then(|raw| raw.as_ref())
            .map(|raw| Uuid::parse_str(raw).ok().filter(|id| !id.is_nil()));
        if let Some(requested) = requested_room
            && (requested.is_none() || requested != existing.room_id)
        {
            return Err(GuestEventBlock::Room(requested));
        }
        if patch
            .layer
            .as_ref()
            .and_then(|layer| layer.as_ref())
            .map(String::as_str)
            == Some("rooms")
            && existing.layer != "rooms"
        {
            return Err(GuestEventBlock::Room(
                requested_room.flatten().or(existing.room_id),
            ));
        }
        Ok(())
    }

    /// The remaining guest rules on an edit, after validation, against the values the
    /// booking already had. Values that stay as they are never refuse, whether the patch
    /// omits or repeats them: a guest may keep the room, layer, team and attendees, or
    /// remove the room, team or attendees (the room refusals themselves run before
    /// validation, above). Moving onto the `team` layer, adding or changing the team, or
    /// adding an attendee who was not there is refused with no audit row; widening a private
    /// team event to `default` visibility is the same refusal, while narrowing to `private`
    /// stays allowed. `existing` is the addressed row's own values (an
    /// occurrence shifted to its own start where the edit addresses one occurrence). Paths
    /// that rebuild the holds also refuse a rebuilt slot the series did not hold before, so
    /// a time move needs no check here: renaming the zone at the same instant books nothing
    /// new and passes, while shortening a series books nothing new either.
    pub(super) fn check_guest_event_rules_for_edit(
        &self,
        caller: &Caller,
        valid: &ValidatedEvent,
        existing: &ExistingEventValues,
    ) -> Result<(), GuestEventBlock> {
        if !caller.is_guest() {
            return Ok(());
        }
        if valid.layer == "team" && existing.layer != "team" {
            return Err(GuestEventBlock::Denied);
        }
        if valid.team_id.is_some() && valid.team_id != existing.team_id {
            return Err(GuestEventBlock::Denied);
        }
        if valid.layer == "team"
            && valid.visibility == "default"
            && existing.visibility != "default"
        {
            return Err(GuestEventBlock::Denied);
        }
        // Validation already strips the organizer from `attendee_ids`.
        if valid
            .attendee_ids
            .iter()
            .any(|id| !existing.attendee_ids.contains(id))
        {
            return Err(GuestEventBlock::Denied);
        }
        Ok(())
    }

    /// Writes the blocked audit row for a guest room booking in its own transaction. Callers
    /// must hold no transaction or lock, or they would need a second pool connection.
    pub(super) async fn record_guest_room_blocked(
        &self,
        caller: &Caller,
        room_id: Option<Uuid>,
        operation: &str,
    ) -> Result<(), ContactsError> {
        crate::rooms::RoomService::new(self.pool.clone())
            .record_guest_blocked(caller, room_id, operation)
            .await
    }

    pub(super) async fn enforce_guest_event_rules(
        &self,
        caller: &Caller,
        valid: &ValidatedEvent,
        operation: &str,
    ) -> Result<(), CalendarError> {
        match self.check_guest_event_rules(caller, valid) {
            Ok(()) => Ok(()),
            Err(GuestEventBlock::Denied) => Err(ContactsError::PermissionDenied.into()),
            Err(GuestEventBlock::Room(room_id)) => {
                self.record_guest_room_blocked(caller, room_id, operation)
                    .await?;
                Err(ContactsError::PermissionDenied.into())
            }
        }
    }

    pub(super) async fn record_room_conflict(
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
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        achilles_audit::record(&mut tx, &event).await?;
        // As on main this failure replaces the room-conflict answer (callers `await?`
        // it); an ambiguous commit must still stop the retry loop from running the
        // whole save again and writing a second audit row.
        tx.commit()
            .await
            .map_err(|err| ContactsError::CommitUnknown(err.to_string()))?;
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
    use crate::events::store::encode_event_cursor;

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
