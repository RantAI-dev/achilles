//! Scoped `DELETE /v1/calendar/events/{id}` for single events, masters, and exceptions.

use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::FieldError;
use jiff::Timestamp;
use serde_json::json;
use uuid::Uuid;

use achilles_core::meetings::MeetingEnd;

use super::super::conference::achilles_meeting_id;
use super::super::conference_link::is_own_link;
use super::super::error::CalendarError;
use super::super::meeting_notice::{PendingNotice, insert_pending_notices, try_pending_notices};
use super::super::retry::commit_failed;
use super::super::rrule::{expand, index_of_instance_key};
use super::super::series_meetings;
use super::super::service::EventService;
use super::super::store::{EventRow, fetch_event_attendees, fetch_event_row, is_team_member};
use super::super::time::{format_timestamp_ms, parse_rfc3339_instant};
use super::super::types::EditTarget;
use super::super::validate::validate_patch_event;
use super::super::visibility::{EventAccess, event_access};
use super::edit::insert_event_row;
use super::edit_master::find_occurrence_by_key;
use super::holds::{
    RoomHold, compute_hold_diff, delete_holds, fetch_series_holds, lock_rooms_for_diff,
};
use super::{
    compute_recurrence_end_at, existing_values_from_row, fetch_addressed_series_id,
    fetch_series_exceptions_for_update, format_opt_ts, parse_row_instance_key, parse_row_rule,
    series_start_from_row, shift_existing_values_to_occurrence,
};

/// Reads the family after the branch's writes, inserts the derived notices
/// in the transaction, commits, then tries them, so every cancel branch ends
/// the same way.
async fn commit_series_follow_ups(
    svc: &EventService,
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    org_id: Uuid,
    master_id: Uuid,
    series_before: &series_meetings::FamilySnapshot,
) -> Result<(), CalendarError> {
    let series_after = series_meetings::read_family(&mut tx, org_id, master_id).await?;
    let derived = series_meetings::compare(series_before, &series_after);
    insert_pending_notices(&mut tx, org_id, &derived.notices).await?;
    let hook_invoked = !derived.notices.is_empty();
    tx.commit().await.map_err(commit_failed)?;
    series_meetings::run_series_follow_ups(svc, org_id, &derived).await;
    if hook_invoked {
        svc.wake_outbox();
    }
    Ok(())
}

