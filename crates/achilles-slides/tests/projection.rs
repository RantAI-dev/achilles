#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! A yrs document read as a deck: every shared case through yrs, the empty document, the search
//! text of compaction and documents that no rule would take.

#[path = "../../achilles-slide-codec/tests/shared/mod.rs"]
mod shared;
mod support;

use achilles_crdt::{CompactionExtractor, new_document};
use achilles_slides::{SEED, SlidesHandler, rendered, stored_deck, stored_parts};
use serde_json::json;
use shared::parts::raw;
use shared::{cases, value};
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Doc, Map, MapPrelim, Transact, Update, XmlFragment, XmlFragmentPrelim, XmlTextPrelim};

/// Standard base64 with its padding, as the cases write their updates.
fn decoded(text: &str) -> Vec<u8> {
    let (mut bytes, mut held, mut bits) = (Vec::new(), 0_u32, 0_u32);
    for digit in text.bytes().filter(|&digit| digit != b'=') {
        let digit = match digit {
            b'A'..=b'Z' => digit - b'A',
            b'a'..=b'z' => digit - b'a' + 26,
            b'0'..=b'9' => digit - b'0' + 52,
            b'+' => 62,
            _ => 63,
        };
        held = (held << 6 | u32::from(digit)) & 0xFFFF;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((held >> bits) as u8);
        }
    }
    bytes
}

fn applied(updates: &[Vec<u8>]) -> Doc {
    let doc = new_document();
    for update in updates {
        let update = Update::decode_v1(update).unwrap();
        doc.transact_mut().apply_update(update).unwrap();
    }
    doc
}

#[test]
fn every_shared_case_reads_from_its_updates_as_its_parts_and_deck() {
    let mut failed = Vec::new();
    for case in cases("slide-doc-cases.json") {
        let name = case["name"].as_str().unwrap();
        let updates = case["updates"].as_array().unwrap();
        let updates: Vec<Vec<u8>> = updates
            .iter()
            .map(|update| decoded(update.as_str().unwrap()))
            .collect();
        // An empty case reads as the seed, which its parts do not say.
        if updates.is_empty() {
            continue;
        }
        let doc = applied(&updates);
        let parts = value(&case["parts"]);
        if stored_parts(&doc) != rendered(&raw(&parts)) {
            failed.push(format!("{name}: other parts"));
        }
        if stored_deck(&doc).data() != value(&case["deck"]) {
            failed.push(format!("{name}: another deck"));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

#[test]
fn an_empty_document_reads_as_the_seed() {
    let empty = stored_deck(&new_document());
    assert_eq!(empty, stored_deck(&applied(&[SEED.to_vec()])));
    assert_eq!(empty.slides.len(), 1);
}

#[test]
fn compaction_keeps_the_search_text_and_the_pictures() {
    let stored = deck();
    let client = Client::new(CLIENT, &stored);
    let more = client.edit(|txn, roots| {
        let notes = body_at(txn, &roots.page(txn, "s1"), "notes");
        paragraph(txn, &notes, 0).push_back(txn, XmlTextPrelim::new("Say this"));
    });
    let handler = SlidesHandler::new();
    let before = handler
        .extract(&applied(&[stored.clone(), more.clone()]))
        .unwrap();
    assert_eq!(before.text, "Hello\nSay this");
    assert_eq!(before.blob_ids.into_iter().collect::<Vec<_>>(), [blob(1)]);

    let compacted = state_of(&applied(&[stored, more]));
    let after = handler.extract(&applied(&[compacted])).unwrap();
    assert_eq!(after.text, "Hello\nSay this");
}

#[test]
fn a_document_no_rule_takes_is_still_read() {
    let client = Client::new(CLIENT, &deck());
    let update = client.edit(|txn, roots| {
        roots.settings.insert(txn, "size", MapPrelim::default());
        roots.pages.insert(txn, "bad", "not a page");
        let slide = roots.page(txn, "s1");
        slide.insert(txn, "elements", "not a map");
        slide.insert(txn, "parent", any(&json!({"deep": [[[[[[1]]]]]]})));
        let notes = slide.insert(txn, "notes", XmlFragmentPrelim::default());
        notes.push_back(txn, XmlTextPrelim::new("loose"));
    });
    let doc = applied(&[deck(), update]);
    let found = SlidesHandler::new().extract(&doc).unwrap();
    assert_eq!(found.text, "");
    assert!(stored_deck(&doc).skipped > 0);
}

#[test]
fn compaction_keeps_the_blob_of_an_entry_no_reader_takes() {
    let client = Client::new(CLIENT, &deck());
    let update = client.edit(|txn, roots| {
        let unsized_picture = json!([format!("/v1/blobs/{}", blob(2)), 0, 10]);
        roots.images.insert(txn, "img2", any(&unsized_picture));
        roots.images.insert(txn, "not an id", any(&picture(3)));
    });
    let doc = applied(&[deck(), update]);
    assert_eq!(stored_deck(&doc).images.len(), 1);
    let found = SlidesHandler::new().extract(&doc).unwrap();
    let kept: Vec<_> = found.blob_ids.into_iter().collect();
    assert_eq!(kept, [blob(1), blob(2), blob(3)]);
}
