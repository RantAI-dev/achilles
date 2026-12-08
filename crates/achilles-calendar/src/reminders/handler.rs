//! Scheduled job handler for `calendar.reminder`.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::Duration;

use achilles_db::jobs::{
    DueJob, JobContext, JobError, JobRegistry, JobRegistryError, ScheduledJobHandler,
};
use achilles_db::outbox::{DeliveryMode, NewOutboxEvent, insert_outbox_event};
use jiff::Timestamp;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::KIND_CALENDAR_REMINDER;
use super::schedule::{
    ReminderEventRow, fetch_reminder_event, fetch_series_children, occurrence_start_end,
    recompute_event_reminder_at, row_start_end, series_start_from_row,
};
use crate::events::rrule::{occurrence_at_key, parse_stored_rule};
use crate::events::rsvp_state::{OccurrenceRef, effective_rsvps};
use crate::events::store::load_caller_tz;

const JOB_TIMEOUT: Duration = Duration::from_secs(10);

/// Registers `calendar.reminder` on `registry`.
pub fn register_job_handlers(registry: JobRegistry) -> Result<JobRegistry, JobRegistryError> {
    registry.register(Arc::new(CalendarReminderHandler))
}

/// Handler for `calendar.reminder` scheduled jobs.
#[derive(Clone, Copy, Debug, Default)]
pub struct CalendarReminderHandler;

impl ScheduledJobHandler for CalendarReminderHandler {
    fn kind(&self) -> &'static str {
        KIND_CALENDAR_REMINDER
    }

    fn timeout(&self) -> Duration {
        JOB_TIMEOUT
    }

    fn run<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        job: &'a DueJob,
        ctx: &'a JobContext,
    ) -> achilles_db::BoxFuture<'a, Result<(), JobError>> {
        Box::pin(async move { run_reminder(conn, job, ctx).await })
    }
}

struct ParsedPayload {
    event_id: Uuid,
    instance_start: Option<String>,
    start_at: String,
    start_ts: Timestamp,
}

fn parse_payload(val: &Value) -> Result<ParsedPayload, JobError> {
    let event_id = val
        .get("eventId")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| JobError::Permanent("missing or invalid eventId".to_owned()))?;
    let instance_start = match val.get("instanceStart") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err(JobError::Permanent("invalid instanceStart".to_owned())),
    };
    let start_at = val
        .get("startAt")
        .and_then(Value::as_str)
        .ok_or_else(|| JobError::Permanent("missing startAt".to_owned()))?
        .to_owned();
    let start_ts: Timestamp = start_at
        .parse()
        .map_err(|_| JobError::Permanent("invalid startAt timestamp".to_owned()))?;
    Ok(ParsedPayload {
        event_id,
        instance_start,
        start_at,
        start_ts,
    })
}

struct LiveOccurrence {
    occurrence_event_id: Option<Uuid>,
    aggregate_id: Uuid,
    title: String,
    rsvp_ref: OccurrenceRef,
}

