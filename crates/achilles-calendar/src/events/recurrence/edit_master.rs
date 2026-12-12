//! Master-series scoped edits (`all`, `this`, `following`).

use std::collections::{HashMap, HashSet};

use achilles_contacts::{Caller, ContactsError};
use jiff::SignedDuration;
use jiff::Timestamp;
use serde_json::json;
use uuid::Uuid;

use super::super::conference::{
    PostCommitConference, achilles_meeting_id, prepare_split_conference,
};
use super::super::conference_link::{is_own_link, strip_achilles_conference_for_ooo};
use super::super::error::CalendarError;
use super::super::rrule::{
    Occurrence, Rule, RuleError, SeriesStart, Window, expand, parse_rule, parse_stored_rule,
};
use super::super::rsvp_state::{EffectiveRsvp, OccurrenceRef, effective_rsvps};
use super::super::service::EventService;
use super::super::store::{
    EventRow, clear_attendee_proposals, ensure_attendees_exist, ensure_team_access,
    fetch_event_attendees, is_no_op, load_caller_tz, load_event_by_id, row_to_domain,
    sync_attendees,
};
use super::super::time::{format_timestamp_ms, project_all_day};
use super::super::types::{CalendarEvent, EventAttendee, UpdateEvent};
use super::super::validate::{
    ExistingEventValues, ValidatedEvent, validate_patch_event, validate_patch_event_for_exception,
};
use super::edit::{
    EditErr, insert_event_row, single_wanted_hold, timing_changed, update_event_row,
};
use super::holds::{
    RoomHold, compute_hold_diff, delete_holds, fetch_series_holds, insert_holds,
    lock_rooms_for_diff, wanted_holds_for_series,
};
use super::tombstones::{occurring_keys, sync_tombstone_attendees};
use super::{
    compute_recurrence_end_at, existing_values_from_row, format_opt_ts, format_wall_clock,
    parse_row_instance_key, series_start_from_validated, shift_existing_values_to_occurrence,
};
use crate::date::format_date;

