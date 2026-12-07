//! Attendee RSVP and propose-time operations for single events, series masters, virtual
//! occurrences, and exception rows.

use achilles_contacts::{Caller, ContactsError};
use achilles_core::error::FieldError;
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, insert_outbox_event};
use jiff::{SignedDuration, Timestamp};
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::error::CalendarError;
use super::recurrence::{
    fetch_addressed_series_id, fetch_series_exceptions_for_update, parse_row_instance_key,
    parse_row_rule, series_start_from_row,
};
use super::retry::with_tx_retry;
use super::rrule::index_of_instance_key;
use super::rsvp_state::{EffectiveRsvp, OccurrenceRef, effective_rsvps};
use super::service::EventService;
use super::store::{EventRow, fetch_event_attendees, fetch_event_row, is_team_member};
use super::time::{MAX_DURATION_MINUTES, format_timestamp_ms, parse_rfc3339_instant};
use super::visibility::{EventAccess, event_access};

/// Input for `POST /v1/calendar/events/{eventId}/rsvp`.
#[derive(Clone, Debug)]
pub struct SetRsvp {
    pub rsvp: String,
    pub instance_start: Option<String>,
}

/// Input for `POST /v1/calendar/events/{eventId}/propose-time`.
#[derive(Clone, Debug)]
pub struct ProposeTime {
    pub start_at: String,
    pub end_at: String,
    pub instance_start: Option<String>,
}

/// Response returned by both `POST .../rsvp` and `POST .../propose-time`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RsvpResponse {
    pub event_id: Uuid,
    pub instance_start: Option<String>,
    pub user_id: Uuid,
    pub rsvp: String,
    pub proposed_start_at: Option<String>,
    pub proposed_end_at: Option<String>,
}

enum Action {
    Rsvp { answer: String },
    Propose { start_at: String, end_at: String },
}

enum Target<'a> {
    SingleRow {
        row: &'a EventRow,
        series_id: Option<Uuid>,
        instance_start: Option<String>,
    },
    VirtualOccurrence {
        master: &'a EventRow,
        instance_ts: Timestamp,
        instance_start: String,
    },
    WholeSeries {
        master: &'a EventRow,
        exceptions: &'a [EventRow],
    },
}

impl EventService {
    /// Sets the caller's RSVP answer (`accepted`, `tentative`, or `declined`) on an event,
    /// whole series, virtual occurrence, or exception row.
    pub async fn rsvp(
        &self,
        caller: &Caller,
        event_id: Uuid,
        input: SetRsvp,
    ) -> Result<RsvpResponse, CalendarError> {
        let (answer, instance_ts) = validate_set_rsvp(&input)?;
        let action = Action::Rsvp { answer };
        let (resp, changed) =
            with_tx_retry(|| self.apply_rsvp_once(caller, event_id, instance_ts, &action)).await?;
        if changed {
            self.wake_outbox();
        }
        Ok(resp)
    }

    /// Proposes an alternative time window for an event, whole series, virtual occurrence, or
    /// exception row, keeping the caller's current RSVP status.
    pub async fn propose_time(
        &self,
        caller: &Caller,
        event_id: Uuid,
        input: ProposeTime,
    ) -> Result<RsvpResponse, CalendarError> {
        let (start_at, end_at, instance_ts) = validate_propose_time(&input)?;
        let action = Action::Propose { start_at, end_at };
        let (resp, changed) =
            with_tx_retry(|| self.apply_rsvp_once(caller, event_id, instance_ts, &action)).await?;
        if changed {
            self.wake_outbox();
        }
        Ok(resp)
    }

