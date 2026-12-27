//! A pull reader over one XML part. Names are compared by namespace, never by prefix, the
//! strict spellings of the namespaces read as the transitional ones, and
//! `mc:AlternateContent` is replaced by the branch this reader takes.

use std::collections::HashSet;

use quick_xml::NsReader;
use quick_xml::events::{BytesRef, BytesStart, Event};
use quick_xml::name::{Namespace, QName, ResolveResult};

use crate::error::OfficeError;
use crate::xml::validate_xml;

/// The namespaces this module and its readers name.
pub mod namespace {
    pub const CONTENT_TYPES: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
    pub const DRAWING: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
    pub const MARKUP_COMPATIBILITY: &str =
        "http://schemas.openxmlformats.org/markup-compatibility/2006";
    pub const PACKAGE_RELATIONSHIPS: &str =
        "http://schemas.openxmlformats.org/package/2006/relationships";
    pub const PRESENTATION: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
    pub const RELATIONSHIPS: &str =
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

    pub const WORDPROCESSING: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
    /// What the prefix `xml` stands for, as in `xml:space` and `xml:lang`.
    pub const XML: &str = "http://www.w3.org/XML/1998/namespace";

    const STRICT: [(&str, &str); 4] = [
        ("http://purl.oclc.org/ooxml/drawingml/main", DRAWING),
        (
            "http://purl.oclc.org/ooxml/presentationml/main",
            PRESENTATION,
        ),
        (
            "http://purl.oclc.org/ooxml/wordprocessingml/main",
            WORDPROCESSING,
        ),
        (
            "http://purl.oclc.org/ooxml/officeDocument/relationships",
            RELATIONSHIPS,
        ),
    ];

    /// The transitional spelling of a namespace.
    pub(super) fn transitional(uri: &str) -> &str {
        STRICT
            .iter()
            .find(|(strict, _)| *strict == uri)
            .map_or(uri, |(_, transitional)| transitional)
    }
}

/// The deepest an element may sit.
pub const MAX_DEPTH: usize = 128;
/// The most attributes of one part, namespace declarations included.
pub const MAX_PART_ATTRIBUTES: usize = 2_000_000;
/// Every name is resolved against all the declarations in scope, so their number bounds the
/// work per element. Office declares a few dozen.
const MAX_NAMESPACES_IN_SCOPE: usize = 512;

/// One step through a document. Blanks between elements are text nodes too.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Node {
    Start(Element),
    /// The end of the element of the matching [`Node::Start`].
    End,
    /// The whole run of text up to the next element, with references resolved.
    Text(String),
    Eof,
}

/// A start tag, with its names resolved.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Element {
    namespace: String,
    local_name: String,
    attributes: Vec<(String, String, String)>,
}

impl Element {
    /// The namespace URI, empty for a name in none.
    #[must_use]
    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    #[must_use]
    pub fn local_name(&self) -> &str {
        &self.local_name
    }

    #[must_use]
    pub fn is(&self, namespace: &str, local_name: &str) -> bool {
        self.namespace == namespace && self.local_name == local_name
    }

    /// `(namespace, local name, value)` of each attribute, without the `xmlns` ones.
    pub fn attributes(&self) -> impl Iterator<Item = (&str, &str, &str)> {
        self.attributes
            .iter()
            .map(|(space, name, value)| (space.as_str(), name.as_str(), value.as_str()))
    }

    /// The value of the attribute written without a prefix.
    #[must_use]
    pub fn attr(&self, local_name: &str) -> Option<&str> {
        self.attr_in("", local_name)
    }

    #[must_use]
    pub fn attr_in(&self, namespace: &str, local_name: &str) -> Option<&str> {
        self.attributes()
            .find(|(space, name, _)| *space == namespace && *name == local_name)
            .map(|(_, _, value)| value)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Frame {
    /// An element the caller sees, or one that is being skipped.
    Element,
    /// `mc:AlternateContent`, and whether one of its branches was entered.
    Alternate { taken: bool },
    /// The entered `mc:Choice` or `mc:Fallback`.
    Branch,
}

/// Reads one part. Its bytes pass [`validate_xml`] before the first node.
///
/// Of markup compatibility only `mc:AlternateContent` is applied. `mc:Ignorable`,
/// `mc:MustUnderstand` and `mc:ProcessContent` are not, so a caller must skip the elements
/// and attributes of namespaces it does not know.
pub struct XmlReader<'a> {
    reader: NsReader<&'a [u8]>,
    understood: &'static [&'static str],
    /// The open elements, each with the number of namespaces it declares.
    frames: Vec<(Frame, usize)>,
    declared: usize,
    /// The attributes of the start tags read so far.
    attributes: usize,
    /// The event that ended a run of text. Nothing is read past it, so the reader's
    /// namespace scope is still the one it belongs to.
    pending: Option<Event<'a>>,
}

