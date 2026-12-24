//! What of a sheet is read here and kept beside what the importer gets: the text of its formulas,
//! which the document stores, and its merged areas, which the importer never sees as it empties
//! the cells under them.

use std::collections::{HashMap, HashSet};

use achilles_office::OfficeError;
use quick_xml::escape::escape;
use quick_xml::events::{BytesEnd, BytesStart, BytesText, Event};

use crate::xlsx_sheet::{area, position};
use crate::xlsx_xml::{attributes, text_of};

/// A 1-based row and column.
pub(crate) type Place = (u32, u32);

/// The formula of one cell.
pub(crate) enum Formula {
    Own(String),
    /// One of the cells a shared formula is for, by its number.
    Shared(u32),
}

#[derive(Default)]
pub(crate) struct SheetKept {
    pub(crate) formulas: HashMap<Place, Formula>,
    /// The cell each shared formula is written for, and its text.
    pub(crate) shared: HashMap<u32, (Place, String)>,
    /// The numbers given to more than one shared formula.
    pub(crate) repeated: HashSet<u32>,
    /// The shared string each cell with a formula has for its cached value.
    pub(crate) strings: HashMap<Place, usize>,
    /// The first and last cell of each merged area.
    pub(crate) merges: Vec<(Place, Place)>,
}

/// The first and last cell of a `ref`, top left first.
pub(crate) fn corners(reference: &str) -> Option<(Place, Place)> {
    let (first, last) = reference.split_once(':').unwrap_or((reference, reference));
    let (first, last) = (position(first)?, position(last)?);
    Some((
        (first.0.min(last.0), first.1.min(last.1)),
        (first.0.max(last.0), first.1.max(last.1)),
    ))
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Type {
    Normal,
    Array,
    Shared,
    Table,
}

/// An `<f>` as it is read, each attribute checked.
pub(crate) struct Element {
    pub(crate) of: Type,
    pub(crate) text: String,
    /// The `ref`, which an array formula and the first cell of a shared one have.
    pub(crate) range: Option<String>,
    /// The number of a shared formula.
    pub(crate) shared: Option<u32>,
    /// Calculated each time.
    pub(crate) always: bool,
}

impl Element {
    pub(crate) fn read(events: &[Event<'_>]) -> Result<Self, OfficeError> {
        let Some(Event::Start(start) | Event::Empty(start)) = events.first() else {
            return Err(OfficeError::Invalid);
        };
        let mut attributes = attributes(start)?;
        let of = match attributes.remove("t").as_deref() {
            None | Some("normal") => Type::Normal,
            Some("array") => Type::Array,
            Some("shared") => Type::Shared,
            Some("dataTable") => Type::Table,
            Some(_) => return Err(OfficeError::Invalid),
        };
        let range = attributes.remove("ref");
        if range.as_deref().is_some_and(|range| area(range).is_none()) && of != Type::Table {
            return Err(OfficeError::Invalid);
        }
        let shared = match of {
            Type::Shared => {
                let number = attributes
                    .remove("si")
                    .and_then(|si| si.parse::<i32>().ok());
                let number = number.and_then(|si| u32::try_from(si).ok());
                Some(number.ok_or(OfficeError::Invalid)?)
            }
            _ => None,
        };
        Ok(Self {
            of,
            text: text_of(events, "f")?,
            range,
            shared,
            always: matches!(attributes.remove("ca").as_deref(), Some("1" | "true")),
        })
    }

    /// Whether it is no formula, only the mark of a cell that is calculated each time.
    pub(crate) fn is_mark(&self) -> bool {
        self.of == Type::Normal && self.always && self.text.is_empty()
    }

    /// The `<f>` the importer is to read.
    pub(crate) fn write(&self) -> Vec<Event<'static>> {
        let mut tag = BytesStart::new("f");
        let of = match self.of {
            Type::Normal => None,
            Type::Array => Some("array"),
            Type::Shared => Some("shared"),
            Type::Table => Some("dataTable"),
        };
        let shared = self.shared.map(|number| number.to_string());
        let always = self.always.then_some("1");
        for (key, value) in [
            ("t", of),
            ("ref", self.range.as_deref()),
            ("si", shared.as_deref()),
            ("ca", always),
        ] {
            if let Some(value) = value {
                tag.push_attribute((key, value));
            }
        }
        if self.text.is_empty() {
            return vec![Event::Empty(tag)];
        }
        vec![
            Event::Start(tag),
            Event::Text(escaped(&self.text)),
            Event::End(BytesEnd::new("f")),
        ]
    }
}

/// The text of an element, so that reading it gives `text` again: a bare carriage return would
/// come back as a line feed.
pub(crate) fn escaped(text: &str) -> BytesText<'static> {
    BytesText::from_escaped(escape(text).replace('\r', "&#13;"))
}