    async fn apply_rsvp_once(
        &self,
        caller: &Caller,
        event_id: Uuid,
        instance_ts: Option<Timestamp>,
        action: &Action,
    ) -> Result<(RsvpResponse, bool), CalendarError> {
        let mut tx = self.pool.begin().await?;
        caller.recheck(&mut tx).await?;

        // Lock order matches edits (D21): read addressed row -> lock master -> lock exceptions ORDER BY id.
        let Some(addressed_series_id) =
            fetch_addressed_series_id(&mut tx, caller.org_id, event_id).await?
        else {
            return Err(ContactsError::NotFound.into());
        };
        let master_id = addressed_series_id.unwrap_or(event_id);

        let Some(master_row) = fetch_event_row(&mut tx, caller.org_id, master_id, true).await?
        else {
            return Err(ContactsError::NotFound.into());
        };
        let exceptions =
            fetch_series_exceptions_for_update(&mut tx, caller.org_id, master_id).await?;

        let row = if event_id == master_id {
            master_row.clone()
        } else {
            exceptions
                .iter()
                .find(|e| e.id == event_id)
                .cloned()
                .ok_or(ContactsError::NotFound)?
        };

        // Addressing the master with an instanceStart that has a live exception row answers
        // that exception (items 3, 6): the access checks run against it. Resolve it here,
        // after the "is an occurrence of this rule" check. A tombstone keeps the master-based
        // checks below, so the caller still gets 404 before the 409.
        let mut live_exception: Option<EventRow> = None;
        if event_id == master_id && row.rrule.is_some() {
            if let Some(ts) = instance_ts {
                let master_start = series_start_from_row(&master_row)?;
                let master_rule = parse_row_rule(&master_row, &master_start)?;
                if index_of_instance_key(&master_rule, &master_start, ts).is_none() {
                    return Err(ContactsError::field(
                        "/instanceStart",
                        "not_an_occurrence",
                        "instanceStart is not an occurrence of this series.",
                    )
                    .into());
                }
                if let Some(ex) = exceptions
                    .iter()
                    .find(|e| parse_row_instance_key(e).ok().flatten() == Some(ts))
                {
                    if ex.cancelled_at.is_none() {
                        live_exception = Some(ex.clone());
                    }
                }
            }
        }
        let answered_row = live_exception.as_ref().unwrap_or(&row);

        let attendees = fetch_event_attendees(&mut tx, answered_row.id).await?;
        let is_attendee = attendees.iter().any(|a| a.user_id == caller.user_id);
        let in_team = match answered_row.team_id {
            Some(tid) if answered_row.layer == "team" && answered_row.visibility == "default" => {
                is_team_member(&mut tx, caller.org_id, tid, caller.user_id).await?
            }
            _ => false,
        };

        if event_access(
            caller,
            answered_row.organizer_id,
            is_attendee,
            &answered_row.layer,
            &answered_row.visibility,
            in_team,
        ) == EventAccess::None
        {
            return Err(ContactsError::NotFound.into());
        }
        if answered_row.organizer_id == caller.user_id {
            return Err(
                ContactsError::Conflict("Organizers cannot RSVP to their own events.").into(),
            );
        }
        if !is_attendee {
            return Err(ContactsError::PermissionDenied.into());
        }
        if answered_row.cancelled_at.is_some() || master_row.cancelled_at.is_some() {
            return Err(ContactsError::Conflict("Cancelled events cannot be answered.").into());
        }

        let target = if row.series_id.is_some() {
            if instance_ts.is_some() {
                return Err(ContactsError::field(
                    "/instanceStart",
                    "invalid",
                    "instanceStart is not allowed on an exception event.",
                )
                .into());
            }
            Target::SingleRow {
                row: &row,
                series_id: row.series_id,
                instance_start: row.recurrence_instance_start.clone(),
            }
        } else if row.rrule.is_none() {
            if instance_ts.is_some() {
                return Err(ContactsError::field(
                    "/instanceStart",
                    "invalid",
                    "instanceStart is only allowed on a recurring series.",
                )
                .into());
            }
            Target::SingleRow {
                row: &row,
                series_id: None,
                instance_start: None,
            }
        } else if let Some(ts) = instance_ts {
            let master_start = series_start_from_row(&master_row)?;
            let master_rule = parse_row_rule(&master_row, &master_start)?;
            if index_of_instance_key(&master_rule, &master_start, ts).is_none() {
                return Err(ContactsError::field(
                    "/instanceStart",
                    "not_an_occurrence",
                    "instanceStart is not an occurrence of this series.",
                )
                .into());
            }
            let existing_ex = exceptions
                .iter()
                .find(|e| parse_row_instance_key(e).ok().flatten() == Some(ts));
            if let Some(ex) = existing_ex {
                if ex.cancelled_at.is_some() {
                    return Err(ContactsError::Conflict(
                        "Cancelled occurrences cannot be answered.",
                    )
                    .into());
                }
                let ex_attendees = fetch_event_attendees(&mut tx, ex.id).await?;
                if !ex_attendees.iter().any(|a| a.user_id == caller.user_id) {
                    return Err(ContactsError::PermissionDenied.into());
                }
                Target::SingleRow {
                    row: ex,
                    series_id: Some(master_row.id),
                    instance_start: ex
                        .recurrence_instance_start
                        .clone()
                        .or_else(|| Some(format_timestamp_ms(ts))),
                }
            } else {
                Target::VirtualOccurrence {
                    master: &master_row,
                    instance_ts: ts,
                    instance_start: format_timestamp_ms(ts),
                }
            }
        } else {
            Target::WholeSeries {
                master: &master_row,
                exceptions: &exceptions,
            }
        };

        let (resp, changed) = match target {
            Target::SingleRow {
                row: target_row,
                series_id,
                instance_start,
            } => {
                apply_to_single_row(
                    &mut tx,
                    caller,
                    target_row,
                    series_id,
                    instance_start,
                    action,
                )
                .await?
            }
            Target::VirtualOccurrence {
                master,
                instance_ts: ts,
                instance_start,
            } => apply_to_virtual(&mut tx, caller, master, ts, instance_start, action).await?,
            Target::WholeSeries { master, exceptions } => match action {
                Action::Rsvp { .. } => {
                    apply_rsvp_to_whole_series(&mut tx, caller, master, exceptions, action).await?
                }
                Action::Propose { .. } => {
                    apply_to_single_row(&mut tx, caller, master, None, None, action).await?
                }
            },
        };

        tx.commit().await?;
        Ok((resp, changed))
    }
}

