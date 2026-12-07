//! Calendar `NotificationSource` implementation (`key = "calendar"`).
//!
//! Consumes `calendar.rsvp_updated`, `calendar.time_proposed`, and `calendar.reminder_due`
//! (`consumer_only` outbox events) and checks target visibility through `event_access`.

use std::collections::HashMap;

use achilles_auth::OrgRole;
use achilles_calendar::Caller;
use achilles_calendar::events::visibility::{EventAccess, event_access};
use achilles_notify::{
    BoxFuture, Draft, NotificationSource, SourceAction, SourceError, SourceEvent, TargetRef,
    Viewer, trim_preview,
};
use serde::Deserialize;
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::chat_source::parse_payload;

const CALENDAR_EVENT_TYPES: &[&str] = &[
    "calendar.rsvp_updated",
    "calendar.time_proposed",
    "calendar.reminder_due",
];

/// Notification source for calendar RSVP answers, time proposals, and reminders.
pub(crate) struct CalendarNotificationSource {
    pool: PgPool,
}

impl CalendarNotificationSource {
    pub(crate) fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RsvpUpdatedPayload {
    event_id: Uuid,
    series_id: Option<Uuid>,
    instance_start: Option<String>,
    responder_id: Uuid,
    rsvp: String,
    title: String,
    seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimeProposedPayload {
    event_id: Uuid,
    series_id: Option<Uuid>,
    instance_start: Option<String>,
    responder_id: Uuid,
    title: String,
    seq: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReminderDuePayload {
    event_id: Uuid,
    occurrence_event_id: Option<Uuid>,
    instance_start: Option<String>,
    start_at: String,
    title: String,
}

#[derive(sqlx::FromRow)]
struct VisibilityRow {
    id: Uuid,
    organizer_id: Uuid,
    layer: String,
    visibility: String,
    is_attendee: bool,
    caller_in_team: bool,
}

impl NotificationSource for CalendarNotificationSource {
    fn key(&self) -> &'static str {
        "calendar"
    }

    fn event_types(&self) -> &'static [&'static str] {
        CALENDAR_EVENT_TYPES
    }

    fn on_event<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        event: &'a SourceEvent<'a>,
    ) -> BoxFuture<'a, Result<Vec<SourceAction>, SourceError>> {
        Box::pin(async move {
            match event.event_type {
                "calendar.rsvp_updated" => on_rsvp_updated(event),
                "calendar.time_proposed" => on_time_proposed(event),
                "calendar.reminder_due" => on_reminder_due(event),
                _ => Ok(Vec::new()),
            }
        })
    }

    fn visible<'a>(
        &'a self,
        viewer: &'a Viewer,
        targets: &'a [TargetRef],
    ) -> BoxFuture<'a, Result<Vec<bool>, SourceError>> {
        Box::pin(async move {
            let mut ids = Vec::new();
            for target in targets {
                if target.target_type == "calendar_event"
                    && !target.id.is_nil()
                    && !ids.contains(&target.id)
                {
                    ids.push(target.id);
                }
            }
            if ids.is_empty() {
                return Ok(vec![false; targets.len()]);
            }

            let rows: Vec<VisibilityRow> = sqlx::query_as(
                "SELECT e.id, e.organizer_id, e.layer, e.visibility, \
                        EXISTS ( \
                            SELECT 1 FROM calendar_event_attendees a \
                            WHERE a.event_id = e.id AND a.user_id = $2 \
                        ) AS is_attendee, \
                        ( \
                            e.team_id IS NOT NULL \
                            AND e.layer = 'team' \
                            AND e.visibility = 'default' \
                            AND EXISTS ( \
                                SELECT 1 FROM team_members tm \
                                WHERE tm.org_id = e.org_id AND tm.team_id = e.team_id AND tm.user_id = $2 \
                            ) \
                        ) AS caller_in_team \
                 FROM calendar_events e \
                 WHERE e.org_id = $1 AND e.id = ANY($3)",
            )
            .bind(viewer.org_id)
            .bind(viewer.user_id)
            .bind(&ids)
            .fetch_all(&self.pool)
            .await
            .map_err(|e| SourceError::Other(e.to_string()))?;

            let caller = Caller {
                user_id: viewer.user_id,
                org_id: viewer.org_id,
                role: if viewer.is_guest {
                    OrgRole::Guest
                } else {
                    OrgRole::Member
                },
                request_id: None,
            };

            let by_id: HashMap<Uuid, bool> = rows
                .into_iter()
                .map(|r| {
                    let allowed = event_access(
                        &caller,
                        r.organizer_id,
                        r.is_attendee,
                        &r.layer,
                        &r.visibility,
                        r.caller_in_team,
                    ) == EventAccess::Full;
                    (r.id, allowed)
                })
                .collect();

            Ok(targets
                .iter()
                .map(|t| {
                    if t.target_type == "calendar_event" && !t.id.is_nil() {
                        by_id.get(&t.id).copied().unwrap_or(false)
                    } else {
                        false
                    }
                })
                .collect())
        })
    }
}

