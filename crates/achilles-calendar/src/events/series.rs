//! Whether the event or series behind a scheduled meeting has ended or closed: the
//! `ConferenceSeries` port the meetings join gate and list/detail enrichment consult.
//! One cancelled occurrence never ends a series.

use std::collections::HashMap;

use achilles_core::meetings::{AvailabilityError, BoxFuture, ConferenceSchedule, ConferenceSeries};
use sqlx::PgPool;
use uuid::Uuid;

use super::conference::achilles_meeting_id;
use super::conference_link::is_own_link;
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
    /// Single batched SQL query used by [`Self::schedules`] (exposed for query-plan tests).
    pub const SCHEDULES_SQL: &'static str = "\
        SELECT \
            e.id, \
            (e.series_id IS NOT NULL) AS is_exception, \
            (e.series_id IS NOT NULL AND m.id IS NOT NULL) AS has_master, \
            COALESCE(m.cancelled_at IS NOT NULL, false) AS master_is_cancelled, \
            (e.cancelled_at IS NOT NULL) AS is_cancelled, \
            (e.rrule IS NOT NULL) AS has_rrule, \
            e.is_all_day, \
            e.conference, \
            trunc(extract(epoch FROM e.end_at) * 1000)::bigint AS end_at_ms, \
            to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
            trunc(extract(epoch FROM e.recurrence_end_at) * 1000)::bigint AS recurrence_end_at_ms, \
            exc.max_exc_end_ms \
        FROM calendar_events e \
        LEFT JOIN calendar_events m \
            ON e.series_id IS NOT NULL \
           AND m.org_id = e.org_id \
           AND m.id = e.series_id \
        LEFT JOIN LATERAL ( \
            SELECT max( \
                CASE \
                    WHEN ex.is_all_day THEN \
                        trunc(extract(epoch FROM ((ex.end_on + 2)::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint \
                    ELSE \
                        trunc(extract(epoch FROM ex.end_at) * 1000)::bigint \
                END \
            ) AS max_exc_end_ms \
            FROM calendar_events ex \
            WHERE e.series_id IS NULL \
              AND e.rrule IS NOT NULL \
              AND e.recurrence_end_at IS NOT NULL \
              AND e.cancelled_at IS NULL \
              AND e.conference->>'provider' = 'achilles' \
              AND jsonb_typeof(e.conference->'joinUrl') = 'string' \
              AND jsonb_typeof(e.conference->'meetingId') = 'string' \
              AND ex.org_id = e.org_id \
              AND ex.series_id = e.id \
              AND ex.series_id IS NOT NULL \
              AND ex.recurrence_instance_start IS NOT NULL \
              AND ex.cancelled_at IS NULL \
              AND ex.conference->>'provider' = 'achilles' \
              AND jsonb_typeof(ex.conference->'joinUrl') = 'string' \
              AND lower(ex.conference->>'meetingId') = lower(e.conference->>'meetingId') \
        ) exc ON true \
        WHERE e.org_id = $1 AND e.id = ANY($2)";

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
            let map = self.schedules_impl(org_id, &[calendar_event_id]).await?;
            let sched = map
                .get(&calendar_event_id)
                .copied()
                .unwrap_or(ConferenceSchedule::Closed);
            Ok(sched.is_join_refused(at_ms))
        })
    }

    fn schedules<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError>> {
        Box::pin(async move { self.schedules_impl(org_id, calendar_event_ids).await })
    }
}

#[derive(sqlx::FromRow)]
struct ScheduleRow {
    id: Uuid,
    is_exception: bool,
    has_master: bool,
    master_is_cancelled: bool,
    is_cancelled: bool,
    has_rrule: bool,
    is_all_day: bool,
    conference: Option<serde_json::Value>,
    end_at_ms: Option<i64>,
    end_on: Option<String>,
    recurrence_end_at_ms: Option<i64>,
    max_exc_end_ms: Option<i64>,
}

fn all_day_end_ms(end_on: &str) -> Result<i64, AvailabilityError> {
    let end_on = parse_event_date(end_on).map_err(invalid_err)?;
    // All-day events end at (end_on + 2 days) 00:00:00.000Z everywhere to match
    // `compute_recurrence_end_at` and cover UTC-12..UTC+14.
    let end_exclusive = end_on
        .tomorrow()
        .and_then(|d| d.tomorrow())
        .map_err(|_| invalid_err("stored all-day end is out of range"))?;
    all_day_sort_at(end_exclusive)
        .map_err(invalid_err)
        .map(|ended| ended.as_millisecond())
}

fn row_own_end_ms(row: &ScheduleRow) -> Result<i64, AvailabilityError> {
    if row.is_all_day {
        let Some(end_on) = &row.end_on else {
            return Err(invalid_err("stored all-day end is missing"));
        };
        all_day_end_ms(end_on)
    } else {
        row.end_at_ms
            .ok_or_else(|| invalid_err("stored event end is missing"))
    }
}

impl PgConferenceSeries {
    async fn schedules_impl(
        &self,
        org_id: Uuid,
        calendar_event_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, ConferenceSchedule>, AvailabilityError> {
        if calendar_event_ids.is_empty() {
            return Ok(HashMap::new());
        }
        let rows: Vec<ScheduleRow> = sqlx::query_as(Self::SCHEDULES_SQL)
            .bind(org_id)
            .bind(calendar_event_ids)
            .fetch_all(&self.pool)
            .await
            .map_err(db_err)?;

        let mut out = HashMap::with_capacity(calendar_event_ids.len());
        for row in rows {
            let sched = if row.is_exception {
                if !row.has_master
                    || row.master_is_cancelled
                    || row.is_cancelled
                    || !is_own_link(row.id, row.conference.as_ref())
                {
                    ConferenceSchedule::Closed
                } else {
                    let end_ms = row_own_end_ms(&row)?;
                    ConferenceSchedule::EndsAt { end_ms }
                }
            } else if !row.has_rrule {
                if row.is_cancelled {
                    ConferenceSchedule::Closed
                } else {
                    let end_ms = row_own_end_ms(&row)?;
                    ConferenceSchedule::EndsAt { end_ms }
                }
            } else if row.is_cancelled {
                ConferenceSchedule::Closed
            } else if let Some(recurrence_end_at_ms) = row.recurrence_end_at_ms {
                let mut end_ms = recurrence_end_at_ms;
                if achilles_meeting_id(row.conference.as_ref()).is_some()
                    && let Some(exc) = row.max_exc_end_ms
                {
                    end_ms = end_ms.max(exc);
                }
                ConferenceSchedule::EndsAt { end_ms }
            } else {
                ConferenceSchedule::Unbounded
            };
            out.insert(row.id, sched);
        }

        for &id in calendar_event_ids {
            out.entry(id).or_insert(ConferenceSchedule::Closed);
        }
        Ok(out)
    }
}
