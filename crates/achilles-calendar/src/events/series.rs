//! Whether the series behind a scheduled meeting has ended: the `ConferenceSeries` port the
//! meetings join gate consults. The answer is one question about the whole series; one
//! cancelled occurrence never ends it.

use achilles_core::meetings::{AvailabilityError, BoxFuture, ConferenceSeries};
use sqlx::PgPool;
use uuid::Uuid;

use super::conference::achilles_meeting_id;
use super::conference_link::is_own_link;
use super::store::fetch_event_row;
use super::time::{all_day_sort_at, parse_event_date};

fn db_err(err: sqlx::Error) -> AvailabilityError {
    AvailabilityError(err.to_string())
}

fn invalid_err(msg: &str) -> AvailabilityError {
    AvailabilityError(msg.to_owned())
}

/// The calendar-backed `ConferenceSeries`.
#[derive(Clone, Debug)]
pub struct PgConferenceSeries {
    pool: PgPool,
}

impl PgConferenceSeries {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl ConferenceSeries for PgConferenceSeries {
    fn series_ended<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> BoxFuture<'a, Result<bool, AvailabilityError>> {
        Box::pin(async move {
            self.series_ended_impl(org_id, calendar_event_id, at_ms)
                .await
        })
    }
}

#[derive(sqlx::FromRow)]
struct OpenExceptionRow {
    conference: Option<serde_json::Value>,
    is_all_day: bool,
    end_at_ms: Option<i64>,
    end_on: Option<String>,
}

fn all_day_end_ms(end_on: &str) -> Result<i64, AvailabilityError> {
    let end_on = parse_event_date(end_on).map_err(invalid_err)?;
    let end_exclusive = end_on
        .tomorrow()
        .map_err(|_| invalid_err("stored all-day end is out of range"))?;
    all_day_sort_at(end_exclusive)
        .map_err(invalid_err)
        .map(|ended| ended.as_millisecond())
}

fn open_exception_end_ms(row: &OpenExceptionRow) -> Result<i64, AvailabilityError> {
    if row.is_all_day {
        let Some(end_on) = &row.end_on else {
            return Err(invalid_err("stored all-day exception end is missing"));
        };
        all_day_end_ms(end_on)
    } else {
        row.end_at_ms
            .ok_or_else(|| invalid_err("stored exception end is missing"))
    }
}

impl PgConferenceSeries {
    async fn series_ended_impl(
        &self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> Result<bool, AvailabilityError> {
        let mut conn = self.pool.acquire().await.map_err(db_err)?;
        let Some(addressed) = fetch_event_row(&mut conn, org_id, calendar_event_id, false)
            .await
            .map_err(db_err)?
        else {
            // The event row is gone (deleting a team deletes its events and calls no
            // provisioner), so an idle join into its meeting is refused.
            return Ok(true);
        };
        // An exception row answers for itself: it has ended when the row is cancelled
        // or no longer stores its own meeting's link, and otherwise not at all, as a
        // single event does. The master checks below still run first.
        let exception_ended = addressed.series_id.map(|_| {
            addressed.cancelled_at.is_some()
                || !is_own_link(addressed.id, addressed.conference.as_ref())
        });
        let master_id = addressed.series_id.unwrap_or(addressed.id);
        let master = if master_id == addressed.id {
            addressed
        } else {
            match fetch_event_row(&mut conn, org_id, master_id, false)
                .await
                .map_err(db_err)?
            {
                Some(master) => master,
                None => return Ok(true),
            }
        };

        if master.cancelled_at.is_some() {
            return Ok(true);
        }
        if let Some(ended) = exception_ended {
            return Ok(ended);
        }
        if master.rrule.is_none() {
            // A single event that is not cancelled has not ended.
            return Ok(false);
        }

        // Only a bounded series has a last end: the master's recurrence_end_at column, which
        // a "this and following" cancel caps. An unbounded series never finishes.
        let column_end_ms: Option<i64> = sqlx::query_scalar(
            "SELECT trunc(extract(epoch FROM recurrence_end_at) * 1000)::bigint \
             FROM calendar_events WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(master.id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
        .flatten();
        let Some(column_end_ms) = column_end_ms else {
            return Ok(false);
        };
        if at_ms < column_end_ms {
            return Ok(false);
        }

        // A moved last occurrence can end after the rule's last end, as before: an open
        // exception that still names this meeting extends the series end.
        let this_meeting_id = achilles_meeting_id(master.conference.as_ref());
        let exception_rows: Vec<OpenExceptionRow> = sqlx::query_as(
            "SELECT conference, is_all_day, \
                    trunc(extract(epoch FROM end_at) * 1000)::bigint AS end_at_ms, \
                    to_char(end_on, 'YYYY-MM-DD') AS end_on \
             FROM calendar_events \
             WHERE org_id = $1 AND series_id = $2 \
               AND recurrence_instance_start IS NOT NULL AND cancelled_at IS NULL",
        )
        .bind(org_id)
        .bind(master.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
        let mut last_end_ms = column_end_ms;
        for row in &exception_rows {
            let belongs = this_meeting_id.is_some()
                && achilles_meeting_id(row.conference.as_ref()) == this_meeting_id;
            if !belongs {
                continue;
            }
            last_end_ms = last_end_ms.max(open_exception_end_ms(row)?);
        }
        Ok(at_ms >= last_end_ms)
    }
}
