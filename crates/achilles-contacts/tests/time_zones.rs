//! W2-7 acceptance: the server and the demo transport accept exactly the same time zone names.
//! The server reads `data/time-zones.txt`; the demo reads `apps/web/src/demo/fixtures/time-zones.json`.
//! Written by the lead before the build; do not edit to make it pass.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]

use std::path::PathBuf;

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn server_list() -> Vec<String> {
    let text = std::fs::read_to_string(manifest_dir().join("data/time-zones.txt")).unwrap();
    text.lines().map(str::to_owned).collect()
}

fn demo_list() -> Vec<String> {
    let path = manifest_dir().join("../../apps/web/src/demo/fixtures/time-zones.json");
    let text = std::fs::read_to_string(path).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[test]
fn server_and_demo_lists_are_identical() {
    assert_eq!(server_list(), demo_list());
}

#[test]
fn list_is_sorted_unique_and_names_utc_and_jakarta() {
    let list = server_list();
    let mut sorted = list.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(
        list, sorted,
        "binary search needs a sorted list without duplicates"
    );
    for name in ["UTC", "Asia/Jakarta", "Europe/London", "America/New_York"] {
        assert!(
            list.binary_search(&name.to_owned()).is_ok(),
            "{name} is missing"
        );
    }
    assert!(list.iter().all(|n| !n.is_empty() && n.len() <= 64));
}