async fn apply_to_single_row(
    tx: &mut PgConnection,
    caller: &Caller,
    row: &EventRow,
    series_id: Option<Uuid>,
    instance_start: Option<String>,
    action: &Action,
) -> Result<(RsvpResponse, bool), CalendarError> {
    let eff = effective_rsvps(tx, caller.org_id, OccurrenceRef::Event(row.id)).await?;
    let current = find_caller_rsvp(&eff, caller.user_id)?;
    let (next_rsvp, next_start, next_end) = next_state(current, action);

    if next_rsvp == current.rsvp
        && next_start == current.proposed_start_at
        && next_end == current.proposed_end_at
    {
        return Ok((
            RsvpResponse {
                event_id: row.id,
                instance_start,
                user_id: caller.user_id,
                rsvp: next_rsvp,
                proposed_start_at: next_start,
                proposed_end_at: next_end,
            },
            false,
        ));
    }

    sqlx::query(
        "UPDATE calendar_event_attendees \
         SET rsvp = $3, \
             proposed_start_at = $4::timestamptz, \
             proposed_end_at = $5::timestamptz, \
             updated_at = now() \
         WHERE org_id = $1 AND event_id = $2 AND user_id = $6",
    )
    .bind(caller.org_id)
    .bind(row.id)
    .bind(&next_rsvp)
    .bind(next_start.as_deref())
    .bind(next_end.as_deref())
    .bind(caller.user_id)
    .execute(&mut *tx)
    .await?;

    record_audit_and_outbox(
        tx,
        caller,
        row,
        series_id,
        instance_start.as_deref(),
        action,
    )
    .await?;

    Ok((
        RsvpResponse {
            event_id: row.id,
            instance_start,
            user_id: caller.user_id,
            rsvp: next_rsvp,
            proposed_start_at: next_start,
            proposed_end_at: next_end,
        },
        true,
    ))
}

