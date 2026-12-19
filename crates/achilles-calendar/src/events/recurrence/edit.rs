//! Scoped `PATCH /v1/calendar/events/{id}` for single events, masters, and exceptions.

use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::FieldError;
use jiff::Timestamp;
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::super::conference::{PostCommitConference, run_post_commit_conference};
use super::super::conference_link::strip_achilles_conference_for_ooo;
use super::super::error::CalendarError;
use super::super::meeting_notice::insert_pending_notices;
use super::super::retry::commit_failed;
use super::super::rrule::{index_of_instance_key, parse_rule};
use super::super::series_meetings;
use super::super::service::{EventService, GuestEventBlock};
use super::super::store::{
    EventRow, clear_attendee_proposals, ensure_attendees_exist, ensure_team_access,
    fetch_event_attendees, fetch_event_row, is_no_op, is_team_member, load_caller_tz,
    load_event_by_id, row_to_domain, sync_attendees,
};
use super::super::time::{format_timestamp_ms, parse_rfc3339_instant};
use super::super::types::{CalendarEvent, EventAttendee, UpdateEvent};
use super::super::validate::{
    ValidatedEvent, validate_patch_event, validate_patch_event_for_exception,
};
use super::super::visibility::{EventAccess, event_access};
use super::edit_master::{
    attendees_differ, find_occurrence_by_key, update_master_all, update_master_following,
    update_master_this,
};
use super::holds::{
    RoomHold, compute_hold_diff, delete_holds, fetch_series_holds, insert_holds,
    lock_rooms_for_diff, wanted_holds_for_series,
};
use super::{
    compute_recurrence_end_at, existing_values_from_row, fetch_addressed_series_id,
    fetch_series_exceptions_for_update, format_opt_ts, parse_row_instance_key, parse_row_rule,
    series_start_from_row, series_start_from_validated,
};

pub(super) enum EditErr {
    Cal(CalendarError),
    ConflictRoom(Uuid),
    GuestRoomBlocked(Option<Uuid>),
    /// A series (`all` or `following`) rebuild would book a released slot again.
    GuestRoomRebooked(Option<Uuid>),
}

impl From<GuestEventBlock> for EditErr {
    fn from(block: GuestEventBlock) -> Self {
        match block {
            GuestEventBlock::Room(room_id) => Self::GuestRoomBlocked(room_id),
            GuestEventBlock::Denied => Self::Cal(ContactsError::PermissionDenied.into()),
        }
    }
}

impl From<CalendarError> for EditErr {
    fn from(err: CalendarError) -> Self {
        Self::Cal(err)
    }
}

impl From<ContactsError> for EditErr {
    fn from(err: ContactsError) -> Self {
        Self::Cal(CalendarError::Contacts(err))
    }
}

impl From<sqlx::Error> for EditErr {
    fn from(err: sqlx::Error) -> Self {
        Self::Cal(CalendarError::from(err))
    }
}

