#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! The shared deck cases, which the web reader runs from their Yjs updates: the stored parts of
//! each read as its deck, in whatever order they are handed over.

mod shared;

use achilles_slide_codec::Value;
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
        if turned(raw(&parts)).assemble() != deck {
            failed.push(format!("{name}: another input order gives another deck"));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}