async fn apply_to_virtual(
    tx: &mut PgConnection,
    caller: &Caller,
    master: &EventRow,
    instance_ts: Timestamp,
    instance_start: String,
    action: &Action,
) -> Result<(RsvpResponse, bool), CalendarError> {
    let eff = effective_rsvps(
        tx,
        caller.org_id,
        OccurrenceRef::Virtual {
            master_id: master.id,
            instance_key: instance_ts,
        },
    )
    .await?;
    let current = find_caller_rsvp(&eff, caller.user_id)?;
    let (next_rsvp, next_start, next_end) = next_state(current, action);

    if next_rsvp == current.rsvp
        && next_start == current.proposed_start_at
        && next_end == current.proposed_end_at
    {
        return Ok((
            RsvpResponse {
                event_id: master.id,
                instance_start: Some(instance_start),
                user_id: caller.user_id,
                rsvp: next_rsvp,
                proposed_start_at: next_start,
                proposed_end_at: next_end,
            },
            false,
        ));
    }

    sqlx::query(
        "INSERT INTO calendar_event_instance_rsvps \
             (id, org_id, event_id, instance_start, user_id, rsvp, proposed_start_at, proposed_end_at) \
         VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7::timestamptz, $8::timestamptz) \
         ON CONFLICT (event_id, instance_start, user_id) DO UPDATE \
         SET rsvp = EXCLUDED.rsvp, \
             proposed_start_at = EXCLUDED.proposed_start_at, \
             proposed_end_at = EXCLUDED.proposed_end_at, \
             updated_at = now()",
    )
    .bind(Uuid::now_v7())
    .bind(caller.org_id)
    .bind(master.id)
    .bind(&instance_start)
    .bind(caller.user_id)
    .bind(&next_rsvp)
    .bind(next_start.as_deref())
    .bind(next_end.as_deref())
    .execute(&mut *tx)
    .await?;

    record_audit_and_outbox(tx, caller, master, None, Some(&instance_start), action).await?;

    Ok((
        RsvpResponse {
            event_id: master.id,
            instance_start: Some(instance_start),
            user_id: caller.user_id,
            rsvp: next_rsvp,
            proposed_start_at: next_start,
            proposed_end_at: next_end,
        },
        true,
    ))
}

