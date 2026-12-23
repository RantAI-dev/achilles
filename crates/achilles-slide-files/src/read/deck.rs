//! The deck as the keys a document stores, before it is written: ids, positions and the limits of
//! the whole document.

use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_slide_codec::limits::{
    MAX_BLOCKS, MAX_DECK_CELLS, MAX_DOCUMENT_BYTES, MAX_ELEMENTS, MAX_LIVE_PAGE_ELEMENTS,
};
use achilles_slide_codec::positions::between;
use yrs::Any;

/// The keys of one Map and their values, in the order they are written.
pub(crate) type Keys = Vec<(&'static str, Any)>;

/// A whole number. The document takes no BigInt, so it is stored as a float.
pub(crate) fn num(number: i64) -> Any {
    Any::from(number as f64)
}

pub(crate) fn text(text: &str) -> Any {
    Any::from(text)
}

pub(crate) fn map(keys: Keys) -> Any {
    let entries = keys.into_iter();
    let entries: HashMap<String, Any> = entries.map(|(k, v)| (k.to_owned(), v)).collect();
    Any::from(entries)
}

pub(crate) fn list(items: Vec<Any>) -> Any {
    Any::Array(items.into())
}

pub(crate) struct Page {
    pub(crate) id: String,
    pub(crate) keys: Keys,
    /// Only a slide has notes.
    pub(crate) notes: Option<Body>,
    pub(crate) elements: Vec<Element>,
}

pub(crate) struct Element {
    pub(crate) id: String,
    pub(crate) keys: Keys,
    pub(crate) body: Option<Body>,
    pub(crate) table: Option<Table>,
}

/// The rows, columns and cells of a table element.
pub(crate) struct Table {
    /// Each row and each column with its id.
    pub(crate) rows: Vec<(String, Keys)>,
    pub(crate) cols: Vec<(String, Keys)>,
    pub(crate) cells: Vec<Cell>,
}

pub(crate) struct Cell {
    /// `rowId:colId:nonce`.
    pub(crate) key: String,
    pub(crate) keys: Keys,
    pub(crate) body: Body,
}

/// A text body: never without a paragraph (W3).
pub(crate) type Body = Vec<Paragraph>;

#[derive(Default)]
pub(crate) struct Paragraph {
    pub(crate) attrs: Keys,
    pub(crate) pieces: Vec<Piece>,
}

pub(crate) enum Piece {
    /// Text and its marks.
    Text(String, Keys),
    Break,
    SlideNumber,
}

/// Short ids, in the order things are read. An import's ids have at most 5 characters.
#[derive(Default)]
pub(crate) struct Ids(u32);

impl Ids {
    pub(crate) fn next(&mut self) -> String {
        const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        self.0 += 1;
        let mut rest = self.0 as usize;
        let mut id: Vec<u8> = Vec::new();
        while rest > 0 {
            id.extend(DIGITS.get(rest % DIGITS.len()));
            rest /= DIGITS.len();
        }
        id.iter().rev().map(|digit| char::from(*digit)).collect()
    }
}

/// Gives each of these, which stand in this order, its `pos`.
pub(crate) fn place<'a>(things: impl ExactSizeIterator<Item = &'a mut Keys>) {
    // More than a limit allows gets no position here; the limit refuses it.
    let positions = between(None, None, things.len(), 0).unwrap_or_default();
    for (keys, position) in things.zip(positions) {
        keys.push(("pos", text(&position)));
    }
}

/// What the pages read so far cost the document, at the least. A file that would pass a limit is
/// refused before the document is built, so building it takes a bounded amount of memory.
#[derive(Default)]
pub(crate) struct Budget {
    blocks: usize,
    bytes: usize,
    elements: usize,
    cells: usize,
}

impl Budget {
    pub(crate) fn add(&mut self, page: &Page) -> Result<(), OfficeError> {
        if page.elements.len() > MAX_LIVE_PAGE_ELEMENTS {
            return Err(OfficeError::PayloadTooLarge);
        }
        self.elements += page.elements.len();
        self.blocks += 1;
        self.keys(&page.keys);
        let tables = || page.elements.iter().filter_map(|e| e.table.as_ref());
        for (_, keys) in tables().flat_map(|table| table.rows.iter().chain(&table.cols)) {
            self.blocks += 1;
            self.keys(keys);
        }
        for cell in tables().flat_map(|table| &table.cells) {
            self.cells += 1;
            // Its entry and its body.
            self.blocks += 2;
            self.keys(&cell.keys);
        }
        let notes = page.notes.iter();
        let bodies = page.elements.iter().filter_map(|e| e.body.as_ref());
        let cells = tables().flat_map(|table| table.cells.iter().map(|cell| &cell.body));
        for paragraph in notes.chain(bodies).chain(cells).flatten() {
            self.blocks += 1;
            self.keys(&paragraph.attrs);
            let mut before: &[(&str, Any)] = &[];
            for piece in &paragraph.pieces {
                self.blocks += 1;
                if let Piece::Text(text, marks) = piece {
                    self.bytes += text.len();
                    // A mark that goes on from the run before costs nothing more.
                    for mark in marks.iter().filter(|mark| !before.contains(mark)) {
                        self.blocks += 1;
                        self.bytes += strings(&mark.1);
                    }
                    before = marks;
                }
            }
        }
        for element in &page.elements {
            self.blocks += 1;
            self.keys(&element.keys);
        }
        let over = self.elements > MAX_ELEMENTS
            || self.cells > MAX_DECK_CELLS
            || self.blocks > MAX_BLOCKS
            || self.bytes > MAX_DOCUMENT_BYTES;
        if over {
            return Err(OfficeError::PayloadTooLarge);
        }
        Ok(())
    }

    fn keys(&mut self, keys: &Keys) {
        self.blocks += keys.len();
        self.bytes += keys.iter().map(|(_, value)| strings(value)).sum::<usize>();
    }
}

/// The bytes of the strings in a value, which the document holds at least.
fn strings(value: &Any) -> usize {
    match value {
        Any::String(text) => text.len(),
        Any::Array(items) => items.iter().map(strings).sum(),
        Any::Map(entries) => entries.values().map(strings).sum(),
        _ => 0,
    }
}
