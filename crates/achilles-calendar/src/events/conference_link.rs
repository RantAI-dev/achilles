//! Conference-link storage rules shared by the master add/remove endpoints and split provisioning.

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::validate::ValidatedEvent;

/// Returns the `meetingId` when `conference` is an Achilles-linked conference object
/// (`{ provider: "achilles", meetingId: <uuid>, joinUrl: <string> }`).
pub(crate) fn achilles_meeting_id(conference: Option<&Value>) -> Option<Uuid> {
    let map = conference?.as_object()?;
    if map.get("provider").and_then(Value::as_str) != Some("achilles") {
        return None;
    }
    let _join_url = map.get("joinUrl").and_then(Value::as_str)?;
    let raw_id = map.get("meetingId").and_then(Value::as_str)?;
    Uuid::parse_str(raw_id).ok()
}

/// The `meetingId` when `conference` is the row's own Achilles link, stored by row
/// `row_id` as `{ provider: "achilles", meetingId, joinUrl, occurrenceEventId: row_id }`.
/// Every other Achilles link is the series' meeting, including on a tombstone that still
/// names an earlier one.
pub(crate) fn own_meeting_id(row_id: Uuid, conference: Option<&Value>) -> Option<Uuid> {
    let own_id = row_id.to_string();
    let map = conference?.as_object()?;
    if map.get("occurrenceEventId").and_then(Value::as_str) != Some(own_id.as_str()) {
        return None;
    }
    achilles_meeting_id(conference)
}

/// Whether `conference` is row `row_id`'s own Achilles link (see [`own_meeting_id`]).
pub(crate) fn is_own_link(row_id: Uuid, conference: Option<&Value>) -> bool {
    own_meeting_id(row_id, conference).is_some()
}

/// Strips an Achilles link from an out-of-office result; another provider's link stays.
pub(super) fn strip_achilles_conference_for_ooo(valid: &mut ValidatedEvent) {
    if valid.kind == "ooo" && achilles_meeting_id(valid.conference.as_ref()).is_some() {
        valid.conference = None;
    }
}

/// Stores `new_conference` on the master and on series rows that still follow the master's
/// previous value or carry any Achilles link, except `ooo` rows and rows carrying their
/// own meeting's link, which names a different meeting and stays put. A row dropped from
/// a linked series (null while the master held a link) and a row switched to another
/// provider stay put; on a first add the previous value is null, so plain rows match it.
pub(super) async fn store_series_conference(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
    previous: Option<&Value>,
    new_conference: &Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE calendar_events \
         SET conference = $4, updated_at = now() \
         WHERE org_id = $1 AND (id = $2 OR (series_id = $2 AND kind <> 'ooo' AND \
             NOT (conference->>'provider' = 'achilles' \
                  AND conference->>'occurrenceEventId' IS NOT DISTINCT FROM id::text) AND \
             (conference IS NOT DISTINCT FROM $3::jsonb OR \
              (conference->>'provider' = 'achilles' \
               AND conference->>'meetingId' IS NOT NULL \
               AND conference->>'joinUrl' IS NOT NULL))))",
    )
    .bind(org_id)
    .bind(master_id)
    .bind(previous)
    .bind(new_conference)
    .execute(conn)
    .await?;
    Ok(())
}

/// Clears the master and only series rows whose Achilles `meetingId` is the removed one;
/// another provider's link on an exception survives.
pub(super) async fn clear_series_conference_for_meeting(
    conn: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
    meeting_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE calendar_events \
         SET conference = NULL, updated_at = now() \
         WHERE org_id = $1 AND (id = $2 OR (series_id = $2 \
             AND conference->>'provider' = 'achilles' \
             AND conference->>'meetingId' = $3))",
    )
    .bind(org_id)
    .bind(master_id)
    .bind(meeting_id.to_string())
    .execute(conn)
    .await?;
    Ok(())
}
