//! "Add Achilles Meeting" for one occurrence (`POST /v1/calendar/events/{masterId}/conference/occurrence`):
//! the meeting is provisioned first with the exception row's id chosen up front, then one transaction
//! inserts or updates that row under the master and exception locks, exactly as a `this` edit carries
//! the occurrence's attendees, RSVPs and room hold over. When the series already has a meeting the
//! occurrence simply gets that link back and nothing is provisioned. A lost race adopts the winner's
//! row and settles the meeting this call made against it: synced when the row holds that meeting,
//! cancelled otherwise.

use achilles_contacts::{Caller, ContactsError};
use achilles_core::meetings::ProvisionConferenceRequest;
use jiff::Timestamp;
use serde_json::{Value, json};
use uuid::Uuid;

use super::conference::achilles_meeting_id;
use super::error::CalendarError;
use super::meeting_notice::{
    PendingNotice, cancel_not_stored_notice, deliver_not_stored, insert_pending_notices,
    meeting_is_open, try_pending_notices,
};
use super::recurrence::edit::single_wanted_hold;
use super::recurrence::edit_master::{find_occurrence_by_key, shifted_occurrence_view};
use super::recurrence::holds::{
    RoomHold, compute_hold_diff, delete_holds, fetch_series_holds, insert_holds,
    lock_rooms_for_diff,
};
use super::recurrence::{
    existing_values_from_row, fetch_series_exceptions, fetch_series_exceptions_for_update,
    parse_row_instance_key, parse_row_rule, series_start_from_row,
    shift_existing_values_to_occurrence,
};
use super::retry::{commit_failed, is_retryable_tx_error, with_tx_retry};
use super::rrule::Occurrence;
use super::series_meetings::{MeetingSync, compare, read_family, sync_meeting_after_commit};
use super::service::EventService;
use super::store::{
    EventRow, fetch_event_attendees, fetch_event_row, is_team_member, load_caller_tz,
    load_event_by_id,
};
use super::time::parse_rfc3339_instant;
use super::types::{CalendarEvent, EventAttendee, UpdateEvent};
use super::validate::validate_patch_event_for_exception;
use super::visibility::{EventAccess, event_access};

/// What the lock-free first read learned about the addressed occurrence.
struct OccurrenceRead {
    instance_ts: Timestamp,
    occ: Occurrence,
    exception: Option<EventRow>,
    /// The occurrence row's title (the master's for a virtual occurrence).
    title: String,
    /// The occurrence row's attendees without the organizer, sorted.
    roster: Vec<Uuid>,
    organizer_id: Uuid,
    master_has_achilles: bool,
}

enum Phase0 {
    /// The occurrence already carries an Achilles link: answer with it, make nothing.
    Adopt(CalendarEvent),
    Work(OccurrenceRead),
}

enum StoreOutcome {
    Stored(StoredOutcome),
    Adopted(CalendarEvent),
}

struct StoredOutcome {
    event: CalendarEvent,
    /// The notices inserted in the store transaction (the derived follow-ups
    /// plus this store's own), to try once after the commit.
    notices: Vec<PendingNotice>,
    /// The meeting the stored link names: this call's own provisioned meeting, or
    /// the series meeting that won under the lock.
    target_meeting_id: Uuid,
}

/// A store failure that is not an error response: either the master lost its Achilles
/// link between the first read and the locked re-read, so the next pass provisions an
/// own meeting instead, or a racing `this` edit stored the occurrence under a row id
/// other than the one the caller provisioned for, so the next pass provisions for the
/// stored row.
enum StoreError {
    Cal(CalendarError),
    Restart,
    /// The meeting this request provisioned failed the store guard: roll back,
    /// deliver nothing for it, and provision again.
    GuardFailed,
}

impl From<CalendarError> for StoreError {
    fn from(err: CalendarError) -> Self {
        Self::Cal(err)
    }
}

impl From<ContactsError> for StoreError {
    fn from(err: ContactsError) -> Self {
        Self::Cal(err.into())
    }
}

impl From<sqlx::Error> for StoreError {
    fn from(err: sqlx::Error) -> Self {
        Self::Cal(err.into())
    }
}

enum OccWriteError {
    Cal(CalendarError),
    RoomConflict(Uuid),
}

impl From<CalendarError> for OccWriteError {
    fn from(err: CalendarError) -> Self {
        Self::Cal(err)
    }
}