async fn apply_rsvp_to_whole_series(
    tx: &mut PgConnection,
    caller: &Caller,
    master: &EventRow,
    exceptions: &[EventRow],
    action: &Action,
) -> Result<(RsvpResponse, bool), CalendarError> {
    let eff = effective_rsvps(tx, caller.org_id, OccurrenceRef::Event(master.id)).await?;
    let current = find_caller_rsvp(&eff, caller.user_id)?;
    let (next_rsvp, next_start, next_end) = next_state(current, action);
    let master_changed = next_rsvp != current.rsvp
        || next_start != current.proposed_start_at
        || next_end != current.proposed_end_at;

    let has_instance_rows: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
             SELECT 1 FROM calendar_event_instance_rsvps \
             WHERE org_id = $1 AND event_id = $2 AND user_id = $3 \
         )",
    )
    .bind(caller.org_id)
    .bind(master.id)
    .bind(caller.user_id)
    .fetch_one(&mut *tx)
    .await?;

    let mut ex_updates: Vec<(Uuid, String, Option<String>, Option<String>)> = Vec::new();
    for ex in exceptions.iter().filter(|e| e.cancelled_at.is_none()) {
        let ex_eff = effective_rsvps(tx, caller.org_id, OccurrenceRef::Event(ex.id)).await?;
        if let Some(ex_cur) = ex_eff.iter().find(|a| a.user_id == caller.user_id) {
            let (ex_next_rsvp, ex_next_start, ex_next_end) = next_state(ex_cur, action);
            if ex_next_rsvp != ex_cur.rsvp
                || ex_next_start != ex_cur.proposed_start_at
                || ex_next_end != ex_cur.proposed_end_at
            {
                ex_updates.push((ex.id, ex_next_rsvp, ex_next_start, ex_next_end));
            }
        }
    }

    if !master_changed && !has_instance_rows && ex_updates.is_empty() {
        return Ok((
            RsvpResponse {
                event_id: master.id,
                instance_start: None,
                user_id: caller.user_id,
                rsvp: next_rsvp,
                proposed_start_at: next_start,
                proposed_end_at: next_end,
            },
            false,
        ));
    }

    if master_changed {
        sqlx::query(
            "UPDATE calendar_event_attendees \
             SET rsvp = $3, \
                 proposed_start_at = $4::timestamptz, \
                 proposed_end_at = $5::timestamptz, \
                 updated_at = now() \
             WHERE org_id = $1 AND event_id = $2 AND user_id = $6",
        )
        .bind(caller.org_id)
        .bind(master.id)
        .bind(&next_rsvp)
        .bind(next_start.as_deref())
        .bind(next_end.as_deref())
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
    }

    if has_instance_rows {
        sqlx::query(
            "DELETE FROM calendar_event_instance_rsvps \
             WHERE org_id = $1 AND event_id = $2 AND user_id = $3",
        )
        .bind(caller.org_id)
        .bind(master.id)
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
    }

    for (ex_id, ex_rsvp, ex_start, ex_end) in ex_updates {
        sqlx::query(
            "UPDATE calendar_event_attendees \
             SET rsvp = $3, \
                 proposed_start_at = $4::timestamptz, \
                 proposed_end_at = $5::timestamptz, \
                 updated_at = now() \
             WHERE org_id = $1 AND event_id = $2 AND user_id = $6",
        )
        .bind(caller.org_id)
        .bind(ex_id)
        .bind(&ex_rsvp)
        .bind(ex_start.as_deref())
        .bind(ex_end.as_deref())
        .bind(caller.user_id)
        .execute(&mut *tx)
        .await?;
    }

    record_audit_and_outbox(tx, caller, master, None, None, action).await?;

    Ok((
        RsvpResponse {
            event_id: master.id,
            instance_start: None,
            user_id: caller.user_id,
            rsvp: next_rsvp,
            proposed_start_at: next_start,
            proposed_end_at: next_end,
        },
        true,
    ))
}

fn find_caller_rsvp(eff: &[EffectiveRsvp], user_id: Uuid) -> Result<&EffectiveRsvp, CalendarError> {
    eff.iter()
        .find(|a| a.user_id == user_id)
        .ok_or_else(|| ContactsError::PermissionDenied.into())
}

fn next_state(
    current: &EffectiveRsvp,
    action: &Action,
) -> (String, Option<String>, Option<String>) {
    match action {
        Action::Rsvp { answer } => {
            let (start, end) = if answer == "accepted" {
                (None, None)
            } else {
                (
                    current.proposed_start_at.clone(),
                    current.proposed_end_at.clone(),
                )
            };
            (answer.clone(), start, end)
        }
        Action::Propose { start_at, end_at } => (
            current.rsvp.clone(),
            Some(start_at.clone()),
            Some(end_at.clone()),
        ),
    }
}

async fn record_audit_and_outbox(
    tx: &mut PgConnection,
    caller: &Caller,
    row: &EventRow,
    series_id: Option<Uuid>,
    instance_start: Option<&str>,
    action: &Action,
) -> Result<(), CalendarError> {
    let seq: i64 =
        sqlx::query_scalar("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000000)::bigint")
            .fetch_one(&mut *tx)
            .await?;

    let (event_type, audit_meta, payload) = match action {
        Action::Rsvp { answer } => (
            "calendar.rsvp_updated",
            json!({
                "rsvp": answer,
                "instanceStart": instance_start,
            }),
            json!({
                "eventId": row.id,
                "seriesId": series_id,
                "instanceStart": instance_start,
                "responderId": caller.user_id,
                "rsvp": answer,
                "title": row.title,
                "seq": seq,
            }),
        ),
        Action::Propose { start_at, end_at } => (
            "calendar.time_proposed",
            json!({
                "proposedStartAt": start_at,
                "proposedEndAt": end_at,
                "instanceStart": instance_start,
            }),
            json!({
                "eventId": row.id,
                "seriesId": series_id,
                "instanceStart": instance_start,
                "responderId": caller.user_id,
                "proposedStartAt": start_at,
                "proposedEndAt": end_at,
                "title": row.title,
                "seq": seq,
            }),
        ),
    };

    caller
        .audit(&mut *tx, event_type, "calendar_event", row.id, audit_meta)
        .await?;

    insert_outbox_event(
        tx,
        &NewOutboxEvent {
            id: Uuid::now_v7(),
            org_id: Some(caller.org_id),
            event_type: event_type.to_owned(),
            aggregate_type: "calendar_event".to_owned(),
            aggregate_id: row.id,
            delivery_mode: DeliveryMode::ConsumerOnly,
            target: Some((caller.org_id, row.organizer_id)),
            payload,
        },
    )
    .await
    .map_err(|e| match e {
        achilles_db::outbox::OutboxError::Db(db) => CalendarError::from(db),
        _ => CalendarError::from(ContactsError::Conflict("Failed to record outbox event.")),
    })?;

    Ok(())
}

