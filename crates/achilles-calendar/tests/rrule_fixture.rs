//! The RRULE subset over the fixture shared with the TypeScript copy in `apps/web/src/lib/rrule/`
//! (docs/calendar-meetings.md "Calendar"). Both languages must give these exact occurrences and
//! error codes. The expected values come from an independent Python `zoneinfo` oracle. Written by the
//! lead before the build; do not edit to make it pass.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
#![allow(clippy::indexing_slicing, reason = "tests")]

use achilles_calendar::events::rrule::{
    Occurrence, Rule, RuleError, SeriesStart, Window, expand, parse_rule, parse_stored_rule,
};
use achilles_calendar::events::time::format_timestamp_ms;
use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;
use serde_json::Value;

// Compiled in, so a changed fixture rebuilds this test instead of a stale binary reading a path.
const FIXTURE: &str = include_str!("../../../apps/web/src/lib/__tests__/fixtures/rrule-cases.json");

fn start_of(input: &Value) -> SeriesStart {
    if let Some(start_on) = input["startOn"].as_str() {
        return SeriesStart::AllDay {
            start_on: start_on.parse::<Date>().unwrap(),
            end_on: input["endOn"].as_str().unwrap().parse::<Date>().unwrap(),
        };
    }
    SeriesStart::Timed {
        start_local: input["startLocal"]
            .as_str()
            .unwrap()
            .parse::<DateTime>()
            .unwrap(),
        tz: TimeZone::get(input["timeZone"].as_str().unwrap()).unwrap(),
        duration_minutes: input["durationMinutes"].as_i64().unwrap(),
    }
}

fn window_of(case: &Value) -> Option<Window> {
    let w = case.get("window")?;
    if let Some(from_on) = w["fromOn"].as_str() {
        return Some(Window::Dates(
            from_on.parse().unwrap(),
            w["toOn"].as_str().unwrap().parse().unwrap(),
        ));
    }
    Some(Window::Instants(
        w["fromAt"].as_str().unwrap().parse().unwrap(),
        w["toAt"].as_str().unwrap().parse().unwrap(),
    ))
}

fn as_json(occurrences: &[Occurrence]) -> Value {
    Value::Array(
        occurrences
            .iter()
            .map(|o| match o {
                Occurrence::Timed { start, end, .. } => serde_json::json!({
                    "startAt": format_timestamp_ms(*start),
                    "endAt": format_timestamp_ms(*end),
                }),
                Occurrence::AllDay { start_on, end_on } => serde_json::json!({
                    "startOn": start_on.to_string(),
                    "endOn": end_on.to_string(),
                }),
            })
            .collect(),
    )
}

/// Input mode applies the limits a client must meet; stored mode reads a rule the service wrote,
/// such as a series capped by a split more than five years after its start.
fn parse(input: &Value, raw: &str, start: &SeriesStart) -> Result<Rule, RuleError> {
    let has_room = input["hasRoom"].as_bool().unwrap();
    match input.get("mode").and_then(Value::as_str) {
        Some("stored") => parse_stored_rule(raw, start, has_room),
        None => parse_rule(raw, start, has_room),
        Some(other) => panic!("unknown mode {other}"),
    }
}

fn cases() -> Vec<Value> {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    fixture["cases"].as_array().unwrap().clone()
}

#[test]
fn the_fixture_is_not_trivially_small() {
    let all = cases();
    let errors = all
        .iter()
        .filter(|c| c["expect"].get("error").is_some())
        .count();
    assert!(all.len() >= 80, "{} cases", all.len());
    assert!(errors >= 40, "{errors} error cases");
}

#[test]
fn every_fixture_case_expands_or_fails_as_expected() {
    let mut failures = Vec::new();
    for case in cases() {
        let name = case["name"].as_str().unwrap();
        let input = &case["input"];
        let start = start_of(input);
        let parsed = parse(input, input["rrule"].as_str().unwrap(), &start);
        match (case["expect"].get("error"), parsed) {
            (Some(code), Err(err)) => {
                if code.as_str() != Some(err.code) {
                    failures.push(format!("{name}: want error {code}, got {}", err.code));
                }
            }
            (Some(code), Ok(rule)) => {
                failures.push(format!(
                    "{name}: want error {code}, got rule {}",
                    rule.canonical()
                ));
            }
            (None, Err(err)) => {
                failures.push(format!(
                    "{name}: unexpected error {} ({})",
                    err.code, err.message
                ));
            }
            (None, Ok(rule)) => {
                let want = &case["expect"]["occurrences"];
                let window = window_of(&case);
                let got = as_json(&expand(&rule, &start, window.as_ref()));
                if &got != want {
                    failures.push(format!("{name}:\n  want {want}\n  got  {got}"));
                }
                let canonical = rule.canonical();
                if Some(canonical.as_str()) != case["expect"]["canonical"].as_str() {
                    failures.push(format!(
                        "{name}: canonical {canonical}, want {}",
                        case["expect"]["canonical"]
                    ));
                }
                // The stored form must read back as the same series.
                let again = parse(input, &canonical, &start).unwrap();
                if as_json(&expand(&again, &start, window.as_ref())) != got {
                    failures.push(format!("{name}: canonical form expands differently"));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn an_unbounded_rule_without_a_window_expands_to_nothing() {
    let start = SeriesStart::Timed {
        start_local: "2026-03-02T09:00:00".parse().unwrap(),
        tz: TimeZone::get("Asia/Jakarta").unwrap(),
        duration_minutes: 60,
    };
    let rule = parse_rule("FREQ=DAILY", &start, false).unwrap();
    assert!(!rule.is_bounded());
    assert!(expand(&rule, &start, None).is_empty());
}

#[test]
fn a_daily_series_from_2000_read_in_2099_is_fast() {
    let start = SeriesStart::Timed {
        start_local: "2000-01-01T09:00:00".parse().unwrap(),
        tz: TimeZone::get("Europe/London").unwrap(),
        duration_minutes: 60,
    };
    let rule = parse_rule("FREQ=DAILY", &start, false).unwrap();
    let window = Window::Instants(
        "2099-06-01T00:00:00Z".parse().unwrap(),
        "2099-09-02T00:00:00Z".parse().unwrap(),
    );
    let began = std::time::Instant::now();
    for _ in 0..200 {
        assert_eq!(expand(&rule, &start, Some(&window)).len(), 93);
    }
    // 200 reads of one series stand for one busy window read; walking 36,000 days each would not fit.
    assert!(began.elapsed().as_millis() < 2_000, "{:?}", began.elapsed());
}