impl<'a> XmlReader<'a> {
    /// `understood` lists the extension namespaces for which an `mc:Choice` is taken.
    pub fn new(bytes: &'a [u8], understood: &'static [&'static str]) -> Result<Self, OfficeError> {
        validate_xml(bytes)?;
        let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
        let text = std::str::from_utf8(bytes).map_err(|_| OfficeError::Invalid)?;
        let mut reader = NsReader::from_str(text);
        reader.config_mut().expand_empty_elements = true;
        Ok(Self {
            reader,
            understood,
            frames: Vec::new(),
            declared: 0,
            attributes: 0,
            pending: None,
        })
    }

    pub fn next_node(&mut self) -> Result<Node, OfficeError> {
        let mut text = String::new();
        loop {
            let event = self.read()?;
            let in_element = matches!(
                self.frames.last(),
                Some((Frame::Element | Frame::Branch, _))
            );
            match event {
                Event::Text(piece) => {
                    if in_element {
                        text.push_str(&piece.xml10_content().map_err(|_| OfficeError::Invalid)?);
                    }
                }
                Event::CData(piece) => {
                    if in_element {
                        text.push_str(&piece.xml10_content().map_err(|_| OfficeError::Invalid)?);
                    }
                }
                Event::GeneralRef(reference) => {
                    if in_element {
                        text.push(referenced(&reference)?);
                    }
                }
                Event::Comment(_) | Event::Decl(_) | Event::PI(_) | Event::DocType(_) => {}
                other if !text.is_empty() => {
                    self.pending = Some(other);
                    return Ok(Node::Text(text));
                }
                Event::Start(start) => {
                    if let Some(element) = self.open(&start)? {
                        return Ok(Node::Start(element));
                    }
                }
                Event::End(_) => {
                    if self.close() == Some(Frame::Element) {
                        return Ok(Node::End);
                    }
                }
                // `expand_empty_elements` turns each of these into a start and an end.
                Event::Empty(_) => return Err(OfficeError::Invalid),
                Event::Eof => return Ok(Node::Eof),
            }
        }
    }

    /// Passes over the rest of the innermost open element, its end included, without
    /// building anything. Right after a [`Node::Start`] that is the whole element.
    pub fn skip(&mut self) -> Result<(), OfficeError> {
        let Some(target) = self
            .frames
            .iter()
            .rposition(|(frame, _)| *frame == Frame::Element)
        else {
            return Ok(());
        };
        while self.frames.len() > target {
            match self.read()? {
                Event::Start(start) => self.push(&start, Frame::Element)?,
                Event::End(_) => {
                    self.close();
                }
                Event::Eof => return Err(OfficeError::Invalid),
                _ => {}
            }
        }
        Ok(())
    }

    fn read(&mut self) -> Result<Event<'a>, OfficeError> {
        match self.pending.take() {
            Some(event) => Ok(event),
            None => self.reader.read_event().map_err(|_| OfficeError::Invalid),
        }
    }

    fn push(&mut self, start: &BytesStart<'_>, frame: Frame) -> Result<(), OfficeError> {
        let mut declares = 0;
        for attribute in start.attributes().with_checks(false).flatten() {
            self.attributes += 1;
            declares += usize::from(attribute.key.as_namespace_binding().is_some());
        }
        self.declared += declares;
        if self.frames.len() >= MAX_DEPTH
            || self.declared > MAX_NAMESPACES_IN_SCOPE
            || self.attributes > MAX_PART_ATTRIBUTES
        {
            return Err(OfficeError::PayloadTooLarge);
        }
        self.frames.push((frame, declares));
        Ok(())
    }

    fn close(&mut self) -> Option<Frame> {
        let (frame, declares) = self.frames.pop()?;
        self.declared = self.declared.saturating_sub(declares);
        Some(frame)
    }

