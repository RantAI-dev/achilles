//! Fixture tests for `room-media.json`: the digests, the seeded-room rule, and the skip when
//! `calendar.json` is absent. Split from `fixtures_tests.rs` to keep that file under the size limit.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::*;
use crate::seed_dev::fixtures::tests::real_fixtures;

/// A throwaway copy of the demo fixtures, room photos included, that a test may edit.
fn fixture_copy(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "seed_dev_fixtures_{label}_{}",
        uuid::Uuid::now_v7().simple()
    ));
    std::fs::create_dir_all(dir.join("room-media")).unwrap();
    for entry in std::fs::read_dir(real_fixtures()).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), dir.join(entry.file_name())).unwrap();
        }
    }
    for entry in std::fs::read_dir(real_fixtures().join("room-media")).unwrap() {
        let entry = entry.unwrap();
        std::fs::copy(entry.path(), dir.join("room-media").join(entry.file_name())).unwrap();
    }
    dir
}

/// Rewrites `room-media.json` in `dir` through `edit`.
fn edit_room_media(dir: &Path, edit: impl FnOnce(&mut serde_json::Value)) {
    let path = dir.join("room-media.json");
    let mut doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    edit(&mut doc);
    std::fs::write(&path, serde_json::to_string_pretty(&doc).unwrap()).unwrap();
}

#[test]
fn room_media_fixtures_validate_with_two_photos_per_room_in_order() {
    let validated = load(&real_fixtures()).expect("the demo fixtures are valid");
    assert_eq!(validated.room_media.len(), 8);
    let mut by_room: HashMap<Uuid, Vec<i32>> = HashMap::new();
    for item in &validated.room_media {
        by_room.entry(item.room_id).or_default().push(item.position);
    }
    assert_eq!(by_room.len(), 4);
    for positions in by_room.values() {
        assert_eq!(positions, &[0, 1]);
    }
}

#[test]
fn room_media_sha256_must_match_the_file_bytes() {
    let dir = fixture_copy("sha");
    edit_room_media(&dir, |doc| {
        doc["items"][0]["sha256"] = serde_json::json!("0".repeat(64))
    });
    let Err(err) = load(&dir) else {
        panic!("a digest that does not match the file is refused");
    };
    let message = err.to_string();
    assert!(message.contains("/items/0/sha256"), "{message}");
    assert!(
        message.contains("does not match the file bytes"),
        "{message}"
    );
}

#[test]
fn room_media_must_name_a_seeded_room() {
    let dir = fixture_copy("room");
    edit_room_media(&dir, |doc| {
        doc["items"][0]["roomId"] = serde_json::json!("99999999-9999-4999-8999-999999999999");
    });
    let Err(err) = load(&dir) else {
        panic!("a photo for an unseeded room is refused");
    };
    let message = err.to_string();
    assert!(message.contains("/items/0/roomId"), "{message}");
    assert!(message.contains("not a seeded meeting room"), "{message}");
}

#[test]
fn room_media_without_calendar_json_loads_no_photos_and_counts_the_skip() {
    let dir = fixture_copy("nocalendar");
    std::fs::remove_file(dir.join("calendar.json")).unwrap();
    let validated = load(&dir).expect("photos are skipped, not refused, without calendar.json");
    assert!(validated.calendar.is_none());
    assert!(validated.room_media.is_empty());
    assert_eq!(validated.room_media_requested, 8);
}
