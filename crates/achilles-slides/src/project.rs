//! A document read as the neutral deck (docs/slides.md). This module takes the stored parts out of
//! yrs; achilles-slide-codec applies the reading rules. It never fails: what does not have the
//! shape the schema gives it is left out, and a value that no rule takes is handed over as such.
//! An empty document reads as [`crate::SEED`].

use std::sync::Arc;

use achilles_slide_codec::deck::Deck;
use achilles_slide_codec::raw::{
    Entries, RawBlock, RawBody, RawCell, RawDeck, RawElement, RawPage, RawPiece, RawTrack,
};
use achilles_slide_codec::{Plain, Shape};
use yrs::types::text::YChange;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Doc, Map, MapRef, Out, ReadTxn, Text, Transact, Update, Xml, XmlElementRef, XmlFragment,
    XmlFragmentRef, XmlOut, XmlTextRef,
};

use crate::schema::{IMAGES, PAGES, SETTINGS};

/// The entries of one stored Map. A string, list or map in them is shared with the document.
type Values = Vec<(Arc<str>, Any)>;

#[derive(Default)]
struct StoredPage {
    id: Arc<str>,
    values: Values,
    notes: Vec<StoredBlock>,
    elements: Vec<StoredElement>,
}

#[derive(Default)]
struct StoredElement {
    id: Arc<str>,
    values: Values,
    body: Vec<StoredBlock>,
    rows: Vec<(Arc<str>, Values)>,
    cols: Vec<(Arc<str>, Values)>,
    cells: Vec<StoredCell>,
}

struct StoredCell {
    key: Arc<str>,
    values: Values,
    body: Vec<StoredBlock>,
}

struct StoredBlock {
    name: Arc<str>,
    attrs: Values,
    content: Vec<StoredPiece>,
}

enum StoredPiece {
    Text { text: Arc<str>, marks: Values },
    Element(Arc<str>),
}

/// The parts of a document, out of yrs.
#[derive(Default)]
pub(crate) struct Parts {
    settings: Values,
    images: Values,
    pages: Vec<StoredPage>,
}

/// The deck `doc` reads as.
pub(crate) fn project(doc: &Doc) -> Deck {
    Parts::of(doc).raw().assemble()
}

impl Parts {
    pub(crate) fn of(doc: &Doc) -> Self {
        let txn = doc.transact();
        if !txn.state_vector().is_empty() {
            return Self::read(&txn);
        }
        let seed = achilles_crdt::new_document();
        let update = Update::decode_v1(crate::SEED).ok();
        match update.map(|update| seed.transact_mut().apply_update(update)) {
            Some(Ok(())) => Self::read(&seed.transact()),
            _ => Self::default(),
        }
    }

    fn read(txn: &impl ReadTxn) -> Self {
        let root = |name| txn.get_map(name);
        let of = |map: Option<MapRef>| map.map(|map| values(txn, &map, &[]));
        let pages = root(PAGES).map(|pages| {
            maps(txn, &pages)
                .map(|(id, page)| StoredPage {
                    values: values(txn, &page, &["notes", "elements"]),
                    notes: body(txn, &page, "notes"),
                    elements: elements(txn, &page),
                    id,
                })
                .collect()
        });
        Self {
            settings: of(root(SETTINGS)).unwrap_or_default(),
            images: of(root(IMAGES)).unwrap_or_default(),
            pages: pages.unwrap_or_default(),
        }
    }

    /// The parts as achilles-slide-codec takes them, borrowed.
    pub(crate) fn raw(&self) -> RawDeck<'_, Stored<'_>> {
        RawDeck {
            settings: entries(&self.settings),
            images: entries(&self.images),
            pages: self.pages.iter().map(raw_page).collect(),
        }
    }
}

/// The entries of a map that are Maps themselves.
fn maps<'t, T: ReadTxn>(txn: &'t T, map: &MapRef) -> impl Iterator<Item = (Arc<str>, MapRef)> + 't {
    let found: Vec<(Arc<str>, MapRef)> = map
        .iter(txn)
        .filter_map(|(key, value)| match value {
            Out::YMap(map) => Some((Arc::from(key), map)),
            _ => None,
        })
        .collect();
    found.into_iter()
}

/// The plain entries of a map, without the keys of its shared types.
fn values(txn: &impl ReadTxn, map: &MapRef, shared: &[&str]) -> Values {
    map.iter(txn)
        .filter(|(key, _)| !shared.contains(key))
        .map(|(key, value)| (Arc::from(key), plain(value)))
        .collect()
}

/// A shared type where a value belongs reads as nothing that a rule takes.
fn plain(value: Out) -> Any {
    match value {
        Out::Any(any) => any,
        _ => Any::Undefined,
    }
}

fn map_at(txn: &impl ReadTxn, map: &MapRef, key: &str) -> Option<MapRef> {
    match map.get(txn, key) {
        Some(Out::YMap(map)) => Some(map),
        _ => None,
    }
}

fn elements(txn: &impl ReadTxn, page: &MapRef) -> Vec<StoredElement> {
    let Some(elements) = map_at(txn, page, "elements") else {
        return Vec::new();
    };
    let tracks = |element: &MapRef, key: &str| match map_at(txn, element, key) {
        Some(tracks) => maps(txn, &tracks)
            .map(|(id, track)| (id, values(txn, &track, &[])))
            .collect(),
        None => Vec::new(),
    };
    let cells = |element: &MapRef| match map_at(txn, element, "cells") {
        Some(cells) => maps(txn, &cells)
            .map(|(key, cell)| StoredCell {
                values: values(txn, &cell, &["body"]),
                body: body(txn, &cell, "body"),
                key,
            })
            .collect(),
        None => Vec::new(),
    };
    maps(txn, &elements)
        .map(|(id, element)| StoredElement {
            values: values(txn, &element, &["body", "rows", "cols", "cells"]),
            body: body(txn, &element, "body"),
            rows: tracks(&element, "rows"),
            cols: tracks(&element, "cols"),
            cells: cells(&element),
            id,
        })
        .collect()
}