impl From<ContactsError> for OccWriteError {
    fn from(err: ContactsError) -> Self {
        Self::Cal(err.into())
    }
}

impl From<sqlx::Error> for OccWriteError {
    fn from(err: sqlx::Error) -> Self {
        Self::Cal(err.into())
    }
}

fn sorted_roster(attendees: &[EventAttendee], organizer_id: Uuid) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> = attendees
        .iter()
        .filter(|a| a.user_id != organizer_id)
        .map(|a| a.user_id)
        .collect();
    ids.sort();
    ids
}

fn ooo_occurrence_err() -> CalendarError {
    ContactsError::field(
        "/instanceStart",
        "invalid",
        "An out-of-office occurrence cannot have a meeting.",
    )
    .into()
}

fn cancelled_occurrence_err() -> CalendarError {
    ContactsError::Conflict("Cancelled occurrences cannot attach an Achilles meeting.").into()
}

impl EventService {
    /// Turns the Achilles meeting on for one occurrence of a series: its own meeting when
    /// the series has none, or the series' link back when it has one.
    pub async fn add_occurrence_conference(
        &self,
        caller: &Caller,
        master_id: Uuid,
        instance_start: Option<&str>,
    ) -> Result<CalendarEvent, CalendarError> {
        // The occurrence row id is chosen once per request, outside every retry: the
        // provisioner deduplicates its meeting (and cleanup job) by this id, so a
        // rerun after a failed store reuses the one meeting instead of making another.
        let occurrence_id = Uuid::now_v7();
        with_tx_retry(|| self.add_occurrence_once(caller, master_id, instance_start, occurrence_id))
            .await
    }
}

/// The lock-free first read: access, shape and occurrence validation, and the
/// already-linked answer. Everything it decides is re-validated under the locks in
/// [`store_occurrence_link`].
async fn phase0_read(
    svc: &EventService,
    caller: &Caller,
    master_id: Uuid,
    instance_start: Option<&str>,
) -> Result<Phase0, CalendarError> {
    let mut conn = svc.pool.acquire().await?;
    let Some(row) = fetch_event_row(&mut conn, caller.org_id, master_id, false).await? else {
        return Err(ContactsError::NotFound.into());
    };
    let master_attendees = fetch_event_attendees(&mut conn, master_id).await?;
    let is_attendee = master_attendees.iter().any(|a| a.user_id == caller.user_id);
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
    if row.organizer_id != caller.user_id {
        return Err(ContactsError::PermissionDenied.into());
    }
    if row.series_id.is_some() || row.rrule.is_none() {
        return Err(ContactsError::field(
            "eventId",
            "invalid",
            "Cannot attach an Achilles meeting to this event.",
        )
        .into());
    }
    if row.cancelled_at.is_some() {
        return Err(
            ContactsError::Conflict("Cancelled events cannot attach an Achilles meeting.").into(),
        );
    }

    let raw = instance_start.ok_or_else(|| {
        CalendarError::Contacts(ContactsError::field(
            "/instanceStart",
            "required",
            "instanceStart is required.",
        ))
    })?;
    let instance_ts = parse_rfc3339_instant(raw)
        .map_err(|msg| ContactsError::field("/instanceStart", "invalid_format", msg))?;
    let master_start = series_start_from_row(&row)?;
    let rule = parse_row_rule(&row, &master_start)?;
    let Some(occ) = find_occurrence_by_key(&rule, &master_start, instance_ts, row.is_all_day)
    else {
        return Err(ContactsError::field(
            "/instanceStart",
            "not_an_occurrence",
            "instanceStart is not an occurrence of this series.",
        )
        .into());
    };

    let exceptions = fetch_series_exceptions(&mut conn, caller.org_id, master_id).await?;
    let found = exceptions
        .into_iter()
        .find(|e| parse_row_instance_key(e).ok().flatten() == Some(instance_ts));

    let (title, roster) = match &found {
        Some(ex) => {
            if ex.cancelled_at.is_some() {
                return Err(cancelled_occurrence_err());
            }
            if ex.kind == "ooo" {
                return Err(ooo_occurrence_err());
            }
            if achilles_meeting_id(ex.conference.as_ref()).is_some() {
                let caller_tz = load_caller_tz(&mut conn, caller.org_id, caller.user_id).await?;
                let ev = load_event_by_id(&mut conn, caller.org_id, ex.id, &caller_tz)
                    .await?
                    .ok_or(ContactsError::NotFound)?;
                return Ok(Phase0::Adopt(ev));
            }
            let attendees = fetch_event_attendees(&mut conn, ex.id).await?;
            (ex.title.clone(), sorted_roster(&attendees, ex.organizer_id))
        }
        None => {
            if row.kind == "ooo" {
                return Err(ooo_occurrence_err());
            }
            // A virtual occurrence under a linked series already shows the series
            // link: answer with that view and write nothing.
            if achilles_meeting_id(row.conference.as_ref()).is_some() {
                let caller_tz = load_caller_tz(&mut conn, caller.org_id, caller.user_id).await?;
                let ev = shifted_occurrence_view(
                    &row,
                    &master_attendees,
                    &occ,
                    instance_ts,
                    &caller_tz,
                )?;
                return Ok(Phase0::Adopt(ev));
            }
            (
                row.title.clone(),
                sorted_roster(&master_attendees, row.organizer_id),
            )
        }
    };

    Ok(Phase0::Work(OccurrenceRead {
        instance_ts,
        occ,
        exception: found,
        title,
        roster,
        organizer_id: row.organizer_id,
        master_has_achilles: achilles_meeting_id(row.conference.as_ref()).is_some(),
    }))
}

