//! Which cancellation tombstones still hide an occurrence of a series, and who they are shown to.

use std::collections::HashSet;

use jiff::{SignedDuration, Timestamp, tz::TimeZone};
use sqlx::PgConnection;
use uuid::Uuid;

use super::super::rrule::{Occurrence, Rule, SeriesStart, Window, expand};

/// Gives every cancelled occurrence of `master_id` the master's attendee rows: a user the master
/// dropped loses the row, a user the master added gets one at the master's answer, and a user who
/// stays keeps the answer the occurrence already has.
pub(super) async fn sync_tombstone_attendees(
    tx: &mut PgConnection,
    org_id: Uuid,
    master_id: Uuid,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "DELETE FROM calendar_event_attendees a \
         USING calendar_events t \
         WHERE a.event_id = t.id AND t.org_id = $1 AND t.series_id = $2 \
           AND t.cancelled_at IS NOT NULL \
           AND NOT EXISTS ( \
               SELECT 1 FROM calendar_event_attendees m \
               WHERE m.event_id = $2 AND m.user_id = a.user_id)",
    )
    .bind(org_id)
    .bind(master_id)
    .execute(&mut *tx)
    .await?;

    sqlx::query(
        "INSERT INTO calendar_event_attendees \
             (id, org_id, event_id, user_id, rsvp, created_at, updated_at) \
         SELECT gen_random_uuid(), $1, t.id, m.user_id, m.rsvp, now(), now() \
         FROM calendar_events t \
         JOIN calendar_event_attendees m ON m.event_id = $2 \
         WHERE t.org_id = $1 AND t.series_id = $2 AND t.cancelled_at IS NOT NULL \
         ON CONFLICT (event_id, user_id) DO NOTHING",
    )
    .bind(org_id)
    .bind(master_id)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

/// Returns the keys that are occurrences of the series defined by `rule` and `start`.
///
/// One `expand` call covers the whole key range, so an unbounded rule is not walked from its start
/// once per key.
pub(super) fn occurring_keys(
    rule: &Rule,
    start: &SeriesStart,
    keys: &[Timestamp],
) -> HashSet<Timestamp> {
    let (Some(&min), Some(&max)) = (keys.iter().min(), keys.iter().max()) else {
        return HashSet::new();
    };
    let window = match start {
        SeriesStart::Timed { .. } => Window::Instants(
            // One millisecond of slack: an occurrence with zero duration ends at its key, and the
            // window test is `end > from`.
            min.checked_sub(SignedDuration::from_millis(1))
                .unwrap_or(min),
            max.checked_add(SignedDuration::from_millis(1))
                .unwrap_or(max),
        ),
        SeriesStart::AllDay { .. } => Window::Dates(
            min.to_zoned(TimeZone::UTC).date(),
            max.to_zoned(TimeZone::UTC).date(),
        ),
    };
    let wanted: HashSet<Timestamp> = keys.iter().copied().collect();
    expand(rule, start, Some(&window))
        .iter()
        .map(Occurrence::instance_key)
        .filter(|key| wanted.contains(key))
        .collect()
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    reason = "tests"
)]
mod tests {
    use super::super::super::rrule::parse_rule;
    use super::*;

    #[test]
    fn tombstone_keys_on_unbounded_daily_2000_series_are_checked_in_one_pass() {
        let start = SeriesStart::Timed {
            start_local: "2000-01-01T09:00:00".parse().unwrap(),
            tz: TimeZone::get("Europe/London").unwrap(),
            duration_minutes: 60,
        };
        let rule = parse_rule("FREQ=DAILY", &start, false).unwrap();

        // 500 occurrences spread over 2050-2099, then 5 instants that are not occurrences.
        let from: Timestamp = "2050-01-01T00:00:00Z".parse().unwrap();
        let to: Timestamp = "2099-12-31T23:59:59Z".parse().unwrap();
        let in_range = expand(&rule, &start, Some(&Window::Instants(from, to)));
        let mut keys: Vec<Timestamp> = in_range
            .iter()
            .step_by(36)
            .take(500)
            .map(Occurrence::instance_key)
            .collect();
        assert_eq!(keys.len(), 500);
        for i in 0..5 {
            let shifted = keys[i * 90]
                .checked_add(SignedDuration::from_mins(30))
                .unwrap();
            keys.push(shifted);
        }

        super::super::super::rrule::reset_period_count();
        let found = occurring_keys(&rule, &start, &keys);
        let periods = super::super::super::rrule::period_count();

        assert_eq!(found.len(), 500);
        assert!(keys[..500].iter().all(|k| found.contains(k)));
        // One pass over the window: at most the window's days plus a margin,
        // not one expansion per key (505 of them).
        let from_date = from.to_zoned(TimeZone::UTC).date();
        let to_date = to.to_zoned(TimeZone::UTC).date();
        let window_days: i64 = to_date
            .since(from_date)
            .map_or(0, |s| i64::from(s.get_days() + 1));
        assert!(
            i64::try_from(periods).unwrap_or(i64::MAX) <= window_days + 5,
            "tombstone check visited {periods} periods for a {window_days}-day window"
        );
    }
}
