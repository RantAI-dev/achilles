//! Attributes built from values, and the roots of the parts.

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_in::namespace;
use achilles_office::ooxml::xml_out::{XmlWriter, document};

/// The attributes of one element. An absent value writes nothing.
#[derive(Default)]
pub(super) struct Attributes(Vec<(&'static str, String)>);

impl Attributes {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with(mut self, name: &'static str, value: impl ToString) -> Self {
        self.0.push((name, value.to_string()));
        self
    }

    pub fn maybe(self, name: &'static str, value: Option<impl ToString>) -> Self {
        match value {
            Some(value) => self.with(name, value),
            None => self,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn borrowed(&self) -> Vec<(&'static str, &str)> {
        let pairs = self.0.iter();
        pairs.map(|(name, value)| (*name, value.as_str())).collect()
    }

    pub fn element<R>(
        &self,
        writer: &mut XmlWriter,
        name: &'static str,
        body: impl FnOnce(&mut XmlWriter) -> R,
    ) -> R {
        writer.element(name, &self.borrowed(), body)
    }

    pub fn empty(&self, writer: &mut XmlWriter, name: &'static str) {
        writer.empty(name, &self.borrowed());
    }
}

/// A part whose root declares DrawingML, the relationships and PresentationML.
pub(super) fn part(
    root: &'static str,
    attributes: Attributes,
    body: impl FnOnce(&mut XmlWriter) -> Result<(), OfficeError>,
) -> Result<Vec<u8>, OfficeError> {
    let mut all = vec![
        ("xmlns:a", namespace::DRAWING),
        ("xmlns:r", namespace::RELATIONSHIPS),
        ("xmlns:p", namespace::PRESENTATION),
    ];
    all.extend(attributes.borrowed());
    document(root, &all, body)
}