/// Stores `target` on the exception row for the occurrence. A stored row only
/// gets its conference column set; a virtual occurrence becomes a stored row as
/// a `this` edit creates it, with the master's values shifted to the occurrence
/// and its effective RSVPs, proposals and room hold carried over.
#[allow(clippy::too_many_arguments, reason = "internal helper")]
async fn write_exception_conference(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    found: Option<&EventRow>,
    occ: &Occurrence,
    instance_ts: Timestamp,
    exception_id: Uuid,
    target: &Value,
) -> Result<Uuid, OccWriteError> {
    if let Some(ex) = found {
        sqlx::query(
            "UPDATE calendar_events SET conference = $3, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(ex.id)
        .bind(target)
        .execute(&mut **tx)
        .await?;
        return Ok(ex.id);
    }

    let master_attendees = fetch_event_attendees(&mut *tx, master.id).await?;
    let non_org: Vec<Uuid> = master_attendees
        .iter()
        .filter(|a| a.user_id != master.organizer_id)
        .map(|a| a.user_id)
        .collect();
    let values = existing_values_from_row(master, non_org);
    let shifted = shift_existing_values_to_occurrence(&values, occ);
    let mut valid = validate_patch_event_for_exception(
        caller.user_id,
        &shifted,
        &UpdateEvent::default(),
        master.conference.as_ref(),
    )?;
    valid.conference = Some(target.clone());

    let mut all_ids = vec![master.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    let current_holds = fetch_series_holds(&mut *tx, caller.org_id, &all_ids).await?;
    let mut wanted_holds: Vec<RoomHold> = current_holds
        .iter()
        .filter(|h| !(h.event_id == master.id && h.instance_key == Some(instance_ts)))
        .cloned()
        .collect();
    wanted_holds.extend(single_wanted_hold(exception_id, Some(instance_ts), &valid));
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    lock_rooms_for_diff(&mut *tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut *tx, caller.org_id, &diff.to_delete).await?;

    super::recurrence::exception_insert::insert_exception_row(
        &mut *tx,
        caller.org_id,
        master,
        exception_id,
        &valid,
        occ,
        instance_ts,
    )
    .await?;

    if let Some(conflict_room) = insert_holds(&mut *tx, caller.org_id, &diff.to_insert).await? {
        return Err(OccWriteError::RoomConflict(conflict_room));
    }
    Ok(exception_id)
}

impl EventService {
    /// One locked transaction: recheck the caller, lock the master then the exceptions,
    /// re-validate, store the link on the occurrence row, audit and commit. `own` is the
    /// provisioned own link when this call provisioned one; the master's current Achilles
    /// link always wins over it under the lock.
    #[allow(clippy::too_many_arguments, reason = "internal helper")]
    async fn store_occurrence_link(
        &self,
        caller: &Caller,
        read: &OccurrenceRead,
        master_id: Uuid,
        exception_id: Uuid,
        own: Option<(&Value, Uuid)>,
    ) -> Result<StoreOutcome, StoreError> {
        let mut tx = achilles_db::begin_request(&self.pool).await?;
        caller.recheck(&mut tx).await?;

        let Some(master) = fetch_event_row(&mut tx, caller.org_id, master_id, true).await? else {
            tx.rollback().await.ok();
            return Err(ContactsError::NotFound.into());
        };
        let exceptions =
            fetch_series_exceptions_for_update(&mut tx, caller.org_id, master_id).await?;
        let before = read_family(&mut tx, caller.org_id, master_id).await?;

        if master.cancelled_at.is_some() {
            tx.rollback().await.ok();
            return Err(ContactsError::Conflict(
                "Cancelled events cannot attach an Achilles meeting.",
            )
            .into());
        }
        let found = exceptions
            .iter()
            .find(|e| parse_row_instance_key(e).ok().flatten() == Some(read.instance_ts));
        let mut locked_occ: Option<Occurrence> = None;
        if let Some(ex) = found {
            if ex.cancelled_at.is_some() {
                tx.rollback().await.ok();
                return Err(cancelled_occurrence_err().into());
            }
            if ex.kind == "ooo" {
                tx.rollback().await.ok();
                return Err(ooo_occurrence_err().into());
            }
            if achilles_meeting_id(ex.conference.as_ref()).is_some() {
                let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
                let ev = load_event_by_id(&mut tx, caller.org_id, ex.id, &caller_tz)
                    .await?
                    .ok_or(ContactsError::NotFound)?;
                tx.commit().await.map_err(commit_failed)?;
                return Ok(StoreOutcome::Adopted(ev));
            }
        } else {
            if master.kind == "ooo" {
                tx.rollback().await.ok();
                return Err(ooo_occurrence_err().into());
            }
            let master_start = series_start_from_row(&master)?;
            let rule = parse_row_rule(&master, &master_start)?;
            let Some(occ) =
                find_occurrence_by_key(&rule, &master_start, read.instance_ts, master.is_all_day)
            else {
                tx.rollback().await.ok();
                return Err(ContactsError::field(
                    "/instanceStart",
                    "not_an_occurrence",
                    "instanceStart is not an occurrence of this series.",
                )
                .into());
            };
            locked_occ = Some(occ);
        }

        let master_link = master
            .conference
            .clone()
            .filter(|v| achilles_meeting_id(Some(v)).is_some());
        // A virtual occurrence under a linked series stays virtual under the lock
        // too: answer with the view it already shows and write nothing. A caller
        // that provisioned an own meeting cancels it on this path.
        if found.is_none() && master_link.is_some() {
            let occ = locked_occ.ok_or(ContactsError::NotFound)?;
            let master_attendees = fetch_event_attendees(&mut tx, master.id).await?;
            let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
            let ev = shifted_occurrence_view(
                &master,
                &master_attendees,
                &occ,
                read.instance_ts,
                &caller_tz,
            )?;
            tx.commit().await.map_err(commit_failed)?;
            return Ok(StoreOutcome::Adopted(ev));
        }
        let (target, target_meeting_id, is_own) = match (&master_link, own) {
            (Some(link_value), _) => {
                let meeting_id =
                    achilles_meeting_id(Some(link_value)).ok_or(ContactsError::NotFound)?;
                (link_value.clone(), meeting_id, false)
            }
            (None, Some((own_value, meeting_id))) => (own_value.clone(), meeting_id, true),
            (None, None) => {
                tx.rollback().await.ok();
                return Err(StoreError::Restart);
            }
        };
        // The caller provisioned for row `exception_id`; when a racing `this` edit stored
        // the occurrence under another row id, the link would name a row that does not
        // exist, so restart and provision for the stored row instead.
        if is_own && found.is_some_and(|ex| ex.id != exception_id) {
            tx.rollback().await.ok();
            return Err(StoreError::Restart);
        }
        // Store guard, only for a link this request provisioned: a meeting
        // that is no longer open must not be stored. The master's link copied
        // to an occurrence is never guarded.
        if is_own && !meeting_is_open(self, &mut tx, caller.org_id, target_meeting_id).await? {
            tx.rollback().await.ok();
            return Err(StoreError::GuardFailed);
        }

        // For a virtual occurrence the occurrence computed under the lock is the one
        // stored: an `all` edit may have moved the zone while the provision ran, which
        // leaves `read.occ` stale. For a stored row the value is unused.
        let stored_id = match write_exception_conference(
            &mut tx,
            caller,
            &master,
            &exceptions,
            found,
            locked_occ.as_ref().unwrap_or(&read.occ),
            read.instance_ts,
            exception_id,
            &target,
        )
        .await
        {
            Ok(id) => id,
            Err(OccWriteError::RoomConflict(room)) => {
                tx.rollback().await.ok();
                self.record_room_conflict(caller, room, "update").await?;
                return Err(CalendarError::RoomBookingConflict.into());
            }
            Err(OccWriteError::Cal(err)) => return Err(err.into()),
        };

        caller
            .audit(
                &mut tx,
                "calendar.conference_added",
                "calendar_event",
                stored_id,
                json!({ "meetingId": target_meeting_id.to_string() }),
            )
            .await?;

        crate::reminders::recompute_event_reminder(&mut tx, caller.org_id, master_id).await?;

        let after = read_family(&mut tx, caller.org_id, master_id).await?;
        let own_sync: Option<MeetingSync> = if is_own {
            after
                .meeting_details(target_meeting_id)
                .and_then(|(organizer_id, title, roster)| {
                    if title != read.title || roster != read.roster {
                        Some(MeetingSync {
                            meeting_id: target_meeting_id,
                            master_id,
                            owner_event_id: stored_id,
                            organizer_id,
                            title,
                            attendee_ids: roster,
                        })
                    } else {
                        None
                    }
                })
        } else {
            None
        };
        let caller_tz = load_caller_tz(&mut tx, caller.org_id, caller.user_id).await?;
        let ev = load_event_by_id(&mut tx, caller.org_id, stored_id, &caller_tz)
            .await?
            .ok_or(ContactsError::NotFound)?;
        // The store's own notice rides in this transaction after the store,
        // with the pending NotStored cancellation of the stored meeting.
        let mut notices = compare(&before, &after).notices;
        notices.push(PendingNotice::none(target_meeting_id, own_sync));
        insert_pending_notices(&mut tx, caller.org_id, &notices).await?;
        cancel_not_stored_notice(&mut tx, caller.org_id, target_meeting_id).await?;
        tx.commit().await.map_err(commit_failed)?;
        Ok(StoreOutcome::Stored(StoredOutcome {
            event: ev,
            notices,
            target_meeting_id,
        }))
    }

    /// Settles the meeting this call provisioned against the row it chose: syncs it
    /// when that row now holds it, because this call's provision may have written a
    /// stale roster or title on it, and cancels it otherwise. A failed lookup logs
    /// and leaves the meeting alone rather than cancelling one another call stored.
    async fn settle_provisioned_meeting(
        &self,
        org_id: Uuid,
        master_id: Uuid,
        chosen_id: Uuid,
        meeting_id: Uuid,
    ) {
        let held = {
            let mut conn = match self.pool.acquire().await {
                Ok(conn) => conn,
                Err(err) => {
                    tracing::error!(
                        meeting_id = %meeting_id,
                        event_id = %chosen_id,
                        error = %err,
                        "calendar conference provision lookup failed"
                    );
                    return;
                }
            };
            match fetch_event_row(&mut conn, org_id, chosen_id, false).await {
                Ok(row) => row
                    .filter(|row| achilles_meeting_id(row.conference.as_ref()) == Some(meeting_id)),
                Err(err) => {
                    tracing::error!(
                        meeting_id = %meeting_id,
                        event_id = %chosen_id,
                        error = %err,
                        "calendar conference provision lookup failed"
                    );
                    return;
                }
            }
        };
        match held {
            Some(row) => {
                sync_meeting_after_commit(
                    self,
                    org_id,
                    &MeetingSync {
                        meeting_id,
                        master_id,
                        owner_event_id: chosen_id,
                        organizer_id: row.organizer_id,
                        title: row.title,
                        attendee_ids: Vec::new(),
                    },
                )
                .await
                .map_err(|err| {
                    tracing::error!(
                        meeting_id = %meeting_id,
                        event_id = %chosen_id,
                        error = %err,
                        "calendar conference roster sync failed"
                    );
                })
                .ok();
            }
            None => deliver_not_stored(self, org_id, meeting_id).await,
        }
        self.wake_outbox();
    }
}

impl EventService {
    async fn add_occurrence_once(
        &self,
        caller: &Caller,
        master_id: Uuid,
        instance_start: Option<&str>,
        occurrence_id: Uuid,
    ) -> Result<CalendarEvent, CalendarError> {
        // The loop repeats when the locked re-read learned what the first read could not
        // see: the master lost its Achilles link, so the next pass provisions instead, or
        // a racing `this` edit stored the occurrence under a different row id, so the
        // next pass reads again and provisions for the stored row.
        for attempt in 0..3 {
            let read = match phase0_read(self, caller, master_id, instance_start).await? {
                Phase0::Adopt(ev) => return Ok(ev),
                Phase0::Work(read) => read,
            };
            // A stored exception keeps its row id (a racing edit may have stored it
            // under another id than this request chose); a new row uses the id chosen
            // once per request, in every retry pass.
            let chosen_id = read.exception.as_ref().map_or(occurrence_id, |e| e.id);

            if read.master_has_achilles {
                match self
                    .store_occurrence_link(caller, &read, master_id, chosen_id, None)
                    .await
                {
                    Ok(StoreOutcome::Stored(stored)) => {
                        try_pending_notices(self, caller.org_id, &stored.notices).await;
                        self.wake_outbox();
                        return Ok(stored.event);
                    }
                    Ok(StoreOutcome::Adopted(ev)) => return Ok(ev),
                    Err(StoreError::Restart) if attempt < 2 => continue,
                    Err(StoreError::Restart) => {
                        return Err(ContactsError::Conflict(
                            "Event conference was modified concurrently.",
                        )
                        .into());
                    }
                    Err(StoreError::Cal(err)) => return Err(err),
                    // No own meeting was provisioned on this path, so the guard never fires.
                    Err(StoreError::GuardFailed) => {
                        return Err(ContactsError::Conflict(
                            "Event conference was modified concurrently.",
                        )
                        .into());
                    }
                }
            }

            let link = self
                .conference
                .provision(ProvisionConferenceRequest {
                    org_id: caller.org_id,
                    host_user_id: read.organizer_id,
                    calendar_event_id: chosen_id,
                    title: read.title.clone(),
                    attendee_user_ids: read.roster.clone(),
                })
                .await?;
            let own_value = json!({
                "provider": "achilles",
                "meetingId": link.meeting_id.to_string(),
                "joinUrl": link.join_url,
                "occurrenceEventId": chosen_id.to_string(),
            });
            match self
                .store_occurrence_link(
                    caller,
                    &read,
                    master_id,
                    chosen_id,
                    Some((&own_value, link.meeting_id)),
                )
                .await
            {
                Ok(StoreOutcome::Stored(stored)) => {
                    // The master's link won under the lock: settle the meeting this
                    // call provisioned against the stored row instead of leaving
                    // it open beside the series meeting.
                    if stored.target_meeting_id != link.meeting_id {
                        self.settle_provisioned_meeting(
                            caller.org_id,
                            master_id,
                            chosen_id,
                            link.meeting_id,
                        )
                        .await;
                    }
                    try_pending_notices(self, caller.org_id, &stored.notices).await;
                    self.wake_outbox();
                    return Ok(stored.event);
                }
                Ok(StoreOutcome::Adopted(ev)) => {
                    self.settle_provisioned_meeting(
                        caller.org_id,
                        master_id,
                        chosen_id,
                        link.meeting_id,
                    )
                    .await;
                    return Ok(ev);
                }
                Err(StoreError::GuardFailed) if attempt < 2 => continue,
                Err(StoreError::GuardFailed) => {
                    return Err(ContactsError::Conflict(
                        "Event conference was modified concurrently.",
                    )
                    .into());
                }
                Err(StoreError::Restart) if attempt < 2 => {
                    // The occurrence was stored under another row id: settle what
                    // this call provisioned, then provision again for the stored row.
                    self.settle_provisioned_meeting(
                        caller.org_id,
                        master_id,
                        chosen_id,
                        link.meeting_id,
                    )
                    .await;
                    continue;
                }
                Err(err) => {
                    let cal: CalendarError = match err {
                        StoreError::Cal(cal) => cal,
                        StoreError::Restart | StoreError::GuardFailed => {
                            ContactsError::Conflict("Event conference was modified concurrently.")
                                .into()
                        }
                    };
                    // A retryable store failure reruns this whole operation: leave
                    // the provisioned meeting for the rerun to reuse (same chosen
                    // id, deduplicated by the provisioner). Settling it here would
                    // end it as not-stored and the rerun would provision a second.
                    if !is_retryable_tx_error(&cal) {
                        self.settle_provisioned_meeting(
                            caller.org_id,
                            master_id,
                            chosen_id,
                            link.meeting_id,
                        )
                        .await;
                    }
                    return Err(cal);
                }
            }
        }
        Err(ContactsError::Conflict("Event conference was modified concurrently.").into())
    }
}
