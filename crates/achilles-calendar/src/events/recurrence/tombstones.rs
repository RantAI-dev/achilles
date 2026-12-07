//! Which cancellation tombstones still hide an occurrence of a series.

use std::collections::HashSet;

use jiff::{SignedDuration, Timestamp, tz::TimeZone};

use super::super::rrule::{Occurrence, Rule, SeriesStart, Window, expand};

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
    use std::time::Instant;

    use super::super::super::rrule::parse_rule;
    use super::*;

    #[test]
    fn tombstone_keys_on_unbounded_daily_2000_series_are_checked_in_under_250ms() {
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

        let t0 = Instant::now();
        let found = occurring_keys(&rule, &start, &keys);
        let elapsed = t0.elapsed();

        assert_eq!(found.len(), 500);
        assert!(keys[..500].iter().all(|k| found.contains(k)));
        assert!(
            elapsed.as_millis() < 250,
            "tombstone check took {:?} (>= 250 ms)",
            elapsed
        );
    }
}
