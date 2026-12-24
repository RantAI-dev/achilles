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

/// [`EVERY_FEATURE`] with a picture on the master, on a layout and behind the table, an entry that
/// nothing names and one that only a deleted object names.
fn parts() -> Json {
    let mut parts: Json = serde_json::from_str(EVERY_FEATURE).unwrap();
    let added = [
        ("master", 5),
        ("layout", 6),
        ("spare", 7),
        ("binned", 8),
        ("behind", 9),
    ];
    for (image, number) in added {
        parts["images"][image] = entry(number);
    }
    parts["pages"]["s3"]["elements"]["tb"]["fill"] = json!({"type": "image", "image": "behind"});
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
        (9, "behind"),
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
    assert_eq!(listed.len(), 7);
    let file = write(&deck, files(listed.values()));
    assert!(!lacks_pictures(&file), "{:?}", file.dropped);
    assert_eq!(media(&file), 7);
}

/// What `a:tblPr` of the one table holds before the id of its style.
fn table_fill(parts: &Json) -> (String, PptxFile) {
    let deck = read(parts);
    let file = write(&deck, files(shown_pictures(&deck).values()));
    let entries = extract_safe_entries(&file.bytes, OfficeFormat::Pptx).unwrap();
    let found = entries.iter().find_map(|entry| {
        let text = String::from_utf8_lossy(&entry.data);
        let (_, rest) = text.split_once("<a:tblPr firstRow=\"1\">")?;
        Some(rest.split_once("<a:tableStyleId>")?.0.to_owned())
    });
    (found.unwrap(), file)
}

fn filled_table(fill: Json) -> Json {
    let mut parts = parts();
    parts["pages"]["s3"]["elements"]["tb"]["fill"] = fill;
    parts
}

fn solid(name: &str) -> Json {
    json!({"type": "solid", "color": {"c": name}})
}

#[test]
fn a_table_keeps_its_solid_or_gradient_fill() {
    let (fill, _) = table_fill(&filled_table(solid("accent3")));
    assert_eq!(
        fill,
        "<a:solidFill><a:schemeClr val=\"accent3\"/></a:solidFill>"
    );
    let stops = json!([[0, {"c": "accent1"}], [100000, {"c": "accent2"}]]);
    let gradient = json!({"type": "gradient", "angle": 5400000, "stops": stops});
    let (fill, _) = table_fill(&filled_table(gradient));
    assert!(
        fill.starts_with("<a:gradFill rotWithShape=\"1\">"),
        "{fill}"
    );
    assert!(
        fill.contains("<a:gs pos=\"100000\"><a:schemeClr val=\"accent2\"/>"),
        "{fill}"
    );
}

/// A square picture that covers a box five times as wide as high loses its top and its bottom.
#[test]
fn a_table_keeps_its_picture_fill_at_the_size_of_its_frame() {
    let cover = json!({"type": "image", "image": "square", "mode": "cover"});
    let parts = filled_table(cover);
    let (fill, file) = table_fill(&parts);
    assert!(
        fill.starts_with("<a:blipFill rotWithShape=\"1\"><a:blip r:embed="),
        "{fill}"
    );
    assert!(
        fill.contains("<a:srcRect t=\"40000\" b=\"40000\"/>"),
        "{fill}"
    );
    assert!(!lacks_pictures(&file), "{:?}", file.dropped);

    let mut deck = read(&filled_table(json!({"type": "image", "image": "behind"})));
    deck.images.remove("behind");
    let without = write(&deck, files(shown_pictures(&deck).values()));
    assert!(lacks_pictures(&without), "{:?}", without.dropped);
}

/// The table is written without its placeholder, so nothing in the file could hand a fill down.
#[test]
fn a_table_keeps_the_fill_its_placeholder_hands_down() {
    let mut parts = parts();
    let table = &mut parts["pages"]["s3"]["elements"]["tb"];
    table["ph"] = json!(["body", 1]);
    table.as_object_mut().unwrap().remove("fill");
    parts["pages"]["l1"]["elements"]["lb"]["fill"] = solid("accent4");
    let (fill, _) = table_fill(&parts);
    assert_eq!(
        fill,
        "<a:solidFill><a:schemeClr val=\"accent4\"/></a:solidFill>"
    );
}
