#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The shared deck cases, which the web reader runs from their Yjs updates: the stored parts of
//! each read as its deck, in whatever order they are handed over.

mod shared;

use achilles_slide_codec::Value;
use achilles_slide_codec::limits::MAX_SEARCH_TEXT_BYTES;
use achilles_slide_codec::paint::Fill;
use serde_json::json;
use shared::parts::{raw, turned};
use shared::{cases, value};

/// The first place two values differ.
fn difference(found: &Value, wanted: &Value, path: &str) -> Option<String> {
    match (found, wanted) {
        (Value::Map(found), Value::Map(wanted)) => {
            let keys = found.keys().chain(wanted.keys());
            keys.filter_map(|key| match (found.get(key), wanted.get(key)) {
                (Some(found), Some(wanted)) => difference(found, wanted, &format!("{path}.{key}")),
                (found, wanted) => Some(format!("{path}.{key}: {found:?}, not {wanted:?}")),
            })
            .next()
        }
        (Value::List(found), Value::List(wanted)) if found.len() == wanted.len() => found
            .iter()
            .zip(wanted)
            .enumerate()
            .find_map(|(at, (found, wanted))| difference(found, wanted, &format!("{path}[{at}]"))),
        _ => (found != wanted).then(|| format!("{path}: {found:?}, not {wanted:?}")),
    }
}

#[test]
fn every_case_reads_as_its_deck() {
    let mut failed = Vec::new();
    for case in cases("slide-doc-cases.json") {
        let name = case["name"].as_str().unwrap();
        let parts = value(&case["parts"]);
        let deck = raw(&parts).assemble();
        if let Some(found) = difference(&deck.data(), &value(&case["deck"]), "deck") {
            failed.push(format!("{name}: {found}"));
        }
        let skipped = case.get("skipped").map_or(0, |n| n.as_u64().unwrap());
        if deck.skipped as u64 != skipped {
            failed.push(format!("{name}: skipped {}, not {skipped}", deck.skipped));
        }
        if let Some(search) = case.get("search") {
            let found = deck.search_text();
            if search.as_str() != Some(&found) {
                failed.push(format!("{name}: search text {found:?}"));
            }
        }
        if turned(raw(&parts)).assemble() != deck {
            failed.push(format!("{name}: another input order gives another deck"));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

#[test]
fn the_search_text_is_cut_at_a_character() {
    // The two bytes of the last letter stand on both sides of the cut.
    let kept = "a".repeat(MAX_SEARCH_TEXT_BYTES - 1);
    let body = json!([{"name": "paragraph", "attrs": {}, "content": [{"text": format!("{kept}\u{e9}z"), "marks": {}}]}]);
    let parts = value(&json!({"pages": {
        "s": {"type": "slide", "pos": "V", "elements": {
            "t": {"kind": "text", "pos": "V", "frame": [0, 0, 1, 1], "body": body},
        }},
    }}));
    let found = raw(&parts).assemble().search_text();
    assert_eq!(found.len(), kept.len());
    assert!(found == kept);
}

#[test]
fn a_picture_fill_holds_what_its_mode_and_alpha_read_as() {
    let parts = value(&json!({"pages": {
        "m": {"type": "master", "pos": "V", "bg": {"type": "image", "image": "i1"}},
    }}));
    let deck = raw(&parts).assemble();
    let read = Fill::Image {
        image: "i1".to_owned(),
        mode: Some("stretch"),
        alpha: Some(100_000),
    };
    assert_eq!(
        deck.masters.first().map(|master| &master.page.bg.value),
        Some(&read)
    );
}