fn on_rsvp_updated(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let payload: RsvpUpdatedPayload = parse_payload(event)?;
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "calendar.rsvp_updated is missing target".to_owned(),
    })?;
    let verb = match payload.rsvp.as_str() {
        "accepted" => "Accepted",
        "tentative" => "Tentative",
        "declined" => "Declined",
        other => {
            return Err(SourceError::Payload {
                event_type: event.event_type.to_owned(),
                reason: format!("unknown rsvp: {other}"),
            });
        }
    };
    let preview = trim_preview(&format!("{verb}: {}", payload.title));
    let key_part = payload.instance_start.as_deref().unwrap_or("series");

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "calendar_rsvp",
        actor_id: Some(payload.responder_id),
        target: TargetRef {
            target_type: "calendar_event".to_owned(),
            id: payload.event_id,
            parent_id: payload.series_id,
        },
        preview,
        group_key: Some(format!(
            "rsvp:{}:{key_part}:{}",
            payload.event_id, payload.responder_id
        )),
        group_seq: Some(payload.seq),
        once: false,
    })])
}

fn on_time_proposed(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let payload: TimeProposedPayload = parse_payload(event)?;
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "calendar.time_proposed is missing target".to_owned(),
    })?;
    let preview = trim_preview(&format!("New time proposed: {}", payload.title));
    let key_part = payload.instance_start.as_deref().unwrap_or("series");

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "calendar_time_proposed",
        actor_id: Some(payload.responder_id),
        target: TargetRef {
            target_type: "calendar_event".to_owned(),
            id: payload.event_id,
            parent_id: payload.series_id,
        },
        preview,
        group_key: Some(format!(
            "proposal:{}:{key_part}:{}",
            payload.event_id, payload.responder_id
        )),
        group_seq: Some(payload.seq),
        once: false,
    })])
}

fn on_reminder_due(event: &SourceEvent<'_>) -> Result<Vec<SourceAction>, SourceError> {
    let payload: ReminderDuePayload = parse_payload(event)?;
    let recipient = event.target.ok_or_else(|| SourceError::Payload {
        event_type: event.event_type.to_owned(),
        reason: "calendar.reminder_due is missing target".to_owned(),
    })?;
    let preview = trim_preview(&payload.title);
    let key_part = payload.instance_start.as_deref().unwrap_or("single");
    let (target_id, parent_id) = match payload.occurrence_event_id {
        Some(ex_id) => (ex_id, Some(payload.event_id)),
        None => (payload.event_id, None),
    };

    Ok(vec![SourceAction::Notify(Draft {
        recipient,
        kind: "calendar_reminder",
        actor_id: None,
        target: TargetRef {
            target_type: "calendar_event".to_owned(),
            id: target_id,
            parent_id,
        },
        preview,
        group_key: Some(format!(
            "reminder:{}:{key_part}:{}",
            payload.event_id, payload.start_at
        )),
        group_seq: None,
        once: true,
    })])
}
