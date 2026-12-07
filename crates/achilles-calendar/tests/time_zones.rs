//! Every zone a member or an org may pick resolves in `jiff`, which later expands recurring events,
//! and the bundled tzdb carries daylight-saving rules, not only fixed offsets. Written by the lead
//! before the build; do not edit to make it pass.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use jiff::civil::date;
use jiff::tz::TimeZone;

#[test]
fn every_allowlisted_zone_resolves_in_jiff() {
    let names = achilles_contacts::time_zones::all();
    assert!(
        names.len() > 500,
        "the allowlist looks truncated: {}",
        names.len()
    );
    let missing: Vec<&str> = names
        .iter()
        .copied()
        .filter(|name| TimeZone::get(name).is_err())
        .collect();
    assert!(missing.is_empty(), "jiff cannot resolve {missing:?}");
}

#[test]
fn the_bundled_database_knows_daylight_saving() {
    let offset = |zone: &str, month: i8| {
        let tz = TimeZone::get(zone).unwrap();
        let zoned = date(2026, month, 15).at(12, 0, 0, 0).to_zoned(tz).unwrap();
        zoned.offset().to_string()
    };
    assert_eq!(offset("America/New_York", 1), "-05");
    assert_eq!(offset("America/New_York", 7), "-04");
    assert_eq!(offset("Asia/Jakarta", 1), "+07");
    assert_eq!(offset("Asia/Jakarta", 7), "+07");
}

#[test]
fn every_jiff_resolvable_check_agrees_with_the_allowlist_function() {
    for name in achilles_contacts::time_zones::all() {
        assert!(achilles_contacts::time_zones::is_valid(name), "{name}");
    }
}
