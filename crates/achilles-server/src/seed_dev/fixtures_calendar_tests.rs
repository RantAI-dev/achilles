#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use super::tests::real_fixtures;
use super::*;

const SYNC_ID: &str = "7d3a9c15-4b8e-5f21-9a6c-2e0f58b1d904";

/// Loads a copy of the real fixtures with `edit` applied to the parsed `calendar.json`.
fn load_edited(
    edit: impl FnOnce(&mut serde_json::Value),
) -> Result<ValidatedFixtures, FixtureError> {
    let source = real_fixtures();
    let dir = std::env::temp_dir().join(format!(
        "fixtures_calendar_{}",
        uuid::Uuid::now_v7().simple()
    ));
    std::fs::create_dir(&dir).expect("create the fixtures copy");
    for entry in std::fs::read_dir(&source).expect("read the fixtures") {
        let entry = entry.expect("fixture entry");
        if entry.file_type().expect("file type").is_file() {
            std::fs::copy(entry.path(), dir.join(entry.file_name())).expect("copy fixture file");
        }
    }
    let raw = std::fs::read_to_string(dir.join("calendar.json")).expect("read calendar.json");
    let mut calendar: serde_json::Value = serde_json::from_str(&raw).expect("parse calendar.json");
    edit(&mut calendar);
    std::fs::write(
        dir.join("calendar.json"),
        serde_json::to_string_pretty(&calendar).expect("serialize calendar.json"),
    )
    .expect("write calendar.json");
    let loaded = load(&dir);
    let _ = std::fs::remove_dir_all(&dir);
    loaded
}

/// The index of the recurring sync in the real `calendar.json`'s `events`.
fn sync_index() -> usize {
    let raw =
        std::fs::read_to_string(real_fixtures().join("calendar.json")).expect("read calendar.json");
    let calendar: serde_json::Value = serde_json::from_str(&raw).expect("parse calendar.json");
    calendar["events"]
        .as_array()
        .expect("events array")
        .iter()
        .position(|e| e["id"] == SYNC_ID)
        .expect("the recurring sync is in calendar.json")
}

/// Sets `field` of the sync event, found by index, to `value`.
fn set_sync_field(calendar: &mut serde_json::Value, field: &str, value: serde_json::Value) {
    let idx = sync_index();
    calendar["events"][idx][field] = value;
}

#[test]
fn real_fixture_carries_the_recurring_sync_with_its_exception() {
    let loaded = load(&real_fixtures()).expect("real fixtures should validate");
    let calendar = loaded.calendar.expect("calendar fixture");
    let sync = calendar
        .events
        .iter()
        .find(|e| e.id.to_string() == SYNC_ID)
        .expect("the recurring sync");
    assert_eq!(
        sync.canonical_rrule.as_deref(),
        Some("FREQ=WEEKLY;BYDAY=MO")
    );
    assert_eq!(sync.exceptions.len(), 1);
    assert_eq!(
        sync.exceptions[0].instance_start,
        "2026-12-21T02:30:00.000Z"
    );
    assert_eq!(sync.exceptions[0].start_local, "2026-12-21T13:00:00");
}

#[test]
fn rejects_an_exception_whose_original_start_is_not_an_occurrence() {
    let idx = sync_index();
    let res = load_edited(|cal| {
        cal["events"][idx]["exceptions"][0]["originalStartLocal"] =
            serde_json::json!("2026-12-22T09:30:00");
    });
    let err = res
        .err()
        .expect("a Tuesday is not an occurrence")
        .to_string();
    assert!(
        err.starts_with(&format!(
            "calendar.json /events/{idx}/exceptions/0/originalStartLocal:"
        )),
        "got '{err}'"
    );
    assert!(err.contains("not an occurrence"), "got '{err}'");
}

#[test]
fn rejects_an_exception_on_an_event_without_an_rrule() {
    let idx = sync_index();
    let res = load_edited(|cal| set_sync_field(cal, "rrule", serde_json::Value::Null));
    let err = res.err().expect("exceptions need an rrule").to_string();
    assert!(
        err.starts_with(&format!("calendar.json /events/{idx}/exceptions:")),
        "got '{err}'"
    );
}

#[test]
fn rejects_two_exceptions_for_the_same_occurrence() {
    let idx = sync_index();
    let res = load_edited(|cal| {
        let copy = cal["events"][idx]["exceptions"][0].clone();
        cal["events"][idx]["exceptions"]
            .as_array_mut()
            .expect("exceptions array")
            .push(copy);
    });
    let err = res.err().expect("duplicate occurrence").to_string();
    assert!(
        err.starts_with(&format!(
            "calendar.json /events/{idx}/exceptions/1/originalStartLocal:"
        )),
        "got '{err}'"
    );
}

#[test]
fn rejects_an_exception_with_an_unreadable_moved_start() {
    let idx = sync_index();
    let res = load_edited(|cal| {
        cal["events"][idx]["exceptions"][0]["startLocal"] = serde_json::json!("13:00");
    });
    let err = res.err().expect("bad startLocal").to_string();
    assert!(
        err.starts_with(&format!(
            "calendar.json /events/{idx}/exceptions/0/startLocal:"
        )),
        "got '{err}'"
    );
}