pub(crate) async fn update_once(
    svc: &EventService,
    caller: &Caller,
    event_id: Uuid,
    patch: &UpdateEvent,
) -> Result<CalendarEvent, CalendarError> {
    let mut tx = achilles_db::begin_request(&svc.pool).await?;
    caller.recheck(&mut tx).await?;

    // Lock order: read addressed row without a lock to find master -> lock master -> lock
    // exceptions ORDER BY id -> re-read addressed row.
    let Some(addressed_series_id) =
        fetch_addressed_series_id(&mut tx, caller.org_id, event_id).await?
    else {
        return Err(ContactsError::NotFound.into());
    };
    let master_id = addressed_series_id.unwrap_or(event_id);

    let Some(master_row) = fetch_event_row(&mut tx, caller.org_id, master_id, true).await? else {
        return Err(ContactsError::NotFound.into());
    };
    let exceptions = fetch_series_exceptions_for_update(&mut tx, caller.org_id, master_id).await?;
    // The family's meetings before the write; the after reading below derives the calls.
    let series_before = series_meetings::read_family(&mut tx, caller.org_id, master_id).await?;

    let row = if event_id == master_id {
        master_row.clone()
    } else {
        exceptions
            .iter()
            .find(|e| e.id == event_id)
            .cloned()
            .ok_or(ContactsError::NotFound)?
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
    if row.cancelled_at.is_some() || master_row.cancelled_at.is_some() {
        return Err(ContactsError::Conflict("Cancelled events cannot be edited.").into());
    }

    let result = if row.series_id.is_some() {
        update_exception_in_place(
            svc,
            &mut tx,
            caller,
            &master_row,
            &exceptions,
            &row,
            &attendees,
            patch,
        )
        .await
    } else if row.rrule.is_some() {
        update_master(
            svc,
            &mut tx,
            caller,
            &master_row,
            &exceptions,
            &attendees,
            patch,
        )
        .await
    } else {
        update_single_event(svc, &mut tx, caller, &row, &attendees, patch).await
    };

    match result {
        Ok((ev, follow_up)) => {
            let series_after =
                series_meetings::read_family(&mut tx, caller.org_id, master_id).await?;
            // The in-transaction follow-up only survives as a split provision, which runs
            // after the derived calls; its cancel/sync decisions are subsumed by the diff.
            let provision_split = match follow_up {
                PostCommitConference::ProvisionSplit { new_master_id } => Some(new_master_id),
                _ => None,
            };
            let derived = series_meetings::compare(&series_before, &series_after);
            // The notices are durable rows in this transaction; a rollback
            // leaves none, and the try after the commit cancels each that lands.
            insert_pending_notices(&mut tx, caller.org_id, &derived.notices).await?;
            let follow_up = PostCommitConference::Series {
                follow_up: derived,
                provision_split,
            };
            tx.commit().await.map_err(commit_failed)?;
            run_post_commit_conference(svc, caller, follow_up, ev).await
        }
        Err(EditErr::ConflictRoom(room_id)) => {
            tx.rollback().await?;
            svc.record_room_conflict(caller, room_id, "update").await?;
            Err(CalendarError::RoomBookingConflict)
        }
        Err(EditErr::GuestRoomBlocked(room_id)) => {
            tx.rollback().await?;
            svc.record_guest_room_blocked(caller, room_id, "event_update")
                .await?;
            Err(ContactsError::PermissionDenied.into())
        }
        Err(EditErr::GuestRoomRebooked(room_id)) => {
            tx.rollback().await?;
            svc.record_guest_room_blocked(caller, room_id, "event_update")
                .await?;
            Err(CalendarError::GuestRoomRebooked)
        }
        Err(EditErr::Cal(err)) => Err(err),
    }
}

async fn update_single_event(
    svc: &EventService,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    row: &EventRow,
    attendees: &[EventAttendee],
    patch: &UpdateEvent,
) -> Result<(CalendarEvent, PostCommitConference), EditErr> {
    let mut scope_errs = Vec::new();
    if patch.edit_scope.is_some() {
        scope_errs.push(field_err(
            "/editScope",
            "invalid",
            "editScope is only allowed on recurring events.",
        ));
    }
    if patch.instance_start.is_some() {
        scope_errs.push(field_err(
            "/instanceStart",
            "invalid",
            "instanceStart is only allowed on recurring events.",
        ));
    }
    if !scope_errs.is_empty() {
        return Err(ContactsError::Invalid(scope_errs).into());
    }

    let existing_non_org: Vec<Uuid> = attendees
        .iter()
        .filter(|a| a.user_id != row.organizer_id)
        .map(|a| a.user_id)
        .collect();
    let existing_values = existing_values_from_row(row, existing_non_org.clone());
    svc.check_guest_room_booking_before_validation(caller, patch, &existing_values)?;
    let mut valid = validate_patch_event(caller.user_id, &existing_values, patch)?;
    svc.check_guest_event_rules_for_edit(caller, &valid, &existing_values)?;

    let next_rule = match &patch.rrule {
        None | Some(None) => None,
        Some(Some(raw)) => {
            let start = series_start_from_validated(&valid)?;
            let rule = parse_rule(raw, &start, valid.room_id.is_some())
                .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?;
            Some((rule, start))
        }
    };

    let attendees_changed = attendees_differ(&valid.attendee_ids, &existing_non_org);
    if next_rule.is_none() && is_no_op(row, &valid, attendees_changed) {
        let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
        return Ok((
            row_to_domain(row.clone(), attendees.to_vec(), &caller_tz)?,
            PostCommitConference::None,
        ));
    }

    strip_achilles_conference_for_ooo(&mut valid);
    let follow_up = PostCommitConference::None;

    if let Some(team_id) = valid.team_id
        && (valid.team_id != row.team_id || valid.layer != row.layer)
    {
        ensure_team_access(&mut *tx, caller, team_id).await?;
    }
    if attendees_changed {
        ensure_attendees_exist(&mut *tx, caller.org_id, &valid.attendee_ids).await?;
    }

    let current_holds = fetch_series_holds(&mut *tx, caller.org_id, &[row.id]).await?;
    let (wanted_holds, next_rrule_str, next_rec_end) = match &next_rule {
        Some((rule, start)) => (
            wanted_holds_for_series(row.id, rule, start, valid.room_id),
            Some(rule.canonical()),
            format_opt_ts(compute_recurrence_end_at(rule, start)),
        ),
        None => (single_wanted_hold(row.id, None, &valid), None, None),
    };
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    if caller.is_guest() && diff.books_new_slot() {
        return Err(EditErr::GuestRoomBlocked(valid.room_id));
    }
    lock_rooms_for_diff(&mut *tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut *tx, caller.org_id, &diff.to_delete).await?;

    update_event_row(
        &mut *tx,
        caller.org_id,
        row.id,
        &valid,
        next_rrule_str.as_deref(),
        next_rec_end.as_deref(),
    )
    .await?;

    if timing_changed(row, &valid) {
        clear_attendee_proposals(&mut *tx, caller.org_id, row.id).await?;
    }

    if attendees_changed {
        sync_attendees(
            &mut *tx,
            caller.org_id,
            row.id,
            row.organizer_id,
            &valid.attendee_ids,
        )
        .await?;
    }

    if let Some(conflict_room) = insert_holds(&mut *tx, caller.org_id, &diff.to_insert).await? {
        return Err(EditErr::ConflictRoom(conflict_room));
    }

    caller
        .audit(
            &mut *tx,
            "calendar.event_updated",
            "calendar_event",
            row.id,
            json!({}),
        )
        .await?;

    crate::reminders::recompute_event_reminder(&mut *tx, caller.org_id, row.id).await?;

    let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
    let ev = load_event_by_id(&mut *tx, caller.org_id, row.id, &caller_tz)
        .await?
        .ok_or(ContactsError::NotFound)?;
    Ok((ev, follow_up))
}

#[allow(clippy::too_many_arguments, reason = "internal helper")]
async fn update_exception_in_place(
    svc: &EventService,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    master_row: &EventRow,
    exceptions: &[EventRow],
    row: &EventRow,
    attendees: &[EventAttendee],
    patch: &UpdateEvent,
) -> Result<(CalendarEvent, PostCommitConference), EditErr> {
    let mut errs = Vec::new();
    match patch.edit_scope.as_deref() {
        None | Some("this") => {}
        Some(_) => errs.push(field_err(
            "/editScope",
            "invalid",
            "Exception events only support editScope \"this\".",
        )),
    }
    if patch.instance_start.is_some() {
        errs.push(field_err(
            "/instanceStart",
            "invalid",
            "instanceStart is not allowed when addressing an exception directly.",
        ));
    }
    if patch.rrule.is_some() {
        errs.push(field_err(
            "/rrule",
            "invalid",
            "rrule cannot be set on an exception event.",
        ));
    }
    if patch.reminder_minutes.is_some() {
        errs.push(field_err(
            "/reminderMinutes",
            "invalid",
            "reminderMinutes cannot be set on an exception event.",
        ));
    }
    if !errs.is_empty() {
        return Err(ContactsError::Invalid(errs).into());
    }

    let existing_non_org: Vec<Uuid> = attendees
        .iter()
        .filter(|a| a.user_id != row.organizer_id)
        .map(|a| a.user_id)
        .collect();
    let existing_values = existing_values_from_row(row, existing_non_org.clone());
    svc.check_guest_room_booking_before_validation(caller, patch, &existing_values)?;
    let mut valid = validate_patch_event_for_exception(
        caller.user_id,
        &existing_values,
        patch,
        master_row.conference.as_ref(),
    )?;
    svc.check_guest_event_rules_for_edit(caller, &valid, &existing_values)?;

    // Stripped before the no-op check so an ooo echo of the link changes and audits nothing.
    strip_achilles_conference_for_ooo(&mut valid);
    let attendees_changed = attendees_differ(&valid.attendee_ids, &existing_non_org);
    if is_no_op(row, &valid, attendees_changed) {
        let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
        return Ok((
            row_to_domain(row.clone(), attendees.to_vec(), &caller_tz)?,
            PostCommitConference::None,
        ));
    }

    if let Some(team_id) = valid.team_id
        && (valid.team_id != row.team_id || valid.layer != row.layer)
    {
        ensure_team_access(&mut *tx, caller, team_id).await?;
    }
    if attendees_changed {
        ensure_attendees_exist(&mut *tx, caller.org_id, &valid.attendee_ids).await?;
    }

    let instance_key = parse_row_instance_key(row)?;
    let mut all_ids = vec![master_row.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    let current_holds = fetch_series_holds(&mut *tx, caller.org_id, &all_ids).await?;
    let mut wanted_holds: Vec<RoomHold> = current_holds
        .iter()
        .filter(|h| h.event_id != row.id)
        .cloned()
        .collect();
    wanted_holds.extend(single_wanted_hold(row.id, instance_key, &valid));
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    if caller.is_guest() && diff.books_new_slot() {
        return Err(EditErr::GuestRoomBlocked(valid.room_id));
    }
    lock_rooms_for_diff(&mut *tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut *tx, caller.org_id, &diff.to_delete).await?;

    update_event_row(&mut *tx, caller.org_id, row.id, &valid, None, None).await?;
    if timing_changed(row, &valid) {
        clear_attendee_proposals(&mut *tx, caller.org_id, row.id).await?;
    }
    if attendees_changed {
        sync_attendees(
            &mut *tx,
            caller.org_id,
            row.id,
            row.organizer_id,
            &valid.attendee_ids,
        )
        .await?;
    }

    if let Some(conflict_room) = insert_holds(&mut *tx, caller.org_id, &diff.to_insert).await? {
        return Err(EditErr::ConflictRoom(conflict_room));
    }

    let mut meta = serde_json::Map::new();
    if let Some(scope) = &patch.edit_scope {
        meta.insert("editScope".to_owned(), json!(scope));
    }
    caller
        .audit(
            &mut *tx,
            "calendar.event_updated",
            "calendar_event",
            row.id,
            serde_json::Value::Object(meta),
        )
        .await?;

    crate::reminders::recompute_event_reminder(&mut *tx, caller.org_id, master_row.id).await?;

    let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
    let ev = load_event_by_id(&mut *tx, caller.org_id, row.id, &caller_tz)
        .await?
        .ok_or(ContactsError::NotFound)?;
    Ok((ev, PostCommitConference::None))
}

async fn update_master(
    svc: &EventService,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    master_attendees: &[EventAttendee],
    patch: &UpdateEvent,
) -> Result<(CalendarEvent, PostCommitConference), EditErr> {
    let scope = match patch.edit_scope.as_deref() {
        None => {
            return Err(ContactsError::field(
                "/editScope",
                "required",
                "editScope is required when editing a recurring series.",
            )
            .into());
        }
        Some(s @ ("this" | "following" | "all")) => s,
        Some(_) => {
            return Err(ContactsError::field(
                "/editScope",
                "invalid",
                "Use \"this\", \"following\", or \"all\".",
            )
            .into());
        }
    };

    let mut errs = Vec::new();
    let instance_ts = match scope {
        "all" => {
            if patch.instance_start.is_some() {
                errs.push(field_err(
                    "/instanceStart",
                    "invalid",
                    "instanceStart is not allowed with editScope \"all\".",
                ));
            }
            None
        }
        "this" | "following" => match patch.instance_start.as_deref() {
            None => {
                errs.push(field_err(
                    "/instanceStart",
                    "required",
                    "instanceStart is required with editScope \"this\" or \"following\".",
                ));
                None
            }
            Some(raw) => match parse_rfc3339_instant(raw) {
                Ok(ts) => Some(ts),
                Err(msg) => {
                    errs.push(field_err("/instanceStart", "invalid_format", msg));
                    None
                }
            },
        },
        _ => None,
    };

    if scope == "this" && patch.rrule.is_some() {
        errs.push(field_err(
            "/rrule",
            "invalid",
            "rrule cannot be changed with editScope \"this\".",
        ));
    }
    if scope == "this" && patch.reminder_minutes.is_some() {
        errs.push(field_err(
            "/reminderMinutes",
            "invalid",
            "reminderMinutes cannot be changed with editScope \"this\".",
        ));
    }
    if scope == "following" && matches!(patch.rrule, Some(None)) {
        errs.push(field_err(
            "/rrule",
            "invalid",
            "rrule cannot be cleared with editScope \"following\".",
        ));
    }
    if !errs.is_empty() {
        return Err(ContactsError::Invalid(errs).into());
    }

    let master_start = series_start_from_row(master)?;
    let master_rule = parse_row_rule(master, &master_start)?;

    if scope == "all" {
        return update_master_all(
            svc,
            tx,
            caller,
            master,
            exceptions,
            master_attendees,
            &master_rule,
            &master_start,
            patch,
            json!({ "editScope": "all" }),
        )
        .await;
    }

    let instance_ts = instance_ts.ok_or(ContactsError::Conflict("Missing instanceStart."))?;
    let Some(k) = index_of_instance_key(&master_rule, &master_start, instance_ts) else {
        return Err(ContactsError::field(
            "/instanceStart",
            "not_an_occurrence",
            "instanceStart is not an occurrence of this series.",
        )
        .into());
    };

    let existing_ex = exceptions
        .iter()
        .find(|e| parse_row_instance_key(e).ok().flatten() == Some(instance_ts));
    if existing_ex.is_some_and(|e| e.cancelled_at.is_some()) {
        return Err(ContactsError::Conflict("Cancelled occurrences cannot be edited.").into());
    }

    if scope == "following" && k == 0 {
        return update_master_all(
            svc,
            tx,
            caller,
            master,
            exceptions,
            master_attendees,
            &master_rule,
            &master_start,
            patch,
            json!({
                "editScope": "following",
                "instanceStart": format_timestamp_ms(instance_ts),
            }),
        )
        .await;
    }

    let occ = find_occurrence_by_key(&master_rule, &master_start, instance_ts, master.is_all_day)
        .ok_or(ContactsError::field(
        "/instanceStart",
        "not_an_occurrence",
        "instanceStart is not an occurrence of this series.",
    ))?;

    if scope == "this" {
        return update_master_this(
            svc,
            tx,
            caller,
            master,
            exceptions,
            master_attendees,
            existing_ex,
            &occ,
            instance_ts,
            patch,
        )
        .await;
    }

    update_master_following(
        svc,
        tx,
        caller,
        master,
        exceptions,
        master_attendees,
        &master_start,
        &master_rule,
        k,
        &occ,
        instance_ts,
        patch,
    )
    .await
}

pub(crate) async fn update_event_row(
    tx: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    valid: &ValidatedEvent,
    rrule: Option<&str>,
    recurrence_end_at: Option<&str>,
) -> Result<(), sqlx::Error> {
    let start_at_str = valid.start_at.map(format_timestamp_ms);
    let end_at_str = valid.end_at.map(format_timestamp_ms);
    let sort_at_str = format_timestamp_ms(valid.sort_at);

    sqlx::query(
        "UPDATE calendar_events \
         SET layer = $3, team_id = $4, kind = $5, show_as = $6, visibility = $7, \
             title = $8, description = $9, location = $10, color = $11, room_id = $12, \
             conference = $13, agenda_doc_id = $14, is_all_day = $15, \
             start_local = $16::timestamp, time_zone = $17, duration_minutes = $18, \
             start_at = $19::timestamptz, end_at = $20::timestamptz, \
             start_on = $21::date, end_on = $22::date, sort_at = $23::timestamptz, \
             rrule = $24, recurrence_end_at = $25::timestamptz, \
             reminder_minutes = CASE WHEN series_id IS NULL THEN $26 ELSE NULL END, \
             updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(org_id)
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
    .bind(start_at_str)
    .bind(end_at_str)
    .bind(&valid.start_on)
    .bind(&valid.end_on)
    .bind(sort_at_str)
    .bind(rrule)
    .bind(recurrence_end_at)
    .bind(valid.reminder_minutes)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments, reason = "internal helper")]
pub(crate) async fn insert_event_row(
    tx: &mut PgConnection,
    org_id: Uuid,
    event_id: Uuid,
    organizer_id: Uuid,
    valid: &ValidatedEvent,
    rrule: Option<&str>,
    series_id: Option<Uuid>,
    recurrence_instance_start: Option<&str>,
    recurrence_end_at: Option<&str>,
    cancelled_at: Option<&str>,
) -> Result<(), sqlx::Error> {
    let start_at_str = valid.start_at.map(format_timestamp_ms);
    let end_at_str = valid.end_at.map(format_timestamp_ms);
    let sort_at_str = format_timestamp_ms(valid.sort_at);

    let reminder_minutes = if series_id.is_some() {
        None
    } else {
        valid.reminder_minutes
    };

    sqlx::query(
        "INSERT INTO calendar_events \
            (id, org_id, organizer_id, layer, team_id, kind, show_as, visibility, title, \
             description, location, color, room_id, conference, agenda_doc_id, is_all_day, \
             start_local, time_zone, duration_minutes, start_at, end_at, start_on, end_on, \
             sort_at, rrule, series_id, recurrence_instance_start, recurrence_end_at, cancelled_at, \
             reminder_minutes) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, \
                 $17::timestamp, $18, $19, $20::timestamptz, $21::timestamptz, $22::date, \
                 $23::date, $24::timestamptz, $25, $26, $27::timestamptz, $28::timestamptz, $29::timestamptz, $30)",
    )
    .bind(event_id)
    .bind(org_id)
    .bind(organizer_id)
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
    .bind(start_at_str)
    .bind(end_at_str)
    .bind(&valid.start_on)
    .bind(&valid.end_on)
    .bind(sort_at_str)
    .bind(rrule)
    .bind(series_id)
    .bind(recurrence_instance_start)
    .bind(recurrence_end_at)
    .bind(cancelled_at)
    .bind(reminder_minutes)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub(super) fn timing_changed(row: &EventRow, valid: &ValidatedEvent) -> bool {
    row.is_all_day != valid.is_all_day
        || row.start_local != valid.start_local
        || row.time_zone != valid.time_zone
        || row.duration_minutes != valid.duration_minutes
        || row.start_on != valid.start_on
        || row.end_on != valid.end_on
}

pub(crate) fn single_wanted_hold(
    event_id: Uuid,
    instance_key: Option<Timestamp>,
    valid: &ValidatedEvent,
) -> Vec<RoomHold> {
    if valid.is_all_day {
        return Vec::new();
    }
    match (valid.room_id, valid.start_at, valid.end_at) {
        (Some(room_id), Some(start_at), Some(end_at)) => vec![RoomHold {
            event_id,
            instance_key,
            room_id,
            start_at,
            end_at,
        }],
        _ => Vec::new(),
    }
}

fn field_err(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}