async fn resolve_live_occurrence(
    conn: &mut PgConnection,
    org_id: Uuid,
    event: &ReminderEventRow,
    payload: &ParsedPayload,
    now_ts: Timestamp,
) -> Result<Option<LiveOccurrence>, JobError> {
    let org_tz = load_caller_tz(conn, org_id, event.organizer_id)
        .await
        .map_err(|e| JobError::Retry(e.to_string()))?;

    let Some(key_str) = payload.instance_start.as_deref() else {
        if event.rrule.is_some() {
            return Ok(None);
        }
        let Some((start_ts, end_ts)) = row_start_end(event, &org_tz) else {
            return Ok(None);
        };
        if start_ts != payload.start_ts || end_ts <= now_ts {
            return Ok(None);
        }
        return Ok(Some(LiveOccurrence {
            occurrence_event_id: None,
            aggregate_id: event.id,
            title: event.title.clone(),
            rsvp_ref: OccurrenceRef::Event(event.id),
        }));
    };

    let Some(raw_rrule) = event.rrule.as_deref() else {
        return Ok(None);
    };
    let Ok(key_ts) = key_str.parse::<Timestamp>() else {
        return Ok(None);
    };
    let children = fetch_series_children(conn, org_id, event.id)
        .await
        .map_err(|e| JobError::Retry(e.to_string()))?;

    if let Some(child) = children.iter().find(|c| {
        c.recurrence_instance_start
            .as_deref()
            .and_then(|s| s.parse::<Timestamp>().ok())
            == Some(key_ts)
    }) {
        if child.cancelled_at.is_some() || child.kind == "ooo" {
            return Ok(None);
        }
        let Some((start_ts, end_ts)) = row_start_end(child, &org_tz) else {
            return Ok(None);
        };
        if start_ts != payload.start_ts || end_ts <= now_ts {
            return Ok(None);
        }
        return Ok(Some(LiveOccurrence {
            occurrence_event_id: Some(child.id),
            aggregate_id: child.id,
            title: child.title.clone(),
            rsvp_ref: OccurrenceRef::Event(child.id),
        }));
    }

    let Some(series_start) = series_start_from_row(event) else {
        return Ok(None);
    };
    let Ok(rule) = parse_stored_rule(raw_rrule, &series_start, event.room_id.is_some()) else {
        return Ok(None);
    };
    let Some(occ) = occurrence_at_key(&rule, &series_start, key_ts) else {
        return Ok(None);
    };
    let Some((start_ts, end_ts)) = occurrence_start_end(&occ, &org_tz) else {
        return Ok(None);
    };
    if start_ts != payload.start_ts || end_ts <= now_ts {
        return Ok(None);
    }

    Ok(Some(LiveOccurrence {
        occurrence_event_id: None,
        aggregate_id: event.id,
        title: event.title.clone(),
        rsvp_ref: OccurrenceRef::Virtual {
            master_id: event.id,
            instance_key: key_ts,
        },
    }))
}

async fn run_reminder(
    conn: &mut PgConnection,
    job: &DueJob,
    ctx: &JobContext,
) -> Result<(), JobError> {
    let payload = parse_payload(&job.payload)?;
    let now_ts = Timestamp::from_millisecond(ctx.now_ms)
        .map_err(|_| JobError::Permanent("invalid ctx.now_ms".to_owned()))?;

    // Plain SELECTs only so event transactions holding calendar_events locks can schedule/cancel without deadlock (D9).
    let Some(event) = fetch_reminder_event(conn, job.org_id, payload.event_id)
        .await
        .map_err(|e| JobError::Retry(e.to_string()))?
    else {
        return Ok(());
    };
    if event.cancelled_at.is_some()
        || event.kind == "ooo"
        || event.reminder_minutes.is_none()
        || event.series_id.is_some()
    {
        return Ok(());
    }

    let Some(live) = resolve_live_occurrence(conn, job.org_id, &event, &payload, now_ts).await?
    else {
        recompute_event_reminder_at(conn, job.org_id, event.id, ctx.now_ms, ctx.now_ms)
            .await
            .map_err(|e| JobError::Retry(e.to_string()))?;
        return Ok(());
    };

    let rsvps = effective_rsvps(conn, job.org_id, live.rsvp_ref)
        .await
        .map_err(|e| JobError::Retry(e.to_string()))?;
    let mut recipients = BTreeSet::new();
    recipients.insert(event.organizer_id);
    for r in rsvps {
        if r.rsvp != "declined" {
            recipients.insert(r.user_id);
        }
    }

    let outbox_payload = json!({
        "eventId": event.id,
        "occurrenceEventId": live.occurrence_event_id,
        "instanceStart": payload.instance_start,
        "startAt": payload.start_at,
        "title": live.title,
    });

    for recipient in recipients {
        insert_outbox_event(
            conn,
            &NewOutboxEvent {
                id: Uuid::now_v7(),
                org_id: Some(job.org_id),
                event_type: "calendar.reminder_due".to_owned(),
                aggregate_type: "calendar_event".to_owned(),
                aggregate_id: live.aggregate_id,
                delivery_mode: DeliveryMode::ConsumerOnly,
                target: Some((job.org_id, recipient)),
                payload: outbox_payload.clone(),
            },
        )
        .await
        .map_err(|e| JobError::Retry(e.to_string()))?;
    }

    let after_ms = payload.start_ts.as_millisecond().max(ctx.now_ms);
    recompute_event_reminder_at(conn, job.org_id, event.id, after_ms, ctx.now_ms)
        .await
        .map_err(|e| JobError::Retry(e.to_string()))?;
    Ok(())
}
