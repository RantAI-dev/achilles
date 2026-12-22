//! Finds open scheduled meetings whose calendar event row is missing in the same org,
//! for the startup repair pass. Kept in `achilles-server` so `achilles-meetings` and
//! `achilles-calendar` keep their table boundaries.

use achilles_core::meetings::{BoxFuture, ConferenceError, LeftoverMeeting, LeftoverMeetingFinder};
use sqlx::{PgPool, Row};
use uuid::Uuid;

/// Queries `meetings` against `calendar_events` in one statement using the partial
/// unique index on open calendar-backed meetings and `(org_id, id)` on events.
#[derive(Clone, Debug)]
pub struct PgLeftoverMeetingFinder {
    pool: PgPool,
}

impl PgLeftoverMeetingFinder {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl LeftoverMeetingFinder for PgLeftoverMeetingFinder {
    fn find_batch<'a>(
        &'a self,
        after: Option<(Uuid, Uuid)>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<LeftoverMeeting>, ConferenceError>> {
        Box::pin(async move {
            if limit <= 0 {
                return Ok(Vec::new());
            }
            let rows = match after {
                None => {
                    sqlx::query(
                        "SELECT m.org_id, m.id, m.calendar_event_id \
                         FROM meetings m \
                         WHERE m.calendar_event_id IS NOT NULL \
                           AND m.org_id IS NOT NULL \
                           AND m.kind = 'scheduled' \
                           AND m.status <> 'ended' \
                           AND m.cancelled_at IS NULL \
                           AND NOT EXISTS ( \
                               SELECT 1 FROM calendar_events e \
                               WHERE e.org_id = m.org_id AND e.id = m.calendar_event_id \
                           ) \
                         ORDER BY m.org_id ASC, m.calendar_event_id ASC \
                         LIMIT $1",
                    )
                    .bind(limit)
                    .fetch_all(&self.pool)
                    .await
                }
                Some((after_org_id, after_event_id)) => {
                    sqlx::query(
                        "SELECT m.org_id, m.id, m.calendar_event_id \
                         FROM meetings m \
                         WHERE m.calendar_event_id IS NOT NULL \
                           AND m.org_id IS NOT NULL \
                           AND m.kind = 'scheduled' \
                           AND m.status <> 'ended' \
                           AND m.cancelled_at IS NULL \
                           AND (m.org_id, m.calendar_event_id) > ($1, $2) \
                           AND NOT EXISTS ( \
                               SELECT 1 FROM calendar_events e \
                               WHERE e.org_id = m.org_id AND e.id = m.calendar_event_id \
                           ) \
                         ORDER BY m.org_id ASC, m.calendar_event_id ASC \
                         LIMIT $3",
                    )
                    .bind(after_org_id)
                    .bind(after_event_id)
                    .bind(limit)
                    .fetch_all(&self.pool)
                    .await
                }
            }
            .map_err(|err| ConferenceError::Internal {
                retry: achilles_db::retry_class(&err),
                message: err.to_string(),
            })?;

            let mut out = Vec::with_capacity(rows.len());
            for row in rows {
                let err_map = |err: sqlx::Error| ConferenceError::Internal {
                    retry: achilles_db::retry_class(&err),
                    message: err.to_string(),
                };
                out.push(LeftoverMeeting {
                    org_id: row.try_get("org_id").map_err(err_map)?,
                    meeting_id: row.try_get("id").map_err(err_map)?,
                    calendar_event_id: row.try_get("calendar_event_id").map_err(err_map)?,
                });
            }
            Ok(out)
        })
    }
}