pub(crate) async fn cancel_scoped_once(
    svc: &EventService,
    caller: &Caller,
    event_id: Uuid,
    target: &EditTarget,
) -> Result<(), CalendarError> {
    let mut tx = achilles_db::begin_request(&svc.pool).await?;
    caller.recheck(&mut tx).await?;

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

    // Validate query parameters after access and organizer checks so callers cannot probe
    // whether another user's event recurs.
    let parsed_scope = validate_cancel_target(&row, target)?;

    if row.cancelled_at.is_some() || master_row.cancelled_at.is_some() {
        // A repeated whole-event cancel reaches every meeting of the family again
        // (the series meeting and each occurrence's own meeting): the master's
        // current link and each row's own link get an event-cancelled notice
        // without a roster, because the roster at the first cancel is unknown
        // here. Any other link still named by a tombstone was already dropped
        // by the series, so it gets a link-removed notice instead: stamping it
        // event-cancelled would stop its link-removed retry from ending the
        // call. When only the addressed occurrence is cancelled (the master
        // still stands) nothing is sent; a failed first notice is retried by
        // the job runner.
        let repeated_notices: Vec<PendingNotice> = if master_row.cancelled_at.is_some() {
            let rows: Vec<(Uuid, Option<serde_json::Value>, bool)> = sqlx::query_as(
                "SELECT id, conference, (cancelled_at IS NOT NULL) AS is_cancelled \
                 FROM calendar_events \
                 WHERE org_id = $1 AND (id = $2 OR series_id = $2) \
                 ORDER BY id",
            )
            .bind(caller.org_id)
            .bind(master_id)
            .fetch_all(&mut *tx)
            .await?;
            let master_link = achilles_meeting_id(master_row.conference.as_ref());
            let mut verdicts: std::collections::BTreeMap<Uuid, MeetingEnd> =
                std::collections::BTreeMap::new();
            for (row_id, conference, row_cancelled) in &rows {
                let Some(meeting_id) = achilles_meeting_id(conference.as_ref()) else {
                    continue;
                };
                let verdict = if Some(meeting_id) == master_link
                    || is_own_link(*row_id, conference.as_ref())
                    || !*row_cancelled
                {
                    MeetingEnd::EventCancelled {
                        last_attendee_ids: None,
                    }
                } else {
                    MeetingEnd::LinkRemoved
                };
                // An event-cancelled verdict wins over link-removed for the
                // same meeting (the series meeting also named by a tombstone).
                let replace = match verdicts.get(&meeting_id) {
                    None => true,
                    Some(MeetingEnd::EventCancelled { .. }) => false,
                    Some(_) => matches!(verdict, MeetingEnd::EventCancelled { .. }),
                };
                if replace {
                    verdicts.insert(meeting_id, verdict);
                }
            }
            verdicts
                .into_iter()
                .map(|(meeting_id, ended)| PendingNotice::ended(meeting_id, ended))
                .collect()
        } else {
            Vec::new()
        };
        insert_pending_notices(&mut tx, caller.org_id, &repeated_notices).await?;
        let hook_invoked = !repeated_notices.is_empty();
        tx.commit().await.map_err(commit_failed)?;
        try_pending_notices(svc, caller.org_id, &repeated_notices).await;
        if hook_invoked {
            svc.wake_outbox();
        }
        return Ok(());
    }

    // The family's meetings before the cancel; each branch below derives its calls from
    // the difference to its after reading, then runs them after its commit.
    let series_before = series_meetings::read_family(&mut tx, caller.org_id, master_id).await?;

    if row.series_id.is_some() {
        sqlx::query(
            "UPDATE calendar_events SET cancelled_at = now(), cancelled_by_id = $3, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(row.id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query("DELETE FROM room_bookings WHERE org_id = $1 AND event_id = $2")
            .bind(caller.org_id)
            .bind(row.id)
            .execute(&mut *tx)
            .await?;

        let mut meta = serde_json::Map::new();
        if let Some(scope) = &target.edit_scope {
            meta.insert("editScope".to_owned(), json!(scope));
        }
        caller
            .audit(
                &mut tx,
                "calendar.event_cancelled",
                "calendar_event",
                row.id,
                serde_json::Value::Object(meta),
            )
            .await?;

        crate::reminders::recompute_event_reminder(&mut tx, caller.org_id, master_row.id).await?;

        commit_series_follow_ups(svc, tx, caller.org_id, master_id, &series_before).await?;
        return Ok(());
    }

    if row.rrule.is_none() {
        sqlx::query(
            "UPDATE calendar_events SET cancelled_at = now(), cancelled_by_id = $3, updated_at = now() \
             WHERE org_id = $1 AND id = $2",
        )
        .bind(caller.org_id)
        .bind(row.id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;

        sqlx::query("DELETE FROM room_bookings WHERE org_id = $1 AND event_id = $2")
            .bind(caller.org_id)
            .bind(row.id)
            .execute(&mut *tx)
            .await?;

        caller
            .audit(
                &mut tx,
                "calendar.event_cancelled",
                "calendar_event",
                row.id,
                json!({}),
            )
            .await?;

        crate::reminders::cancel_event_reminder(&mut tx, caller.org_id, row.id).await?;

        commit_series_follow_ups(svc, tx, caller.org_id, master_id, &series_before).await?;
        return Ok(());
    }

    let (scope, instance_ts) = parsed_scope;
    if scope == "all" {
        cancel_master_all(
            &mut tx,
            caller,
            &master_row,
            &exceptions,
            json!({ "editScope": "all" }),
        )
        .await?;
        commit_series_follow_ups(svc, tx, caller.org_id, master_id, &series_before).await?;
        return Ok(());
    }

    let instance_ts = instance_ts.ok_or(ContactsError::Conflict("Missing instanceStart."))?;
    let master_start = series_start_from_row(&master_row)?;
    let master_rule = parse_row_rule(&master_row, &master_start)?;

    if master_rule.is_bounded() {
        let occs = expand(&master_rule, &master_start, None);
        if occs
            .last()
            .is_none_or(|last| instance_ts > last.instance_key())
        {
            tx.commit().await.map_err(commit_failed)?;
            return Ok(());
        }
    }

    let Some(k) = index_of_instance_key(&master_rule, &master_start, instance_ts) else {
        return Err(ContactsError::field(
            "instanceStart",
            "not_an_occurrence",
            "instanceStart is not an occurrence of this series.",
        )
        .into());
    };

    let key_str = format_timestamp_ms(instance_ts);

    if scope == "following" && k == 0 {
        cancel_master_all(
            &mut tx,
            caller,
            &master_row,
            &exceptions,
            json!({
                "editScope": "following",
                "instanceStart": key_str,
            }),
        )
        .await?;
        commit_series_follow_ups(svc, tx, caller.org_id, master_id, &series_before).await?;
        return Ok(());
    }

    if scope == "this" {
        let existing_ex = exceptions
            .iter()
            .find(|e| parse_row_instance_key(e).ok().flatten() == Some(instance_ts));
        if let Some(ex) = existing_ex {
            if ex.cancelled_at.is_some() {
                tx.commit().await.map_err(commit_failed)?;
                return Ok(());
            }
            sqlx::query(
                "UPDATE calendar_events SET cancelled_at = now(), cancelled_by_id = $3, updated_at = now() \
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(ex.id)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;

            sqlx::query("DELETE FROM room_bookings WHERE org_id = $1 AND event_id = $2")
                .bind(caller.org_id)
                .bind(ex.id)
                .execute(&mut *tx)
                .await?;
        } else {
            let occ = find_occurrence_by_key(
                &master_rule,
                &master_start,
                instance_ts,
                master_row.is_all_day,
            )
            .ok_or(ContactsError::field(
                "instanceStart",
                "not_an_occurrence",
                "instanceStart is not an occurrence of this series.",
            ))?;
            let master_non_org: Vec<Uuid> = attendees
                .iter()
                .filter(|a| a.user_id != master_row.organizer_id)
                .map(|a| a.user_id)
                .collect();
            let base = existing_values_from_row(&master_row, master_non_org);
            let shifted = shift_existing_values_to_occurrence(&base, &occ);
            let valid = validate_patch_event(
                caller.user_id,
                &shifted,
                &super::super::types::UpdateEvent::default(),
            )?;

            let tombstone_id = Uuid::now_v7();
            let now_str = master_row.updated_at.as_str();
            insert_event_row(
                &mut tx,
                caller.org_id,
                tombstone_id,
                master_row.organizer_id,
                &valid,
                None,
                Some(master_row.id),
                Some(&key_str),
                None,
                Some(now_str),
            )
            .await?;
            // The tombstone carries the master's attendees so everyone invited to the series
            // still sees the cancelled slot; insert_event_row writes no attendee rows.
            sqlx::query(
                "INSERT INTO calendar_event_attendees \
                     (id, org_id, event_id, user_id, rsvp, created_at, updated_at) \
                 SELECT gen_random_uuid(), org_id, $3, user_id, rsvp, now(), now() \
                 FROM calendar_event_attendees \
                 WHERE org_id = $1 AND event_id = $2",
            )
            .bind(caller.org_id)
            .bind(master_row.id)
            .bind(tombstone_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE calendar_events SET cancelled_at = now(), cancelled_by_id = $3, updated_at = now() \
                 WHERE org_id = $1 AND id = $2",
            )
            .bind(caller.org_id)
            .bind(tombstone_id)
            .bind(caller.user_id)
            .execute(&mut *tx)
            .await?;

            sqlx::query(
                "DELETE FROM room_bookings \
                 WHERE org_id = $1 AND event_id = $2 AND recurrence_instance_start = $3::timestamptz",
            )
            .bind(caller.org_id)
            .bind(master_row.id)
            .bind(&key_str)
            .execute(&mut *tx)
            .await?;
        }

        sqlx::query(
            "DELETE FROM calendar_event_instance_rsvps \
             WHERE org_id = $1 AND event_id = $2 AND instance_start = $3::timestamptz",
        )
        .bind(caller.org_id)
        .bind(master_row.id)
        .bind(&key_str)
        .execute(&mut *tx)
        .await?;

        caller
            .audit(
                &mut tx,
                "calendar.event_cancelled",
                "calendar_event",
                master_row.id,
                json!({
                    "editScope": "this",
                    "instanceStart": key_str,
                }),
            )
            .await?;

        crate::reminders::recompute_event_reminder(&mut tx, caller.org_id, master_row.id).await?;

        commit_series_follow_ups(svc, tx, caller.org_id, master_id, &series_before).await?;
        return Ok(());
    }

    // `following` with k > 0.
    let capped_rule = master_rule
        .cap_before(&master_start, k)
        .ok_or(ContactsError::Conflict(
            "Cannot cap series before occurrence 0.",
        ))?;
    let rec_end = format_opt_ts(compute_recurrence_end_at(&capped_rule, &master_start));

    let mut all_ids = vec![master_row.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    let current_holds = fetch_series_holds(&mut tx, caller.org_id, &all_ids).await?;
    let wanted_holds: Vec<RoomHold> = current_holds
        .iter()
        .filter(|h| h.instance_key.is_some_and(|t| t < instance_ts))
        .cloned()
        .collect();
    let diff = compute_hold_diff(&current_holds, &wanted_holds);
    lock_rooms_for_diff(&mut tx, caller.org_id, &diff.rooms_to_lock).await?;
    delete_holds(&mut tx, caller.org_id, &diff.to_delete).await?;

    sqlx::query(
        "DELETE FROM calendar_events \
         WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start >= $3::timestamptz",
    )
    .bind(caller.org_id)
    .bind(master_row.id)
    .bind(&key_str)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "DELETE FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND instance_start >= $3::timestamptz",
    )
    .bind(caller.org_id)
    .bind(master_row.id)
    .bind(&key_str)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "UPDATE calendar_events \
         SET rrule = $3, recurrence_end_at = $4::timestamptz, updated_at = now() \
         WHERE org_id = $1 AND id = $2",
    )
    .bind(caller.org_id)
    .bind(master_row.id)
    .bind(capped_rule.canonical())
    .bind(rec_end)
    .execute(&mut *tx)
    .await?;

    caller
        .audit(
            &mut tx,
            "calendar.event_cancelled",
            "calendar_event",
            master_row.id,
            json!({
                "editScope": "following",
                "instanceStart": key_str,
            }),
        )
        .await?;

    crate::reminders::recompute_event_reminder(&mut tx, caller.org_id, master_row.id).await?;

    commit_series_follow_ups(svc, tx, caller.org_id, master_id, &series_before).await?;
    Ok(())
}

async fn cancel_master_all(
    tx: &mut sqlx::PgConnection,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    audit_meta: serde_json::Value,
) -> Result<(), CalendarError> {
    sqlx::query(
        "UPDATE calendar_events SET cancelled_at = now(), cancelled_by_id = $3, updated_at = now() \
         WHERE org_id = $1 AND (id = $2 OR (series_id = $2 AND cancelled_at IS NULL))",
    )
    .bind(caller.org_id)
    .bind(master.id)
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await?;

    let mut all_ids = vec![master.id];
    all_ids.extend(exceptions.iter().map(|e| e.id));
    sqlx::query("DELETE FROM room_bookings WHERE org_id = $1 AND event_id = ANY($2)")
        .bind(caller.org_id)
        .bind(&all_ids)
        .execute(&mut *tx)
        .await?;

    crate::reminders::cancel_event_reminder(tx, caller.org_id, master.id).await?;

    caller
        .audit(
            tx,
            "calendar.event_cancelled",
            "calendar_event",
            master.id,
            audit_meta,
        )
        .await?;
    Ok(())
}

fn validate_cancel_target<'a>(
    row: &EventRow,
    target: &'a EditTarget,
) -> Result<(&'a str, Option<Timestamp>), CalendarError> {
    if row.series_id.is_some() {
        let mut errs = Vec::new();
        match target.edit_scope.as_deref() {
            None | Some("this") => {}
            Some(_) => errs.push(field_err(
                "editScope",
                "invalid",
                "Exception events only support editScope \"this\".",
            )),
        }
        if target.instance_start.is_some() {
            errs.push(field_err(
                "instanceStart",
                "invalid",
                "instanceStart is not allowed when addressing an exception directly.",
            ));
        }
        if !errs.is_empty() {
            return Err(ContactsError::Invalid(errs).into());
        }
        return Ok(("this", None));
    }

    if row.rrule.is_none() {
        let mut errs = Vec::new();
        if target.edit_scope.is_some() {
            errs.push(field_err(
                "editScope",
                "invalid",
                "editScope is only allowed on recurring events.",
            ));
        }
        if target.instance_start.is_some() {
            errs.push(field_err(
                "instanceStart",
                "invalid",
                "instanceStart is only allowed on recurring events.",
            ));
        }
        if !errs.is_empty() {
            return Err(ContactsError::Invalid(errs).into());
        }
        return Ok(("all", None));
    }

    let scope = match target.edit_scope.as_deref() {
        None => {
            return Err(ContactsError::field(
                "editScope",
                "required",
                "editScope is required when cancelling a recurring series.",
            )
            .into());
        }
        Some(s @ ("this" | "following" | "all")) => s,
        Some(_) => {
            return Err(ContactsError::field(
                "editScope",
                "invalid",
                "Use \"this\", \"following\", or \"all\".",
            )
            .into());
        }
    };

    let mut errs = Vec::new();
    let instance_ts = match scope {
        "all" => {
            if target.instance_start.is_some() {
                errs.push(field_err(
                    "instanceStart",
                    "invalid",
                    "instanceStart is not allowed with editScope \"all\".",
                ));
            }
            None
        }
        "this" | "following" => match target.instance_start.as_deref() {
            None => {
                errs.push(field_err(
                    "instanceStart",
                    "required",
                    "instanceStart is required with editScope \"this\" or \"following\".",
                ));
                None
            }
            Some(raw) => match parse_rfc3339_instant(raw) {
                Ok(ts) => Some(ts),
                Err(msg) => {
                    errs.push(field_err("instanceStart", "invalid_format", msg));
                    None
                }
            },
        },
        _ => None,
    };

    if !errs.is_empty() {
        return Err(ContactsError::Invalid(errs).into());
    }
    Ok((scope, instance_ts))
}

fn field_err(field: &str, code: &str, message: &str) -> FieldError {
    FieldError {
        field: field.to_owned(),
        code: code.to_owned(),
        message: message.to_owned(),
    }
}
