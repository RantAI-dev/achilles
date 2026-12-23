//! A small XML writer for OOXML parts. An element is written by a call that takes its content
//! as a closure, so there is no way to leave one open or to close one twice.
//!
//! Element and attribute names are `&'static str`: they come from code, never from a user's
//! data. Text and attribute values are escaped, and characters XML 1.0 forbids are dropped.

use crate::error::OfficeError;

const DECLARATION: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"yes\"?>\r\n";
const SPACE_ATTRIBUTE: &str = "xml:space";

/// Writes one document with `root` as its only root element.
pub fn document(
    root: &'static str,
    attributes: &[(&'static str, &str)],
    body: impl FnOnce(&mut XmlWriter) -> Result<(), OfficeError>,
) -> Result<Vec<u8>, OfficeError> {
    let mut writer = XmlWriter {
        output: DECLARATION.to_owned(),
        tag_open: false,
    };
    writer.element(root, attributes, body)?;
    Ok(writer.output.into_bytes())
}

/// The inside of an element of a [`document`].
pub struct XmlWriter {
    output: String,
    /// The last start tag still lacks its `>`, so it can still become `<name/>`.
    tag_open: bool,
}

impl XmlWriter {
    /// Writes an element whose content is whatever `body` writes, and returns what `body` returns.
    pub fn element<R>(
        &mut self,
        name: &'static str,
        attributes: &[(&'static str, &str)],
        body: impl FnOnce(&mut Self) -> R,
    ) -> R {
        self.start(name, attributes);
        let result = body(self);
        self.end(name);
        result
    }

    /// Writes an element with no content.
    pub fn empty(&mut self, name: &'static str, attributes: &[(&'static str, &str)]) {
        self.element(name, attributes, |_| {});
    }

    /// Writes an element that holds text only. No attribute is added: DrawingML's `a:t` is a
    /// plain `xsd:string`, which allows none.
    pub fn text_element(
        &mut self,
        name: &'static str,
        attributes: &[(&'static str, &str)],
        text: &str,
    ) {
        self.start(name, attributes);
        if text.chars().any(is_xml_char) {
            self.close_tag();
            self.escape(text, false);
        }
        self.end(name);
    }

    /// [`Self::text_element`] with `xml:space="preserve"` when a blank at either end would
    /// otherwise be trimmed by the application that reads it. Only for an element whose schema
    /// allows the attribute, such as Word's `w:t`.
    pub fn text_element_preserving_space(
        &mut self,
        name: &'static str,
        attributes: &[(&'static str, &str)],
        text: &str,
    ) {
        let mut written = text.chars().filter(|ch| is_xml_char(*ch));
        let first = written.next();
        let last = written.next_back().or(first);
        let is_blank = |ch: Option<char>| matches!(ch, Some(' ' | '\t' | '\r' | '\n'));
        let mut attributes = attributes.to_vec();
        if (is_blank(first) || is_blank(last))
            && !attributes.iter().any(|(key, _)| *key == SPACE_ATTRIBUTE)
        {
            attributes.push((SPACE_ATTRIBUTE, "preserve"));
        }
        self.text_element(name, &attributes, text);
    }

    fn start(&mut self, name: &'static str, attributes: &[(&'static str, &str)]) {
        self.close_tag();
        self.output.push('<');
        self.output.push_str(name);
        for (key, value) in attributes {
            self.attribute(key, value);
        }
        self.tag_open = true;
    }

    fn attribute(&mut self, name: &str, value: &str) {
        self.output.push(' ');
        self.output.push_str(name);
        self.output.push_str("=\"");
        self.escape(value, true);
        self.output.push('"');
    }

    fn close_tag(&mut self) {
        if self.tag_open {
            self.output.push('>');
            self.tag_open = false;
        }
    }

    fn end(&mut self, name: &'static str) {
        if self.tag_open {
            self.output.push_str("/>");
            self.tag_open = false;
        } else {
            self.output.push_str("</");
            self.output.push_str(name);
            self.output.push('>');
        }
    }

    fn escape(&mut self, text: &str, in_attribute: bool) {
        for ch in text.chars().filter(|ch| is_xml_char(*ch)) {
            match ch {
                '&' => self.output.push_str("&amp;"),
                '<' => self.output.push_str("&lt;"),
                '>' => self.output.push_str("&gt;"),
                '"' if in_attribute => self.output.push_str("&quot;"),
                // A reader turns a literal CR into LF, and literal blanks in an attribute
                // value into spaces; a reference survives both.
                '\r' => self.output.push_str("&#13;"),
                '\t' if in_attribute => self.output.push_str("&#9;"),
                '\n' if in_attribute => self.output.push_str("&#10;"),
                other => self.output.push(other),
            }
        }
    }
}

/// The `Char` production of XML 1.0.
fn is_xml_char(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\r' | '\u{20}'..='\u{D7FF}' | '\u{E000}'..='\u{FFFD}' | '\u{10000}'..
    )
}