/// The children of the fragment under `key`. A text that stands there by itself is a block no
/// reader knows.
fn body(txn: &impl ReadTxn, map: &MapRef, key: &str) -> Vec<StoredBlock> {
    let Some(Out::YXmlFragment(fragment)) = map.get(txn, key) else {
        return Vec::new();
    };
    blocks(txn, &fragment)
}

fn blocks(txn: &impl ReadTxn, fragment: &XmlFragmentRef) -> Vec<StoredBlock> {
    fragment
        .children(txn)
        .map(|child| match child {
            XmlOut::Element(element) => block(txn, &element),
            _ => StoredBlock {
                name: Arc::from(""),
                attrs: Vec::new(),
                content: Vec::new(),
            },
        })
        .collect()
}

fn block(txn: &impl ReadTxn, element: &XmlElementRef) -> StoredBlock {
    let attrs = element
        .attributes(txn)
        .map(|(key, value)| (Arc::from(key), plain(value)))
        .collect();
    let mut content = Vec::new();
    for child in element.children(txn) {
        match child {
            XmlOut::Text(text) => runs(txn, &text, &mut content),
            XmlOut::Element(inline) => content.push(StoredPiece::Element(inline.tag().clone())),
            XmlOut::Fragment(_) => content.push(StoredPiece::Element(Arc::from(""))),
        }
    }
    StoredBlock {
        name: element.tag().clone(),
        attrs,
        content,
    }
}

/// The runs of a text, each with the formats on it.
fn runs(txn: &impl ReadTxn, text: &XmlTextRef, content: &mut Vec<StoredPiece>) {
    for run in text.diff(txn, YChange::identity) {
        let marks = run.attributes.map(|attributes| {
            let attributes = attributes.into_iter();
            attributes.collect::<Values>()
        });
        content.push(match run.insert {
            Out::Any(Any::String(text)) => StoredPiece::Text {
                text,
                marks: marks.unwrap_or_default(),
            },
            _ => StoredPiece::Element(Arc::from("")),
        });
    }
}

fn entries(values: &Values) -> Entries<'_, Stored<'_>> {
    values
        .iter()
        .map(|(key, value)| (&**key, Stored(value)))
        .collect()
}

fn raw_body(body: &[StoredBlock]) -> RawBody<'_, Stored<'_>> {
    body.iter()
        .map(|block| RawBlock {
            name: &block.name,
            attrs: entries(&block.attrs),
            content: block.content.iter().map(raw_piece).collect(),
        })
        .collect()
}

fn raw_piece(piece: &StoredPiece) -> RawPiece<'_, Stored<'_>> {
    match piece {
        StoredPiece::Text { text, marks } => RawPiece::Text {
            text,
            marks: entries(marks),
        },
        StoredPiece::Element(name) => RawPiece::Element { name },
    }
}

fn raw_page(page: &StoredPage) -> RawPage<'_, Stored<'_>> {
    RawPage {
        id: &page.id,
        values: entries(&page.values),
        notes: raw_body(&page.notes),
        elements: page.elements.iter().map(raw_element).collect(),
    }
}

fn raw_element(element: &StoredElement) -> RawElement<'_, Stored<'_>> {
    RawElement {
        id: &element.id,
        values: entries(&element.values),
        body: raw_body(&element.body),
        rows: element.rows.iter().map(raw_track).collect(),
        cols: element.cols.iter().map(raw_track).collect(),
        cells: element
            .cells
            .iter()
            .map(|cell| RawCell {
                key: &cell.key,
                values: entries(&cell.values),
                body: raw_body(&cell.body),
            })
            .collect(),
    }
}

fn raw_track((id, values): &(Arc<str>, Values)) -> RawTrack<'_, Stored<'_>> {
    RawTrack {
        id,
        values: entries(values),
    }
}

/// The codec's [`Plain`] over a value of the document. A rule goes only as deep as it knows, so no
/// value is walked further than that.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Stored<'a>(&'a Any);

impl<'a> Plain<'a> for Stored<'a> {
    fn shape(self) -> Shape<'a> {
        match self.0 {
            Any::Null => Shape::Null,
            Any::Bool(flag) => Shape::Bool(*flag),
            Any::Number(number) => number.as_f64().map_or(Shape::Other, Shape::Number),
            Any::String(text) => Shape::Text(text),
            Any::Array(items) => Shape::List(items.len()),
            Any::Map(entries) => Shape::Map(entries.len()),
            _ => Shape::Other,
        }
    }

    fn items(self) -> impl Iterator<Item = Self> {
        let items = match self.0 {
            Any::Array(items) => &items[..],
            _ => &[],
        };
        items.iter().map(Stored)
    }

    fn entries(self) -> impl Iterator<Item = (&'a str, Self)> {
        let entries = match self.0 {
            Any::Map(entries) => Some(entries),
            _ => None,
        };
        entries
            .into_iter()
            .flat_map(|entries| entries.iter())
            .map(|(key, value)| (key.as_str(), Stored(value)))
    }
}
