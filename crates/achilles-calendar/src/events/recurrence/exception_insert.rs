//! Inserts the exception row for a virtual occurrence that becomes stored: the
//! row itself, the organizer, the attendees with their effective RSVPs and
//! proposals, and the instance RSVPs the row now supersedes. Shared by the
//! `this` edit and the occurrence conference route so both carry the
//! occurrence over the same way.

use std::collections::HashMap;

use jiff::Timestamp;
use uuid::Uuid;

use super::super::rrule::Occurrence;
use super::super::rsvp_state::{EffectiveRsvp, OccurrenceRef, effective_rsvps};
use super::super::store::EventRow;
use super::super::time::format_timestamp_ms;
use super::super::validate::ValidatedEvent;
use super::edit::insert_event_row;
use crate::date::format_date;

#[allow(clippy::too_many_arguments, reason = "internal helper")]
pub(in crate::events) async fn insert_exception_row(
    tx: &mut sqlx::PgConnection,
    org_id: Uuid,
    master: &EventRow,
    exception_id: Uuid,
    valid: &ValidatedEvent,
    occ: &Occurrence,
    instance_ts: Timestamp,
) -> Result<(), sqlx::Error> {
    let eff = effective_rsvps(
        &mut *tx,
        org_id,
        OccurrenceRef::Virtual {
            master_id: master.id,
            instance_key: instance_ts,
        },
    )
    .await?;
    let eff_map: HashMap<Uuid, EffectiveRsvp> = eff.into_iter().map(|e| (e.user_id, e)).collect();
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

    let key_str = format_timestamp_ms(instance_ts);
    insert_event_row(
        tx,
        org_id,
        exception_id,
        master.organizer_id,
        valid,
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
    .bind(org_id)
    .bind(exception_id)
    .bind(master.organizer_id)
    .execute(&mut *tx)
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
        .bind(org_id)
        .bind(exception_id)
        .bind(uid)
        .bind(rsvp)
        .bind(p_start)
        .bind(p_end)
        .execute(&mut *tx)
        .await?;
    }

    sqlx::query(
        "DELETE FROM calendar_event_instance_rsvps \
         WHERE org_id = $1 AND event_id = $2 AND instance_start = $3::timestamptz",
    )
    .bind(org_id)
    .bind(master.id)
    .bind(&key_str)
    .execute(&mut *tx)
    .await?;
    Ok(())
}
