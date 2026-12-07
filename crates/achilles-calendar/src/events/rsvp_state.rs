//! The effective answer of each attendee for one occurrence (rule E in the RSVP plan): an exception
//! row or a single event answers with its own attendee rows; a virtual occurrence of a series answers
//! with the master's attendee rows, where the user's `calendar_event_instance_rsvps` row for that
//! occurrence, when present, replaces both the answer and the proposal.

use jiff::Timestamp;
use sqlx::PgConnection;
use uuid::Uuid;

use super::time::format_timestamp_ms;

/// The occurrence whose answers are read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OccurrenceRef {
    /// A single event or an exception row: its own attendee rows.
    Event(Uuid),
    /// One virtual occurrence of a series master, by its instance key.
    Virtual {
        master_id: Uuid,
        instance_key: Timestamp,
    },
}

/// One attendee's effective answer for an occurrence. Instants are RFC 3339 with milliseconds.
#[derive(Clone, Debug, PartialEq, Eq, sqlx::FromRow)]
pub struct EffectiveRsvp {
    pub user_id: Uuid,
    pub rsvp: String,
    pub proposed_start_at: Option<String>,
    pub proposed_end_at: Option<String>,
}

/// Every attendee of `occurrence` (the organizer included) with their effective answer, by user id.
pub async fn effective_rsvps(
    conn: &mut PgConnection,
    org_id: Uuid,
    occurrence: OccurrenceRef,
) -> Result<Vec<EffectiveRsvp>, sqlx::Error> {
    match occurrence {
        OccurrenceRef::Event(event_id) => {
            sqlx::query_as(
                "SELECT a.user_id, a.rsvp, \
                        to_char(a.proposed_start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_start_at, \
                        to_char(a.proposed_end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_end_at \
                 FROM calendar_event_attendees a \
                 WHERE a.org_id = $1 AND a.event_id = $2 \
                 ORDER BY a.user_id ASC",
            )
            .bind(org_id)
            .bind(event_id)
            .fetch_all(&mut *conn)
            .await
        }
        OccurrenceRef::Virtual {
            master_id,
            instance_key,
        } => {
            // The instance row replaces the answer and the proposal together, so a row that answers
            // without proposing hides the series-level proposal.
            sqlx::query_as(
                "SELECT a.user_id, COALESCE(i.rsvp, a.rsvp) AS rsvp, \
                        to_char(CASE WHEN i.id IS NULL THEN a.proposed_start_at ELSE i.proposed_start_at END \
                                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_start_at, \
                        to_char(CASE WHEN i.id IS NULL THEN a.proposed_end_at ELSE i.proposed_end_at END \
                                AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS proposed_end_at \
                 FROM calendar_event_attendees a \
                 LEFT JOIN calendar_event_instance_rsvps i \
                   ON i.event_id = a.event_id AND i.user_id = a.user_id \
                  AND i.instance_start = $3::timestamptz \
                 WHERE a.org_id = $1 AND a.event_id = $2 \
                 ORDER BY a.user_id ASC",
            )
            .bind(org_id)
            .bind(master_id)
            .bind(format_timestamp_ms(instance_key))
            .fetch_all(&mut *conn)
            .await
        }
    }
}