    /// Enters a start tag: the element the caller sees, or `None` for one that
    /// `mc:AlternateContent` hides.
    fn open(&mut self, start: &BytesStart<'_>) -> Result<Option<Element>, OfficeError> {
        let (space, local_name) = self.reader.resolve_element(start.name());
        let space = namespace_of(&space)?.to_owned();
        let local_name = utf8(local_name.into_inner())?.to_owned();
        let compatibility = space == namespace::MARKUP_COMPATIBILITY;
        if let Some((Frame::Alternate { taken }, _)) = self.frames.last() {
            let chosen = !*taken
                && compatibility
                && (local_name == "Fallback"
                    || local_name == "Choice" && self.understands(start)?);
            if chosen {
                if let Some((frame, _)) = self.frames.last_mut() {
                    *frame = Frame::Alternate { taken: true };
                }
                self.push(start, Frame::Branch)?;
            } else {
                self.push(start, Frame::Element)?;
                self.skip()?;
            }
            return Ok(None);
        }
        if compatibility && local_name == "AlternateContent" {
            self.push(start, Frame::Alternate { taken: false })?;
            return Ok(None);
        }
        self.push(start, Frame::Element)?;
        let mut attributes = Vec::new();
        for attribute in start.attributes().with_checks(false) {
            let attribute = attribute.map_err(|_| OfficeError::Invalid)?;
            if attribute.key.as_namespace_binding().is_some() {
                continue;
            }
            let (attribute_space, name) = self.reader.resolve_attribute(attribute.key);
            let value = attribute
                .decode_and_unescape_value(self.reader.decoder())
                .map_err(|_| OfficeError::Invalid)?;
            attributes.push((
                namespace_of(&attribute_space)?.to_owned(),
                utf8(name.into_inner())?.to_owned(),
                value.into_owned(),
            ));
        }
        // `validate_xml` compares names as written; two prefixes can name one namespace.
        let mut names = HashSet::with_capacity(attributes.len());
        if !attributes
            .iter()
            .all(|(space, name, _)| names.insert((space.as_str(), name.as_str())))
        {
            return Err(OfficeError::Invalid);
        }
        Ok(Some(Element {
            namespace: space,
            local_name,
            attributes,
        }))
    }

    /// Whether every prefix in the `Requires` of an `mc:Choice` names an understood
    /// namespace.
    fn understands(&self, choice: &BytesStart<'_>) -> Result<bool, OfficeError> {
        let mut requires = None;
        for attribute in choice.attributes().with_checks(false) {
            let attribute = attribute.map_err(|_| OfficeError::Invalid)?;
            if attribute.key.into_inner() == b"Requires" {
                requires = Some(
                    attribute
                        .decode_and_unescape_value(self.reader.decoder())
                        .map_err(|_| OfficeError::Invalid)?,
                );
            }
        }
        let Some(requires) = requires else {
            return Ok(false);
        };
        let mut prefixes = requires.split_ascii_whitespace().peekable();
        if prefixes.peek().is_none() {
            return Ok(false);
        }
        Ok(prefixes.all(|prefix| {
            let probe = format!("{prefix}:probe");
            let (space, _) = self.reader.resolve_element(QName(probe.as_bytes()));
            namespace_of(&space).is_ok_and(|space| self.understood.contains(&space))
        }))
    }
}

/// The character a reference stands for.
fn referenced(reference: &BytesRef<'_>) -> Result<char, OfficeError> {
    if let Some(ch) = reference
        .resolve_char_ref()
        .map_err(|_| OfficeError::Invalid)?
    {
        return Ok(ch);
    }
    match &**reference {
        b"amp" => Ok('&'),
        b"lt" => Ok('<'),
        b"gt" => Ok('>'),
        b"quot" => Ok('"'),
        b"apos" => Ok('\''),
        _ => Err(OfficeError::Invalid),
    }
}

fn namespace_of<'a>(resolved: &ResolveResult<'a>) -> Result<&'a str, OfficeError> {
    match resolved {
        ResolveResult::Bound(Namespace(uri)) => Ok(namespace::transitional(utf8(uri)?)),
        ResolveResult::Unbound => Ok(""),
        ResolveResult::Unknown(_) => Err(OfficeError::Invalid),
    }
}

fn utf8(bytes: &[u8]) -> Result<&str, OfficeError> {
    std::str::from_utf8(bytes).map_err(|_| OfficeError::Invalid)
}