#[allow(clippy::too_many_arguments, reason = "internal helper")]
pub(super) async fn update_master_all(
    svc: &EventService,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    master_attendees: &[EventAttendee],
    master_rule: &Rule,
    patch: &UpdateEvent,
    audit_meta: serde_json::Value,
) -> Result<(CalendarEvent, PostCommitConference), EditErr> {
    let existing_non_org: Vec<Uuid> = master_attendees
        .iter()
        .filter(|a| a.user_id != master.organizer_id)
        .map(|a| a.user_id)
        .collect();
    let existing_values = existing_values_from_row(master, existing_non_org.clone());
    svc.check_guest_room_booking_before_validation(caller, patch, &existing_values)?;
    let mut valid = validate_patch_event(caller.user_id, &existing_values, patch)?;
    svc.check_guest_event_rules_for_edit(caller, &valid, &existing_values)?;

    let new_rule_and_start = match &patch.rrule {
        Some(None) => None,
        Some(Some(raw)) => {
            let start = series_start_from_validated(&valid)?;
            let rule = parse_rule(raw, &start, valid.room_id.is_some())
                .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?;
            Some((rule, start))
        }
        None => {
            let start = series_start_from_validated(&valid)?;
            let raw = master_rule.canonical();
            let rule = parse_stored_rule(&raw, &start, valid.room_id.is_some())
                .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?;
            Some((rule, start))
        }
    };

    let next_rrule_str = new_rule_and_start.as_ref().map(|(r, _)| r.canonical());
    let attendees_changed = attendees_differ(&valid.attendee_ids, &existing_non_org);
    // Tombstones (cancelled occurrences) do not count: an `all` that changes nothing and has no
    // live exception is a no-op even when tombstones exist.
    let has_live_exception = exceptions.iter().any(|e| e.cancelled_at.is_none());
    if !has_live_exception
        && is_no_op(master, &valid, attendees_changed)
        && next_rrule_str == master.rrule
    {
        let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
        return Ok((
            row_to_domain(master.clone(), master_attendees.to_vec(), &caller_tz)?,
            PostCommitConference::None,
        ));
    }

    strip_achilles_conference_for_ooo(&mut valid);
    let follow_up = PostCommitConference::None;

    if let Some(team_id) = valid.team_id
        && (valid.team_id != master.team_id || valid.layer != master.layer)
    {
        ensure_team_access(&mut *tx, caller, team_id).await?;
    }
    if attendees_changed {
        ensure_attendees_exist(&mut *tx, caller.org_id, &valid.attendee_ids).await?;
    }

    let mut all_ids = vec![master.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    let current_holds = fetch_series_holds(&mut *tx, caller.org_id, &all_ids).await?;
    // Tombstones that are still occurrences of the updated series hide their instant: no hold is
    // wanted for them (clearing the rule deletes every exception, tombstones included).
    let mut hidden: HashSet<Timestamp> = HashSet::new();
    let mut stale_tombstone_ids: Vec<Uuid> = Vec::new();
    if let Some((rule, start)) = &new_rule_and_start {
        let mut keyed: Vec<(Uuid, Timestamp)> = Vec::new();
        for e in exceptions.iter().filter(|e| e.cancelled_at.is_some()) {
            match parse_row_instance_key(e)? {
                Some(t) => keyed.push((e.id, t)),
                None => stale_tombstone_ids.push(e.id),
            }
        }
        let keys: Vec<Timestamp> = keyed.iter().map(|(_, t)| *t).collect();
        let occurring = occurring_keys(rule, start, &keys);
        for (id, t) in keyed {
            if occurring.contains(&t) {
                hidden.insert(t);
            } else {
                stale_tombstone_ids.push(id);
            }
        }
    }
    let (wanted_holds, next_rec_end) = match &new_rule_and_start {
        Some((rule, start)) => (
            wanted_holds_for_series(master.id, rule, start, valid.room_id)
                .into_iter()
                .filter(|h| h.instance_key.is_none_or(|t| !hidden.contains(&t)))
                .collect::<Vec<_>>(),
            format_opt_ts(compute_recurrence_end_at(rule, start)),
        ),
        None => (single_wanted_hold(master.id, None, &valid), None),
    };
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    if caller.is_guest() && diff.books_new_slot() {
        // The rebooking message fits only when the edit itself books nothing new: no time,
        // rule or room change, so a new slot can only be one the rebuild released.
        return Err(
            if !timing_changed(master, &valid)
                && next_rrule_str == master.rrule
                && valid.room_id == existing_values.room_id
            {
                EditErr::GuestRoomRebooked(valid.room_id)
            } else {
                EditErr::GuestRoomBlocked(valid.room_id)
            },
        );
    }
    lock_rooms_for_diff(&mut *tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut *tx, caller.org_id, &diff.to_delete).await?;

    if new_rule_and_start.is_none() {
        // Clearing the rule turns the series into a single event: every exception goes,
        // tombstones included.
        if !exceptions.is_empty() {
            sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND series_id = $2")
                .bind(caller.org_id)
                .bind(master.id)
                .execute(&mut **tx)
                .await?;
        }
    } else if has_live_exception {
        sqlx::query(
            "DELETE FROM calendar_events \
             WHERE org_id = $1 AND series_id = $2 AND cancelled_at IS NULL",
        )
        .bind(caller.org_id)
        .bind(master.id)
        .execute(&mut **tx)
        .await?;
    }

    update_event_row(
        &mut *tx,
        caller.org_id,
        master.id,
        &valid,
        next_rrule_str.as_deref(),
        next_rec_end.as_deref(),
    )
    .await?;

    if next_rrule_str != master.rrule || timing_changed(master, &valid) {
        sqlx::query(
            "DELETE FROM calendar_event_instance_rsvps WHERE org_id = $1 AND event_id = $2",
        )
        .bind(caller.org_id)
        .bind(master.id)
        .execute(&mut **tx)
        .await?;
        clear_attendee_proposals(&mut *tx, caller.org_id, master.id).await?;
    }

    if !stale_tombstone_ids.is_empty() {
        // The master's rule no longer reaches these instants: drop tombstones that no longer
        // hide an occurrence of the updated series.
        sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND id = ANY($2)")
            .bind(caller.org_id)
            .bind(&stale_tombstone_ids)
            .execute(&mut **tx)
            .await?;
    }

    if attendees_changed {
        sync_attendees(
            &mut *tx,
            caller.org_id,
            master.id,
            master.organizer_id,
            &valid.attendee_ids,
        )
        .await?;
        // Cancelled occurrences show to the series' attendees, so they follow the master's set.
        sync_tombstone_attendees(&mut *tx, caller.org_id, master.id).await?;
    }

    if let Some(conflict_room) = insert_holds(&mut *tx, caller.org_id, &diff.to_insert).await? {
        return Err(EditErr::ConflictRoom(conflict_room));
    }

    caller
        .audit(
            &mut *tx,
            "calendar.event_updated",
            "calendar_event",
            master.id,
            audit_meta,
        )
        .await?;

    crate::reminders::recompute_event_reminder(&mut *tx, caller.org_id, master.id).await?;

    let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
    let ev = load_event_by_id(&mut *tx, caller.org_id, master.id, &caller_tz)
        .await?
        .ok_or(ContactsError::NotFound)?;
    Ok((ev, follow_up))
}

#[allow(clippy::too_many_arguments, reason = "internal helper")]
pub(super) async fn update_master_this(
    svc: &EventService,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    master_attendees: &[EventAttendee],
    existing_ex: Option<&EventRow>,
    occ: &Occurrence,
    instance_ts: Timestamp,
    patch: &UpdateEvent,
) -> Result<(CalendarEvent, PostCommitConference), EditErr> {
    let base_attendees = match existing_ex {
        Some(ex) => fetch_event_attendees(&mut *tx, ex.id).await?,
        None => master_attendees.to_vec(),
    };
    let existing_non_org: Vec<Uuid> = base_attendees
        .iter()
        .filter(|a| a.user_id != master.organizer_id)
        .map(|a| a.user_id)
        .collect();
    let base_values = match existing_ex {
        Some(ex) => existing_values_from_row(ex, existing_non_org.clone()),
        None => {
            let m_vals = existing_values_from_row(master, existing_non_org.clone());
            shift_existing_values_to_occurrence(&m_vals, occ)
        }
    };

    svc.check_guest_room_booking_before_validation(caller, patch, &base_values)?;
    let mut valid = validate_patch_event_for_exception(
        caller.user_id,
        &base_values,
        patch,
        master.conference.as_ref(),
    )?;
    svc.check_guest_event_rules_for_edit(caller, &valid, &base_values)?;

    // Stripped before the no-op check so an ooo echo of the link changes and audits nothing.
    strip_achilles_conference_for_ooo(&mut valid);
    let attendees_changed = attendees_differ(&valid.attendee_ids, &existing_non_org);
    let is_noop = match existing_ex {
        Some(ex) => is_no_op(ex, &valid, attendees_changed),
        None => !attendees_changed && validated_matches_existing(&valid, &base_values),
    };
    if is_noop {
        let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
        if let Some(ex) = existing_ex {
            return Ok((
                row_to_domain(ex.clone(), base_attendees, &caller_tz)?,
                PostCommitConference::None,
            ));
        }
        return Ok((
            shifted_occurrence_view(master, master_attendees, occ, instance_ts, &caller_tz)?,
            PostCommitConference::None,
        ));
    }

    if let Some(team_id) = valid.team_id
        && (valid.team_id != base_values.team_id || valid.layer != base_values.layer)
    {
        ensure_team_access(&mut *tx, caller, team_id).await?;
    }
    if attendees_changed {
        ensure_attendees_exist(&mut *tx, caller.org_id, &valid.attendee_ids).await?;
    }

    let exception_id = existing_ex.map_or_else(Uuid::now_v7, |e| e.id);
    let mut all_ids = vec![master.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    let current_holds = fetch_series_holds(&mut *tx, caller.org_id, &all_ids).await?;
    let mut wanted_holds: Vec<RoomHold> = current_holds
        .iter()
        .filter(|h| {
            !(h.event_id == master.id && h.instance_key == Some(instance_ts))
                && h.event_id != exception_id
        })
        .cloned()
        .collect();
    wanted_holds.extend(single_wanted_hold(exception_id, Some(instance_ts), &valid));
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    if caller.is_guest() && diff.books_new_slot() {
        return Err(EditErr::GuestRoomBlocked(valid.room_id));
    }
    lock_rooms_for_diff(&mut *tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut *tx, caller.org_id, &diff.to_delete).await?;

    let key_str = format_timestamp_ms(instance_ts);
    if let Some(ex) = existing_ex {
        update_event_row(&mut *tx, caller.org_id, exception_id, &valid, None, None).await?;
        if timing_changed(ex, &valid) {
            clear_attendee_proposals(&mut *tx, caller.org_id, exception_id).await?;
        }
        if attendees_changed {
            sync_attendees(
                &mut *tx,
                caller.org_id,
                exception_id,
                master.organizer_id,
                &valid.attendee_ids,
            )
            .await?;
        }
    } else {
        let eff = effective_rsvps(
            &mut *tx,
            caller.org_id,
            OccurrenceRef::Virtual {
                master_id: master.id,
                instance_key: instance_ts,
            },
        )
        .await?;
        let eff_map: HashMap<Uuid, EffectiveRsvp> =
            eff.into_iter().map(|e| (e.user_id, e)).collect();
        let keep_proposals = match occ {
            Occurrence::Timed { start, end, .. } => {
                !valid.is_all_day && valid.start_at == Some(*start) && valid.end_at == Some(*end)
            }
            Occurrence::AllDay { start_on, end_on } => {
                valid.is_all_day
                    && valid.start_on.as_deref() == Some(format_date(*start_on).as_str())
                    && valid.end_on.as_deref() == Some(format_date(*end_on).as_str())
            }
        };

        insert_event_row(
            &mut *tx,
            caller.org_id,
            exception_id,
            master.organizer_id,
            &valid,
            None,
            Some(master.id),
            Some(&key_str),
            None,
            None,
        )
        .await?;

        sqlx::query(
            "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp) \
             VALUES ($1, $2, $3, $4, 'accepted')",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(exception_id)
        .bind(master.organizer_id)
        .execute(&mut **tx)
        .await?;

        for &uid in &valid.attendee_ids {
            let (rsvp, p_start, p_end) = match eff_map.get(&uid) {
                Some(e) if keep_proposals => (
                    e.rsvp.as_str(),
                    e.proposed_start_at.as_deref(),
                    e.proposed_end_at.as_deref(),
                ),
                Some(e) => (e.rsvp.as_str(), None, None),
                None => ("needs_action", None, None),
            };
            sqlx::query(
                "INSERT INTO calendar_event_attendees \
                     (id, org_id, event_id, user_id, rsvp, proposed_start_at, proposed_end_at) \
                 VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)",
            )
            .bind(Uuid::now_v7())
            .bind(caller.org_id)
            .bind(exception_id)
            .bind(uid)
            .bind(rsvp)
            .bind(p_start)
            .bind(p_end)
            .execute(&mut **tx)
            .await?;
        }

        sqlx::query(
            "DELETE FROM calendar_event_instance_rsvps \
             WHERE org_id = $1 AND event_id = $2 AND instance_start = $3::timestamptz",
        )
        .bind(caller.org_id)
        .bind(master.id)
        .bind(&key_str)
        .execute(&mut **tx)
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
            master.id,
            json!({
                "editScope": "this",
                "instanceStart": key_str,
            }),
        )
        .await?;

    crate::reminders::recompute_event_reminder(&mut *tx, caller.org_id, master.id).await?;

    let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
    let ev = load_event_by_id(&mut *tx, caller.org_id, exception_id, &caller_tz)
        .await?
        .ok_or(ContactsError::NotFound)?;
    Ok((ev, PostCommitConference::None))
}

#[allow(clippy::too_many_arguments, reason = "internal helper")]
pub(super) async fn update_master_following(
    svc: &EventService,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    master_attendees: &[EventAttendee],
    master_start: &SeriesStart,
    master_rule: &Rule,
    k: usize,
    occ: &Occurrence,
    instance_ts: Timestamp,
    patch: &UpdateEvent,
) -> Result<(CalendarEvent, PostCommitConference), EditErr> {
    let existing_non_org: Vec<Uuid> = master_attendees
        .iter()
        .filter(|a| a.user_id != master.organizer_id)
        .map(|a| a.user_id)
        .collect();
    let master_values = existing_values_from_row(master, existing_non_org.clone());
    let base_values = shift_existing_values_to_occurrence(&master_values, occ);
    svc.check_guest_room_booking_before_validation(caller, patch, &base_values)?;
    let mut valid = validate_patch_event(caller.user_id, &base_values, patch)?;
    svc.check_guest_event_rules_for_edit(caller, &valid, &base_values)?;

    let new_start = series_start_from_validated(&valid)?;
    let new_rule = match &patch.rrule {
        Some(Some(raw)) => parse_rule(raw, &new_start, valid.room_id.is_some())
            .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?,
        Some(None) => {
            return Err(ContactsError::field(
                "/rrule",
                "invalid",
                "rrule cannot be cleared with editScope \"following\".",
            )
            .into());
        }
        None => inherited_following_rule(master_rule, &new_start, k, valid.room_id.is_some())
            .map_err(|e| ContactsError::field("/rrule", e.code, e.message))?,
    };

    let attendees_changed = attendees_differ(&valid.attendee_ids, &existing_non_org);
    let has_later_exception = exceptions.iter().any(|e| {
        parse_row_instance_key(e)
            .ok()
            .flatten()
            .is_some_and(|t| t >= instance_ts)
    });
    if !has_later_exception
        && !attendees_changed
        && validated_matches_existing(&valid, &base_values)
        && patch.rrule.is_none()
    {
        let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
        return Ok((
            row_to_domain(master.clone(), master_attendees.to_vec(), &caller_tz)?,
            PostCommitConference::None,
        ));
    }

    if let Some(team_id) = valid.team_id
        && (valid.team_id != master.team_id || valid.layer != master.layer)
    {
        ensure_team_access(&mut *tx, caller, team_id).await?;
    }
    if attendees_changed {
        ensure_attendees_exist(&mut *tx, caller.org_id, &valid.attendee_ids).await?;
    }

    let capped_old_rule =
        master_rule
            .cap_before(master_start, k)
            .ok_or(ContactsError::Conflict(
                "Cannot cap series before occurrence 0.",
            ))?;
    let old_rec_end = format_opt_ts(compute_recurrence_end_at(&capped_old_rule, master_start));
    let new_master_id = Uuid::now_v7();
    let follow_up = prepare_split_conference(master, &mut valid, new_master_id);
    let new_rec_end = format_opt_ts(compute_recurrence_end_at(&new_rule, &new_start));

    // Tombstones at or after the split move to the new series when they still hide one of its
    // occurrences, so the split does not bring a cancelled occurrence back. The rest are stale.
    let mut later_tombstones: Vec<(Uuid, Timestamp)> = Vec::new();
    for e in exceptions.iter().filter(|e| e.cancelled_at.is_some()) {
        if let Some(t) = parse_row_instance_key(e)?
            && t >= instance_ts
        {
            later_tombstones.push((e.id, t));
        }
    }
    let later_keys: Vec<Timestamp> = later_tombstones.iter().map(|(_, t)| *t).collect();
    let reparented_keys = occurring_keys(&new_rule, &new_start, &later_keys);
    let reparented_ids: Vec<Uuid> = later_tombstones
        .iter()
        .filter(|(_, t)| reparented_keys.contains(t))
        .map(|(id, _)| *id)
        .collect();
    let stale_later_ids: Vec<Uuid> = later_tombstones
        .iter()
        .filter(|(_, t)| !reparented_keys.contains(t))
        .map(|(id, _)| *id)
        .collect();

    let mut all_ids = vec![master.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    let current_holds = fetch_series_holds(&mut *tx, caller.org_id, &all_ids).await?;
    let mut wanted_holds: Vec<RoomHold> = current_holds
        .iter()
        .filter(|h| h.instance_key.is_some_and(|t| t < instance_ts))
        .cloned()
        .collect();
    wanted_holds.extend(
        wanted_holds_for_series(new_master_id, &new_rule, &new_start, valid.room_id)
            .into_iter()
            .filter(|h| h.instance_key.is_none_or(|t| !reparented_keys.contains(&t))),
    );
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    if caller.is_guest() && diff.books_new_slot() {
        return Err(
            if !timing_changed_from_existing(&base_values, &valid)
                && patch.rrule.is_none()
                && valid.room_id == base_values.room_id
            {
                EditErr::GuestRoomRebooked(valid.room_id)
            } else {
                EditErr::GuestRoomBlocked(valid.room_id)
            },
        );
    }
    lock_rooms_for_diff(&mut *tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut *tx, caller.org_id, &diff.to_delete).await?;

    let key_str = format_timestamp_ms(instance_ts);
    // Live exceptions at or after the split go; tombstones are re-parented below or pruned here.
    sqlx::query(
        "DELETE FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start >= $3::timestamptz \
           AND cancelled_at IS NULL",
    )
    .bind(caller.org_id)
    .bind(master.id)
    .bind(&key_str)
    .execute(&mut **tx)
    .await?;
    if !stale_later_ids.is_empty() {
        sqlx::query("DELETE FROM calendar_events WHERE org_id = $1 AND id = ANY($2)")
            .bind(caller.org_id)
            .bind(&stale_later_ids)
            .execute(&mut **tx)
            .await?;
    }

    sqlx::query(
        "UPDATE calendar_events \
         SET rrule = $3, recurrence_end_at = $4::timestamptz, updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(master.id)
    .bind(capped_old_rule.canonical())
    .bind(old_rec_end)
    .execute(&mut **tx)
    .await?;

    let new_rrule_str = new_rule.canonical();
    insert_event_row(
        &mut *tx,
        caller.org_id,
        new_master_id,
        master.organizer_id,
        &valid,
        Some(&new_rrule_str),
        None,
        None,
        new_rec_end.as_deref(),
        None,
    )
    .await?;

    let master_rsvps: HashMap<Uuid, &str> = master_attendees
        .iter()
        .map(|a| (a.user_id, a.rsvp.as_str()))
        .collect();
    sqlx::query(
        "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp) \
         VALUES ($1, $2, $3, $4, 'accepted')",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(new_master_id)
    .bind(master.organizer_id)
    .execute(&mut **tx)
    .await?;
    for &uid in &valid.attendee_ids {
        let rsvp = master_rsvps.get(&uid).copied().unwrap_or("needs_action");
        sqlx::query(
            "INSERT INTO calendar_event_attendees (id, org_id, event_id, user_id, rsvp) \
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(Uuid::now_v7())
        .bind(caller.org_id)
        .bind(new_master_id)
        .bind(uid)
        .bind(rsvp)
        .execute(&mut **tx)
        .await?;
    }

    sqlx::query(
        "DELETE FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND instance_start >= $3::timestamptz",
    )
    .bind(caller.org_id)
    .bind(master.id)
    .bind(&key_str)
    .execute(&mut **tx)
    .await?;

    // The new master row exists now, so the foreign key accepts the re-parented tombstones.
    if !reparented_ids.is_empty() {
        // Two series never share a meeting (item 27): every re-parented row whose stored
        // conference is Achilles-linked takes the new series' stored conference, whatever the
        // old master holds, so a tombstone that kept an old link after an unlink does not
        // carry it onto the new series. A tombstone carrying its own meeting's link keeps
        // it instead: that link names the row itself, never the new series.
        let conf_by_id: HashMap<Uuid, Option<serde_json::Value>> = exceptions
            .iter()
            .map(|e| (e.id, e.conference.clone()))
            .collect();
        let (linked_ids, plain_ids): (Vec<Uuid>, Vec<Uuid>) =
            reparented_ids.iter().partition(|id| {
                conf_by_id
                    .get(id)
                    .and_then(Option::as_ref)
                    .is_some_and(|c| {
                        achilles_meeting_id(Some(c)).is_some() && !is_own_link(**id, Some(c))
                    })
            });
        if !linked_ids.is_empty() {
            sqlx::query(
                "UPDATE calendar_events \
                 SET series_id = $3, conference = $4::jsonb, updated_at = now() \
                 WHERE org_id = $1 AND id = ANY($2)",
            )
            .bind(caller.org_id)
            .bind(&linked_ids)
            .bind(new_master_id)
            .bind(valid.conference.as_ref())
            .execute(&mut **tx)
            .await?;
        }
        if !plain_ids.is_empty() {
            sqlx::query(
                "UPDATE calendar_events \
                 SET series_id = $3, updated_at = now() \
                 WHERE org_id = $1 AND id = ANY($2)",
            )
            .bind(caller.org_id)
            .bind(&plain_ids)
            .bind(new_master_id)
            .execute(&mut **tx)
            .await?;
        }
        // The re-parented tombstones show to the new series' attendees, not the old master's.
        sync_tombstone_attendees(&mut *tx, caller.org_id, new_master_id).await?;
    }

    if let Some(conflict_room) = insert_holds(&mut *tx, caller.org_id, &diff.to_insert).await? {
        return Err(EditErr::ConflictRoom(conflict_room));
    }

    caller
        .audit(
            &mut *tx,
            "calendar.event_updated",
            "calendar_event",
            master.id,
            json!({
                "editScope": "following",
                "instanceStart": key_str,
                "newSeriesId": new_master_id.to_string(),
            }),
        )
        .await?;

    crate::reminders::recompute_event_reminder(&mut *tx, caller.org_id, master.id).await?;
    crate::reminders::recompute_event_reminder(&mut *tx, caller.org_id, new_master_id).await?;

    let caller_tz = load_caller_tz(&mut *tx, caller.org_id, caller.user_id).await?;
    let ev = load_event_by_id(&mut *tx, caller.org_id, new_master_id, &caller_tz)
        .await?
        .ok_or(ContactsError::NotFound)?;
    Ok((ev, follow_up))
}

pub(super) fn inherited_following_rule(
    old_rule: &Rule,
    new_start: &SeriesStart,
    k: usize,
    has_room: bool,
) -> Result<Rule, RuleError> {
    let old_canonical = old_rule.canonical();
    let raw = if let Some(n) = old_rule.count() {
        let k_u32 = u32::try_from(k).unwrap_or(u32::MAX);
        let remaining = n.saturating_sub(k_u32);
        let suffix = format!(";COUNT={n}");
        let prefix = old_canonical
            .strip_suffix(&suffix)
            .unwrap_or(&old_canonical);
        format!("{prefix};COUNT={remaining}")
    } else {
        old_canonical
    };
    parse_stored_rule(&raw, new_start, has_room)
}

pub(crate) fn find_occurrence_by_key(
    rule: &Rule,
    start: &SeriesStart,
    instance_ts: Timestamp,
    is_all_day: bool,
) -> Option<Occurrence> {
    let window = if is_all_day {
        let d = instance_ts.to_zoned(jiff::tz::TimeZone::UTC).date();
        Window::Dates(d, d)
    } else {
        Window::Instants(instance_ts, instance_ts + SignedDuration::from_secs(1))
    };
    expand(rule, start, Some(&window))
        .into_iter()
        .find(|occ| occ.instance_key() == instance_ts)
}

pub(in crate::events) fn shifted_occurrence_view(
    master: &EventRow,
    attendees: &[EventAttendee],
    occ: &Occurrence,
    instance_ts: Timestamp,
    caller_tz: &jiff::tz::TimeZone,
) -> Result<CalendarEvent, CalendarError> {
    let key_str = format_timestamp_ms(instance_ts);
    match occ {
        Occurrence::Timed {
            start_local,
            start,
            end,
        } => Ok(CalendarEvent {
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
            cancelled_by_id: master.cancelled_by_id,
            cancelled_by_display_name: master.cancelled_by_display_name.clone(),
            created_at: master.created_at.clone(),
            updated_at: master.updated_at.clone(),
            rrule: master.rrule.clone(),
            series_id: Some(master.id),
            recurrence_instance_start: Some(key_str),
            reminder_minutes: master.reminder_minutes,
        }),
        Occurrence::AllDay { start_on, end_on } => {
            let (s_ts, e_ts) = project_all_day(*start_on, *end_on, caller_tz).map_err(|_| {
                ContactsError::Conflict("Stored event date could not be projected.")
            })?;
            Ok(CalendarEvent {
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
                cancelled_by_id: master.cancelled_by_id,
                cancelled_by_display_name: master.cancelled_by_display_name.clone(),
                created_at: master.created_at.clone(),
                updated_at: master.updated_at.clone(),
                rrule: master.rrule.clone(),
                series_id: Some(master.id),
                recurrence_instance_start: Some(key_str),
                reminder_minutes: master.reminder_minutes,
            })
        }
    }
}

pub(super) fn attendees_differ(next: &[Uuid], existing: &[Uuid]) -> bool {
    let next_set: HashSet<Uuid> = next.iter().copied().collect();
    let old_set: HashSet<Uuid> = existing.iter().copied().collect();
    next_set != old_set
}

/// The `timing_changed` fields against occurrence-shifted existing values: a `following`
/// edit has no occurrence row to compare against, only the shifted base values.
fn timing_changed_from_existing(existing: &ExistingEventValues, valid: &ValidatedEvent) -> bool {
    existing.is_all_day != valid.is_all_day
        || existing.start_local != valid.start_local
        || existing.time_zone != valid.time_zone
        || existing.duration_minutes != valid.duration_minutes
        || existing.start_on != valid.start_on
        || existing.end_on != valid.end_on
}

fn validated_matches_existing(valid: &ValidatedEvent, existing: &ExistingEventValues) -> bool {
    existing.title == valid.title
        && existing.layer == valid.layer
        && existing.team_id == valid.team_id
        && existing.kind == valid.kind
        && existing.show_as == valid.show_as
        && existing.visibility == valid.visibility
        && existing.description == valid.description
        && existing.location == valid.location
        && existing.color == valid.color
        && existing.room_id == valid.room_id
        && existing.agenda_doc_id == valid.agenda_doc_id
        && existing.conference == valid.conference
        && existing.is_all_day == valid.is_all_day
        && existing.start_local == valid.start_local
        && existing.time_zone == valid.time_zone
        && existing.duration_minutes == valid.duration_minutes
        && existing.start_on == valid.start_on
        && existing.end_on == valid.end_on
        && existing.reminder_minutes == valid.reminder_minutes
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use jiff::tz::TimeZone;

    use super::super::super::rrule::index_of_instance_key;
    use super::*;

    #[test]
    fn following_split_at_2099_on_unbounded_daily_2000_series_scans_the_series_once() {
        let start = SeriesStart::Timed {
            start_local: "2000-01-01T09:00:00".parse().unwrap(),
            tz: TimeZone::get("Europe/London").unwrap(),
            duration_minutes: 60,
        };
        let rule = parse_rule("FREQ=DAILY", &start, false).unwrap();
        let target_key: Timestamp = "2099-06-15T08:00:00Z".parse().unwrap();

        super::super::super::rrule::reset_period_count();
        let k = index_of_instance_key(&rule, &start, target_key).unwrap();
        let capped = rule.cap_before(&start, k).unwrap();
        let periods = super::super::super::rrule::period_count();

        assert!(k > 36_000);
        assert_eq!(capped.canonical(), "FREQ=DAILY;UNTIL=20990614T080000Z");
        // One pass per lookup: k + 1 periods for the index and k for the cap.
        assert!(
            periods <= 2 * k + 2,
            "2099 split visited {periods} periods for k = {k} (expected one pass per lookup)"
        );
    }
}
