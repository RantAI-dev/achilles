//! Single events and live exceptions of one `GET /v1/calendar/events` page. A stale tombstone (a
//! cancelled occurrence whose slot its master no longer has) is dropped here, so the rows behind
//! it are read on, and the page's `has_more` and cursor come from rows that are really listed.

use std::collections::{HashMap, HashSet};

use achilles_contacts::Caller;
use jiff::Timestamp;
use sqlx::PgConnection;
use uuid::Uuid;

use super::super::error::CalendarError;
use super::super::store::EventRow;
use super::super::types::ListEventsQuery;
use super::tombstones::occurring_keys;
use super::window::ExpandedSeries;
use super::{parse_row_instance_key, parse_row_rule, series_start_from_row};

/// The single events and live exceptions of a window, before the cursor and stale-tombstone filter.
const SINGLES_SQL: &str = "SELECT e.id, e.organizer_id, u.display_name AS organizer_display_name, \
                e.layer, e.team_id, e.kind, e.show_as, e.visibility, e.title, \
                e.description, e.location, e.color, e.room_id, e.conference, \
                e.agenda_doc_id, e.is_all_day, \
                to_char(e.start_local, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS start_local, \
                e.time_zone, e.duration_minutes, \
                to_char(e.start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS start_at, \
                to_char(e.end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS end_at, \
                to_char(e.start_on, 'YYYY-MM-DD') AS start_on, \
                to_char(e.end_on, 'YYYY-MM-DD') AS end_on, \
                to_char(e.sort_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS sort_at, \
                to_char(e.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS cancelled_at, \
                e.cancelled_by_id AS cancelled_by_id, \
                cb.display_name AS cancelled_by_display_name, \
                to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at, \
                e.rrule, e.series_id, \
                to_char(e.recurrence_instance_start AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS recurrence_instance_start, \
                CASE WHEN e.kind = 'ooo' THEN NULL ELSE COALESCE(e.reminder_minutes, m.reminder_minutes) END AS reminder_minutes \
         FROM calendar_events e \
         JOIN users u ON u.id = e.organizer_id \
         LEFT JOIN users cb ON cb.id = e.cancelled_by_id \
         LEFT JOIN calendar_events m ON m.id = e.series_id AND m.org_id = e.org_id \
         WHERE e.org_id = $1 \
           AND e.rrule IS NULL \
           AND ( \
               (e.cancelled_at IS NULL AND (m.id IS NULL OR m.cancelled_at IS NULL) AND ( \
                   e.organizer_id = $2 \
                   OR EXISTS ( \
                       SELECT 1 FROM calendar_event_attendees a \
                       WHERE a.event_id = e.id AND a.user_id = $2 \
                   ) \
                   OR ( \
                       NOT $3::bool \
                       AND e.layer = 'team' \
                       AND e.visibility = 'default' \
                       AND EXISTS ( \
                           SELECT 1 FROM team_members tm \
                           WHERE tm.org_id = e.org_id AND tm.team_id = e.team_id AND tm.user_id = $2 \
                       ) \
                   ) \
               )) \
               OR ($11::bool AND e.cancelled_at IS NOT NULL AND ( \
                   e.organizer_id = $2 \
                   OR EXISTS ( \
                       SELECT 1 FROM calendar_event_attendees a \
                       WHERE a.event_id = e.id AND a.user_id = $2 \
                   ) \
               ) AND NOT EXISTS ( \
                   SELECT 1 FROM calendar_event_removals r \
                   WHERE r.org_id = e.org_id AND r.user_id = $2 \
                     AND (r.event_id = e.id OR r.event_id = e.series_id) \
               )) \
           ) \
           AND ( \
               (NOT e.is_all_day AND e.start_at < $5::timestamptz AND e.end_at > $4::timestamptz) \
               OR ( \
                   e.is_all_day \
                   AND $6::date IS NOT NULL \
                   AND e.end_on >= $6::date \
                   AND e.start_on <= $7::date \
               ) \
           ) \
           AND ($8::timestamptz IS NULL OR (e.sort_at, e.id) > ($8::timestamptz, $9::uuid)) \
         ORDER BY e.sort_at ASC, e.id ASC \
         LIMIT $10";

/// Reads the single events and live exceptions after the query's cursor, in `(sort_at, id)` order.
///
/// Rows come in batches of `limit + 1`. Stale tombstones are dropped from each batch, and a batch
/// that lost rows is followed by the next one, until more than `limit` rows are kept or the rows
/// run out. Stopping after the first batch could end the page with no cursor while listed rows
/// still sit behind the dropped ones.
pub(super) async fn read_single_rows(
    conn: &mut PgConnection,
    caller: &Caller,
    query: &ListEventsQuery,
    min_end_on: Option<&str>,
    max_start_on: Option<&str>,
    masters: &[ExpandedSeries],
) -> Result<Vec<EventRow>, CalendarError> {
    let batch_limit = i64::from(query.limit.max(1)) + 1;
    let page_limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
    let mut cursor: Option<(String, Uuid)> = query.after.clone();
    let mut kept: Vec<EventRow> = Vec::new();
    loop {
        let batch: Vec<EventRow> = sqlx::query_as(SINGLES_SQL)
            .bind(caller.org_id)
            .bind(caller.user_id)
            .bind(caller.is_guest())
            .bind(&query.from_at)
            .bind(&query.to_at)
            .bind(min_end_on)
            .bind(max_start_on)
            .bind(cursor.as_ref().map(|(sort_at, _)| sort_at.as_str()))
            .bind(cursor.as_ref().map(|(_, id)| *id))
            .bind(batch_limit)
            .bind(query.include_cancelled)
            .fetch_all(&mut *conn)
            .await?;
        let exhausted = i64::try_from(batch.len()).unwrap_or(i64::MAX) < batch_limit;
        if let Some(last) = batch.last() {
            cursor = Some((last.sort_at.clone(), last.id));
        }
        let stale = if query.include_cancelled {
            stale_single_ids(&batch, masters)?
        } else {
            HashSet::new()
        };
        kept.extend(batch.into_iter().filter(|row| !stale.contains(&row.id)));
        if exhausted || kept.len() > page_limit {
            return Ok(kept);
        }
    }
}

/// The tombstones in `rows` whose slot their master no longer has. A row whose master is not in
/// `masters` is not stale.
fn stale_single_ids(
    rows: &[EventRow],
    masters: &[ExpandedSeries],
) -> Result<HashSet<Uuid>, CalendarError> {
    let by_id: HashMap<Uuid, &EventRow> = masters.iter().map(|s| (s.row.id, &s.row)).collect();
    let mut keyed_by_master: HashMap<Uuid, Vec<(Uuid, Timestamp)>> = HashMap::new();
    for row in rows {
        if row.cancelled_at.is_none() {
            continue;
        }
        if let (Some(master_id), Some(key)) = (row.series_id, parse_row_instance_key(row)?) {
            keyed_by_master
                .entry(master_id)
                .or_default()
                .push((row.id, key));
        }
    }
    let mut stale = HashSet::new();
    for (master_id, keyed) in &keyed_by_master {
        let Some(master) = by_id.get(master_id) else {
            continue;
        };
        let start = series_start_from_row(master)?;
        let rule = parse_row_rule(master, &start)?;
        let keys: Vec<Timestamp> = keyed.iter().map(|(_, k)| *k).collect();
        let occurring = occurring_keys(&rule, &start, &keys);
        for (row_id, key) in keyed {
            if !occurring.contains(key) {
                stale.insert(*row_id);
            }
        }
    }
    Ok(stale)
}
