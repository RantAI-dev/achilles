//! The two forms a stored filter is read from: the encoded values of an update and the tree of a
//! loaded document. Both go through the one rule of achilles-sheet-codec.

use achilles_crdt::{Head, ValueReader};
use achilles_sheet_codec::filter::{Item, Source};
use yrs::Any;

/// The values of an update, read head by head.
pub(crate) struct Encoded<'r, 'a>(pub(crate) &'r mut ValueReader<'a>);

impl<'a> Source<'a> for Encoded<'_, 'a> {
    fn item(&mut self) -> Option<Item<'a>> {
        Some(match self.0.head()? {
            Head::Number(number) => Item::Number(number),
            Head::Text(text) => Item::Text(text),
            Head::Array(count) => Item::List(count),
            Head::Map(count) => Item::Map(count),
            Head::Bool(_) | Head::Other => Item::Other,
        })
    }

    fn key(&mut self) -> Option<&'a str> {
        self.0.text()
    }
}

/// A stored value of a loaded document, walked in the order of its encoding.
pub(crate) struct Loaded<'a>(Vec<Step<'a>>);

enum Step<'a> {
    Value(&'a Any),
    Key(&'a str),
}

impl<'a> Loaded<'a> {
    pub(crate) fn new(value: &'a Any) -> Self {
        Self(vec![Step::Value(value)])
    }
}

impl<'a> Source<'a> for Loaded<'a> {
    fn item(&mut self) -> Option<Item<'a>> {
        let Step::Value(value) = self.0.pop()? else {
            return None;
        };
        Some(match value {
            Any::Number(number) => Item::Number(number.as_f64()?),
            Any::String(text) => Item::Text(text),
            Any::Array(items) => {
                self.0.extend(items.iter().rev().map(Step::Value));
                Item::List(items.len() as u64)
            }
            Any::Map(entries) => {
                for (key, value) in entries.iter() {
                    self.0.push(Step::Value(value));
                    self.0.push(Step::Key(key));
                }
                Item::Map(entries.len() as u64)
            }
            _ => Item::Other,
        })
    }

    fn key(&mut self) -> Option<&'a str> {
        match self.0.pop()? {
            Step::Key(key) => Some(key),
            Step::Value(_) => None,
        }
    }
}
