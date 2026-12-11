//! Which occurrence of a series a meetings join targets: the `ConferenceOccurrences` port the
//! meetings join gate consults. The selection over an occurrence list is pure; the database part
//! builds that list from the master, its rule expansion near the asked time, and its exception
//! and tombstone rows.

use std::collections::HashSet;

use achilles_core::meetings::{
    AvailabilityError, BoxFuture, ConferenceOccurrences, EARLY_JOIN_MS, OccurrenceState,
};
use jiff::{SignedDuration, Timestamp, ToSpan as _, tz::TimeZone};
use sqlx::PgPool;
use uuid::Uuid;

use super::conference::achilles_meeting_id;
use super::recurrence::{parse_row_rule, series_start_from_row};
use super::rrule::{Occurrence, SeriesStart, Window, expand};
use super::store::{EventRow, fetch_event_row};
use super::time::{all_day_sort_at, parse_event_date};

/// One occurrence of a series, as the selection sees it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct OccurrenceSpan {
    pub start_ms: i64,
    pub end_ms: i64,
    pub cancelled: bool,
}

/// Picks the occurrence a join at `at_ms` targets from a prepared occurrence list.
///
/// An occurrence's join span is `[start_ms - EARLY_JOIN_MS, end_ms)`. An open occurrence whose
/// span contains `at_ms` wins (the latest start when several do), then a cancelled one, then
/// `SeriesEnded` when the bounded series' last end is at or before `at_ms`, else `None`.
pub(crate) fn select_occurrence(
    occurrences: &[OccurrenceSpan],
    series_last_end_ms: Option<i64>,
    at_ms: i64,
) -> OccurrenceState {
    let containing = |cancelled: bool| {
        occurrences
            .iter()
            .filter(|o| {
                o.cancelled == cancelled
                    && at_ms >= o.start_ms.saturating_sub(EARLY_JOIN_MS)
                    && at_ms < o.end_ms
            })
            .max_by_key(|o| o.start_ms)
    };
    if let Some(o) = containing(false) {
        return OccurrenceState::Open {
            start_ms: o.start_ms,
            end_ms: o.end_ms,
        };
    }
    if let Some(o) = containing(true) {
        return OccurrenceState::Cancelled {
            start_ms: o.start_ms,
            end_ms: o.end_ms,
        };
    }
    if let Some(last_end_ms) = series_last_end_ms
        && at_ms >= last_end_ms
    {
        return OccurrenceState::SeriesEnded;
    }
    OccurrenceState::None
}

fn db_err(err: sqlx::Error) -> AvailabilityError {
    AvailabilityError(err.to_string())
}

fn invalid_err(msg: &str) -> AvailabilityError {
    AvailabilityError(msg.to_owned())
}

/// The calendar-backed `ConferenceOccurrences`: answers from the event, its exceptions and
/// tombstones, expanding the rule only near the asked time.
#[derive(Clone, Debug)]
pub struct PgConferenceOccurrences {
    pool: PgPool,
}

