#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::indexing_slicing, reason = "tests")]
//! The deck a document reads as, and the pictures a PowerPoint file of it needs.

#[path = "../../achilles-slide-codec/tests/shared/mod.rs"]
mod shared;

use std::collections::BTreeMap;

use achilles_crdt::new_document;
use achilles_office::{OfficeFormat, extract_safe_entries};
use achilles_slide_codec::deck::Deck;
use achilles_slide_files::{PictureFile, PictureKind, PptxFile, dropped, write_pptx};
use achilles_slides::{SEED, deck, shown_pictures};
use serde_json::{Value as Json, json};
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

/// Pictures on slides, in fills, in a table cell and in a background.
const EVERY_FEATURE: &str =
    include_str!("../../achilles-slide-files/tests/write/fixtures/every_feature.json");

fn blob(number: u128) -> Uuid {
    Uuid::from_u128(number)
}

fn entry(number: u128) -> Json {
    json!([format!("/v1/blobs/{}", blob(number)), 64, 64])
}

fn picture(image: &str) -> Json {
    json!({"kind": "image", "pos": "y", "image": image, "frame": [0, 0, 100, 100]})
}

/// [`EVERY_FEATURE`] with a picture on the master and on a layout, an entry that nothing names and
/// one that only a deleted object names.
fn parts() -> Json {
    let mut parts: Json = serde_json::from_str(EVERY_FEATURE).unwrap();
    for (image, number) in [("master", 5), ("layout", 6), ("spare", 7), ("binned", 8)] {
        parts["images"][image] = entry(number);
    }
    parts["pages"]["m1"]["bg"] = json!({"type": "image", "image": "master"});
    parts["pages"]["l1"]["elements"]["onLayout"] = picture("layout");
    let mut binned = picture("binned");
    binned["deleted"] = json!(true);
    parts["pages"]["s1"]["elements"]["binned"] = binned;
    parts
}

fn read(parts: &Json) -> Deck {
    shared::parts::raw(&shared::value(parts)).assemble()
}

/// A file for each image id of `ids`; the writer does not look into the bytes.
fn files<'a>(ids: impl IntoIterator<Item = &'a String>) -> BTreeMap<String, PictureFile> {
    let file = |id: &String| PictureFile {
        bytes: id.as_bytes().to_vec(),
        kind: PictureKind::Png,
    };
    ids.into_iter().map(|id| (id.clone(), file(id))).collect()
}

fn write(deck: &Deck, pictures: BTreeMap<String, PictureFile>) -> PptxFile {
    write_pptx(deck, "Pictures", pictures, 10 * 1024 * 1024).unwrap()
}

fn lacks_pictures(file: &PptxFile) -> bool {
    file.dropped.iter().any(|d| d.feature == dropped::IMAGES)
}

fn media(file: &PptxFile) -> usize {
    let entries = extract_safe_entries(&file.bytes, OfficeFormat::Pptx).unwrap();
    let media = entries.iter().filter(|e| e.name.contains("ppt/media/"));
    media.count()
}

#[test]
fn an_empty_document_reads_as_the_deck_of_the_seed() {
    let seeded = new_document();
    let seed = Update::decode_v1(SEED).unwrap();
    seeded.transact_mut().apply_update(seed).unwrap();
    let empty = deck(&new_document());
    assert_eq!(empty, deck(&seeded));
    assert_eq!(empty.slides.len(), 1);
}

#[test]
fn a_deck_shows_the_blobs_that_its_live_objects_fills_and_backgrounds_name() {
    let expected = [
        (1, "wide"),
        (2, "tall"),
        (3, "square"),
        (4, "gone"),
        (5, "master"),
        (6, "layout"),
    ];
    let expected = expected.map(|(number, image)| (blob(number), image.to_owned()));
    assert_eq!(shown_pictures(&read(&parts())), BTreeMap::from(expected));
}

/// The list and the writer walk the same deck: a picture too few would leave the file without it,
/// one too many would be read from storage for nothing.
#[test]
fn the_writer_asks_for_exactly_the_listed_pictures() {
    let deck = read(&parts());
    let listed = shown_pictures(&deck);
    let whole = write(&deck, files(listed.values()));
    assert!(!lacks_pictures(&whole), "{:?}", whole.dropped);
    assert_eq!(media(&whole), listed.len());
    for left_out in listed.values() {
        let rest = listed.values().filter(|image| *image != left_out);
        assert!(lacks_pictures(&write(&deck, files(rest))), "{left_out}");
    }
}

/// A deck may hold any number of entries for one blob: the file holds that picture once.
#[test]
fn entries_that_name_one_blob_share_one_picture_in_the_file() {
    let mut parts = parts();
    parts["images"]["twin"] = entry(1);
    parts["pages"]["s1"]["elements"]["twin"] = picture("twin");
    let deck = read(&parts);
    let listed = shown_pictures(&deck);
    assert_eq!(listed.len(), 6);
    let file = write(&deck, files(listed.values()));
    assert!(!lacks_pictures(&file), "{:?}", file.dropped);
    assert_eq!(media(&file), 6);
}