fn validate_set_rsvp(input: &SetRsvp) -> Result<(String, Option<Timestamp>), CalendarError> {
    let mut errors = Vec::new();
    let answer = match input.rsvp.as_str() {
        "accepted" | "tentative" | "declined" => Some(input.rsvp.clone()),
        _ => {
            errors.push(FieldError {
                field: "/rsvp".to_owned(),
                code: "invalid".to_owned(),
                message: "Use \"accepted\", \"tentative\", or \"declined\".".to_owned(),
            });
            None
        }
    };
    let instance_ts = match input.instance_start.as_deref() {
        None => None,
        Some(raw) => match parse_rfc3339_instant(raw) {
            Ok(ts) => Some(ts),
            Err(msg) => {
                errors.push(FieldError {
                    field: "/instanceStart".to_owned(),
                    code: "invalid_format".to_owned(),
                    message: msg.to_owned(),
                });
                None
            }
        },
    };
    if !errors.is_empty() {
        return Err(ContactsError::Invalid(errors).into());
    }
    Ok((answer.unwrap_or_default(), instance_ts))
}

fn validate_propose_time(
    input: &ProposeTime,
) -> Result<(String, String, Option<Timestamp>), CalendarError> {
    let mut errors = Vec::new();
    let start_ts = match parse_rfc3339_instant(&input.start_at) {
        Ok(ts) => Some(ts),
        Err(msg) => {
            errors.push(FieldError {
                field: "/startAt".to_owned(),
                code: "invalid_format".to_owned(),
                message: msg.to_owned(),
            });
            None
        }
    };
    let end_ts = match parse_rfc3339_instant(&input.end_at) {
        Ok(ts) => Some(ts),
        Err(msg) => {
            errors.push(FieldError {
                field: "/endAt".to_owned(),
                code: "invalid_format".to_owned(),
                message: msg.to_owned(),
            });
            None
        }
    };
    if let (Some(s), Some(e)) = (start_ts, end_ts) {
        let max_span = SignedDuration::from_mins(MAX_DURATION_MINUTES);
        if e <= s || e.duration_since(s) > max_span {
            errors.push(FieldError {
                field: "/endAt".to_owned(),
                code: "invalid".to_owned(),
                message: "endAt must be after startAt and at most 10080 minutes later.".to_owned(),
            });
        }
    }
    let instance_ts = match input.instance_start.as_deref() {
        None => None,
        Some(raw) => match parse_rfc3339_instant(raw) {
            Ok(ts) => Some(ts),
            Err(msg) => {
                errors.push(FieldError {
                    field: "/instanceStart".to_owned(),
                    code: "invalid_format".to_owned(),
                    message: msg.to_owned(),
                });
                None
            }
        },
    };
    if !errors.is_empty() {
        return Err(ContactsError::Invalid(errors).into());
    }
    let (Some(s), Some(e)) = (start_ts, end_ts) else {
        return Err(ContactsError::Invalid(errors).into());
    };
    Ok((format_timestamp_ms(s), format_timestamp_ms(e), instance_ts))
}