impl PgConferenceOccurrences {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl ConferenceOccurrences for PgConferenceOccurrences {
    fn occurrence_at<'a>(
        &'a self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> BoxFuture<'a, Result<OccurrenceState, AvailabilityError>> {
        Box::pin(async move {
            self.occurrence_at_impl(org_id, calendar_event_id, at_ms)
                .await
        })
    }
}

#[derive(sqlx::FromRow)]
struct ExceptionSpanRow {
    key_ms: i64,
    is_cancelled: bool,
    conference: Option<serde_json::Value>,
    is_all_day: bool,
    start_at_ms: Option<i64>,
    end_at_ms: Option<i64>,
    start_on: Option<String>,
    end_on: Option<String>,
}

fn all_day_span_ms(start_on: &str, end_on: &str) -> Result<(i64, i64), AvailabilityError> {
    let start_on = parse_event_date(start_on).map_err(invalid_err)?;
    let end_on = parse_event_date(end_on).map_err(invalid_err)?;
    let end_exclusive = end_on
        .tomorrow()
        .map_err(|_| invalid_err("stored all-day end is out of range"))?;
    let start_ms = all_day_sort_at(start_on)
        .map_err(invalid_err)?
        .as_millisecond();
    let end_ms = all_day_sort_at(end_exclusive)
        .map_err(invalid_err)?
        .as_millisecond();
    Ok((start_ms, end_ms))
}

fn row_span_ms(row: &ExceptionSpanRow) -> Result<(i64, i64), AvailabilityError> {
    if row.is_all_day {
        let (Some(start_on), Some(end_on)) = (&row.start_on, &row.end_on) else {
            return Err(invalid_err("stored all-day exception dates are missing"));
        };
        all_day_span_ms(start_on, end_on)
    } else {
        let (Some(start_ms), Some(end_ms)) = (row.start_at_ms, row.end_at_ms) else {
            return Err(invalid_err("stored exception times are missing"));
        };
        Ok((start_ms, end_ms))
    }
}

fn occurrence_span_ms(occ: &Occurrence) -> Result<(i64, i64), AvailabilityError> {
    match occ {
        Occurrence::Timed { start, end, .. } => Ok((start.as_millisecond(), end.as_millisecond())),
        Occurrence::AllDay { start_on, end_on } => {
            let end_exclusive = end_on
                .tomorrow()
                .map_err(|_| invalid_err("expanded all-day end is out of range"))?;
            let start_ms = all_day_sort_at(*start_on)
                .map_err(invalid_err)?
                .as_millisecond();
            let end_ms = all_day_sort_at(end_exclusive)
                .map_err(invalid_err)?
                .as_millisecond();
            Ok((start_ms, end_ms))
        }
    }
}

impl PgConferenceOccurrences {
    async fn occurrence_at_impl(
        &self,
        org_id: Uuid,
        calendar_event_id: Uuid,
        at_ms: i64,
    ) -> Result<OccurrenceState, AvailabilityError> {
        let mut conn = self.pool.acquire().await.map_err(db_err)?;
        let Some(addressed) = fetch_event_row(&mut conn, org_id, calendar_event_id, false)
            .await
            .map_err(db_err)?
        else {
            return Ok(OccurrenceState::None);
        };
        let master_id = addressed.series_id.unwrap_or(addressed.id);
        let master: EventRow = if master_id == addressed.id {
            addressed
        } else {
            match fetch_event_row(&mut conn, org_id, master_id, false)
                .await
                .map_err(db_err)?
            {
                Some(master) => master,
                None => return Ok(OccurrenceState::None),
            }
        };

        // A cancelled master (or a cancelled single event, where master is the event itself)
        // has ended at any time; a live single event never blocks a join.
        if master.cancelled_at.is_some() {
            return Ok(OccurrenceState::SeriesEnded);
        }
        if master.rrule.is_none() {
            return Ok(OccurrenceState::None);
        }

        let this_meeting_id = achilles_meeting_id(master.conference.as_ref());
        let exception_rows: Vec<ExceptionSpanRow> = sqlx::query_as(
            "SELECT trunc(extract(epoch FROM recurrence_instance_start) * 1000)::bigint AS key_ms, \
                    (cancelled_at IS NOT NULL) AS is_cancelled, \
                    conference, is_all_day, \
                    trunc(extract(epoch FROM start_at) * 1000)::bigint AS start_at_ms, \
                    trunc(extract(epoch FROM end_at) * 1000)::bigint AS end_at_ms, \
                    to_char(start_on, 'YYYY-MM-DD') AS start_on, \
                    to_char(end_on, 'YYYY-MM-DD') AS end_on \
             FROM calendar_events \
             WHERE org_id = $1 AND series_id = $2 AND recurrence_instance_start IS NOT NULL",
        )
        .bind(org_id)
        .bind(master.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;

        let mut spans: Vec<OccurrenceSpan> = Vec::new();
        let mut replaced_keys: HashSet<i64> = HashSet::with_capacity(exception_rows.len());
        let mut latest_open_exception_end: Option<i64> = None;
        for row in &exception_rows {
            replaced_keys.insert(row.key_ms);
            // An exception row whose conference no longer names this meeting is not this
            // meeting's occurrence.
            let belongs = this_meeting_id.is_some()
                && achilles_meeting_id(row.conference.as_ref()) == this_meeting_id;
            if !belongs {
                continue;
            }
            let (start_ms, end_ms) = row_span_ms(row)?;
            if !row.is_cancelled {
                latest_open_exception_end =
                    Some(latest_open_exception_end.map_or(end_ms, |e| e.max(end_ms)));
            }
            spans.push(OccurrenceSpan {
                start_ms,
                end_ms,
                cancelled: row.is_cancelled,
            });
        }

        let series_start =
            series_start_from_row(&master).map_err(|err| AvailabilityError(err.to_string()))?;
        let rule = parse_row_rule(&master, &series_start)
            .map_err(|err| AvailabilityError(err.to_string()))?;
        let at_ts =
            Timestamp::from_millisecond(at_ms).map_err(|_| invalid_err("at_ms out of range"))?;
        let window = match &series_start {
            SeriesStart::Timed {
                duration_minutes, ..
            } => {
                let two_days = SignedDuration::from_hours(48);
                let back = SignedDuration::from_mins(*duration_minutes)
                    + SignedDuration::from_millis(EARLY_JOIN_MS)
                    + two_days;
                let fwd = SignedDuration::from_millis(EARLY_JOIN_MS) + two_days;
                Window::Instants(at_ts - back, at_ts + fwd)
            }
            SeriesStart::AllDay { start_on, end_on } => {
                let span_days = end_on
                    .since(*start_on)
                    .map_or(0, |s| i64::from(s.get_days()))
                    .max(0);
                let at_date = at_ts.to_zoned(TimeZone::UTC).date();
                let from_on = at_date
                    .checked_sub((span_days + 2).days())
                    .unwrap_or(at_date);
                let to_on = at_date.checked_add(2.days()).unwrap_or(at_date);
                Window::Dates(from_on, to_on)
            }
        };
        for occ in expand(&rule, &series_start, Some(&window)) {
            if replaced_keys.contains(&occ.instance_key().as_millisecond()) {
                continue;
            }
            let (start_ms, end_ms) = occurrence_span_ms(&occ)?;
            spans.push(OccurrenceSpan {
                start_ms,
                end_ms,
                cancelled: false,
            });
        }

        // "Last end" exists only for a bounded series: the master's recurrence_end_at column,
        // extended by a moved last occurrence that still belongs to this meeting.
        let recurrence_end_ms: Option<i64> = sqlx::query_scalar(
            "SELECT trunc(extract(epoch FROM recurrence_end_at) * 1000)::bigint \
             FROM calendar_events WHERE org_id = $1 AND id = $2",
        )
        .bind(org_id)
        .bind(master.id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?
        .flatten();
        let series_last_end_ms = recurrence_end_ms.map(|column_end| {
            latest_open_exception_end.map_or(column_end, |open_end| column_end.max(open_end))
        });

        Ok(select_occurrence(&spans, series_last_end_ms, at_ms))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn open(start_ms: i64, end_ms: i64) -> OccurrenceSpan {
        OccurrenceSpan {
            start_ms,
            end_ms,
            cancelled: false,
        }
    }

    fn cancelled(start_ms: i64, end_ms: i64) -> OccurrenceSpan {
        OccurrenceSpan {
            start_ms,
            end_ms,
            cancelled: true,
        }
    }

    const START: i64 = 10_000_000;
    const END: i64 = START + 3_600_000;

    #[test]
    fn an_open_occurrence_contains_its_span() {
        let spans = [open(START, END)];
        assert_eq!(
            select_occurrence(&spans, None, START),
            OccurrenceState::Open {
                start_ms: START,
                end_ms: END
            }
        );
        assert_eq!(
            select_occurrence(&spans, None, END - 1),
            OccurrenceState::Open {
                start_ms: START,
                end_ms: END
            }
        );
    }

    #[test]
    fn the_early_window_includes_start_minus_15_minutes_and_excludes_end() {
        let spans = [open(START, END)];
        assert_eq!(
            select_occurrence(&spans, None, START - EARLY_JOIN_MS),
            OccurrenceState::Open {
                start_ms: START,
                end_ms: END
            }
        );
        assert_eq!(
            select_occurrence(&spans, None, START - EARLY_JOIN_MS - 1),
            OccurrenceState::None
        );
        assert_eq!(select_occurrence(&spans, None, END), OccurrenceState::None);
    }

    #[test]
    fn a_cancelled_occurrence_contains_its_whole_span_including_the_early_window() {
        let spans = [cancelled(START, END)];
        assert_eq!(
            select_occurrence(&spans, None, START - EARLY_JOIN_MS),
            OccurrenceState::Cancelled {
                start_ms: START,
                end_ms: END
            }
        );
        assert_eq!(
            select_occurrence(&spans, None, START + 60_000),
            OccurrenceState::Cancelled {
                start_ms: START,
                end_ms: END
            }
        );
        assert_eq!(select_occurrence(&spans, None, END), OccurrenceState::None);
    }

    #[test]
    fn open_beats_cancelled_when_both_spans_contain_the_instant() {
        // A moved open occurrence overlapping a cancelled slot (its early window reaches back
        // into the cancelled span) wins.
        let moved = open(START + 1_800_000, START + 5_400_000);
        let spans = [cancelled(START, END), moved];
        assert_eq!(
            select_occurrence(&spans, None, START + 2_000_000),
            OccurrenceState::Open {
                start_ms: START + 1_800_000,
                end_ms: START + 5_400_000
            }
        );
    }

    #[test]
    fn the_latest_start_wins_among_containing_open_occurrences() {
        let spans = [open(START, END), open(START + 600_000, END + 600_000)];
        assert_eq!(
            select_occurrence(&spans, None, START + 700_000),
            OccurrenceState::Open {
                start_ms: START + 600_000,
                end_ms: END + 600_000
            }
        );
    }

    #[test]
    fn between_occurrences_of_an_unbounded_series_is_none() {
        let spans = [open(START, END), open(END + 86_400_000, END + 90_000_000)];
        assert_eq!(
            select_occurrence(&spans, None, END + 43_200_000),
            OccurrenceState::None
        );
    }

    #[test]
    fn at_or_after_the_last_end_is_series_ended_and_before_it_is_none() {
        let spans = [open(START, END)];
        assert_eq!(
            select_occurrence(&spans, Some(END), END),
            OccurrenceState::SeriesEnded
        );
        assert_eq!(
            select_occurrence(&spans, Some(END), END + 60_000),
            OccurrenceState::SeriesEnded
        );
        assert_eq!(
            select_occurrence(&spans, Some(END), START - EARLY_JOIN_MS - 1),
            OccurrenceState::None
        );
    }

    #[test]
    fn an_empty_list_answers_series_ended_only_with_a_last_end() {
        assert_eq!(
            select_occurrence(&[], Some(START), START),
            OccurrenceState::SeriesEnded
        );
        assert_eq!(select_occurrence(&[], None, START), OccurrenceState::None);
        assert_eq!(
            select_occurrence(&[], Some(START), START - 1),
            OccurrenceState::None
        );
    }

    #[test]
    fn a_cancelled_span_still_beats_series_ended_inside_the_series() {
        // The last occurrence was cancelled: inside its span the answer is Cancelled, and only
        // at its end does the bounded series report SeriesEnded.
        let spans = [cancelled(START, END)];
        assert_eq!(
            select_occurrence(&spans, Some(END), END - 1),
            OccurrenceState::Cancelled {
                start_ms: START,
                end_ms: END
            }
        );
        assert_eq!(
            select_occurrence(&spans, Some(END), END),
            OccurrenceState::SeriesEnded
        );
    }
}
