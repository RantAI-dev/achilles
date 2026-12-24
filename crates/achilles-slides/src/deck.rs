//! A document as the neutral deck, and what an export of it needs beside the deck.

use std::collections::{BTreeMap, BTreeSet};

use achilles_doc_codec::parse_blob_ref;
use achilles_slide_codec::deck::{Content, Deck, Element, Picture, Source, Sourced};
use achilles_slide_codec::paint::Fill;
use uuid::Uuid;
use yrs::Doc;

use crate::project::Parts;

/// The deck `doc` reads as. An empty document reads as [`crate::SEED`].
#[must_use]
pub fn deck(doc: &Doc) -> Deck {
    Parts::of(doc).raw().assemble()
}

/// The blobs behind the pictures that a PowerPoint file of `deck` shows, each with one image id
/// that names it: the writer of achilles-slide-files shares a file among all entries of one blob.
/// An entry that no written object, fill or background names is not here.
#[must_use]
pub fn shown_pictures(deck: &Deck) -> BTreeMap<Uuid, String> {
    let masters = deck.masters.iter().map(|master| &master.page);
    let layouts = deck.layouts.iter().map(|layout| &layout.page);
    let slides = deck.slides.iter().map(|slide| &slide.page);
    let mut named = BTreeSet::new();
    for page in masters.chain(layouts).chain(slides) {
        named.extend(filled(&page.bg));
        for element in &page.elements {
            of_element(element, &mut named);
        }
    }
    let blobs = named.into_iter().filter_map(|image| {
        let entry = deck.images.get(image)?;
        let blob = Uuid::parse_str(parse_blob_ref(&entry.src)?).ok()?;
        Some((blob, image.to_owned()))
    });
    blobs.collect()
}

/// The image ids of one element, as the writer asks for them.
fn of_element<'a>(element: &'a Element, named: &mut BTreeSet<&'a str>) {
    match &element.content {
        Content::Image(Picture {
            image: Some(image), ..
        }) => {
            named.insert(image);
        }
        // Without a picture and without a placeholder it is not written at all.
        Content::Image(_) if element.placeholder.is_none() => {}
        Content::Image(_) | Content::Text(_) | Content::Shape(_) => {
            named.extend(filled(&element.fill));
        }
        Content::Table(table) if !table.rows.is_empty() && !table.cols.is_empty() => {
            // The writer writes the fill of a whole table also when it is inherited.
            if let Fill::Image { image, .. } = &element.fill.value {
                named.insert(image);
            }
            named.extend(
                table
                    .cells
                    .iter()
                    .filter_map(|cell| filled(&cell.look.fill)),
            );
        }
        Content::Table(_) | Content::Line { .. } => {}
    }
}

/// The picture of a fill that the page, element or cell set itself; an inherited one stays where
/// it is.
fn filled(fill: &Sourced<Fill>) -> Option<&str> {
    match &fill.value {
        Fill::Image { image, .. } if fill.from == Source::Own => Some(image),
        _ => None,
    }
}
