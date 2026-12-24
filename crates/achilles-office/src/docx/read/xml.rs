//! One XML part as a small tree, built under a budget that every part of a file shares.
//!
//! Only what the reader can use is kept: elements of the namespaces it names, the text of the
//! elements that hold text, and no revision ids.

use crate::error::OfficeError;
use crate::ooxml::xml_in::{Element, Node, XmlReader, namespace};

/// The most bytes of one part the reader parses.
const MAX_PART_BYTES: usize = 32 << 20;
/// Limits the elements and attributes of all parts together, like the other limits.
const MAX_ELEMENTS: usize = 800_000;
const MAX_ATTRIBUTES: usize = 1_000_000;

const W14: &str = "http://schemas.microsoft.com/office/word/2010/wordml";
const MATH: &str = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const VML: &str = "urn:schemas-microsoft-com:vml";
const OFFICE_VML: &str = "urn:schemas-microsoft-com:office:office";
const PICTURE_PREFIXES: [&str; 3] = [
    "http://schemas.openxmlformats.org/drawingml/",
    "http://schemas.microsoft.com/office/word/2010/wordprocessing",
    "http://purl.oclc.org/ooxml/drawingml/",
];
/// The extensions whose `mc:Choice` is taken: shapes and groups, whose text boxes we keep.
const UNDERSTOOD: &[&str] = &[
    "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
    "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
];

/// What is never read below an element of this name: the older side of a tracked change.
const UNREAD: [&str; 10] = [
    "del",
    "moveFrom",
    "pPrChange",
    "rPrChange",
    "sectPrChange",
    "tblPrChange",
    "tblGridChange",
    "trPrChange",
    "tcPrChange",
    "numberingChange",
];

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Space {
    #[default]
    Word,
    Word14,
    Math,
    Vml,
    /// DrawingML and the shapes of Word, told apart by local name.
    Drawing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AttrSpace {
    /// Written without a prefix, or in the Word namespace: the reader does not care which.
    Plain,
    Relationship,
    Word14,
    Xml,
}

#[derive(Debug, Default)]
pub(super) struct Xml {
    pub(super) space: Space,
    pub(super) name: Box<str>,
    attrs: Box<[(AttrSpace, Box<str>, Box<str>)]>,
    pub(super) kids: Vec<Xml>,
    pub(super) text: String,
}

impl Xml {
    /// Whether this is the element `name` of the Word namespace.
    pub(super) fn is(&self, name: &str) -> bool {
        self.space == Space::Word && &*self.name == name
    }

    /// The first child of the Word namespace with this name.
    pub(super) fn child(&self, name: &str) -> Option<&Xml> {
        self.kids.iter().find(|kid| kid.is(name))
    }

    pub(super) fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Xml> {
        self.kids.iter().filter(move |kid| kid.is(name))
    }

    /// The first element of this local name at any depth, whatever its namespace.
    pub(super) fn find(&self, name: &str) -> Option<&Xml> {
        self.kids.iter().find_map(|kid| {
            if &*kid.name == name {
                Some(kid)
            } else {
                kid.find(name)
            }
        })
    }

    fn value(&self, space: AttrSpace, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(of, key, _)| *of == space && &**key == name)
            .map(|(_, _, value)| &**value)
    }

    pub(super) fn attr(&self, name: &str) -> Option<&str> {
        self.value(AttrSpace::Plain, name)
    }

    /// An attribute that names a relationship, such as `r:id`.
    pub(super) fn rel(&self, name: &str) -> Option<&str> {
        self.value(AttrSpace::Relationship, name)
    }

    pub(super) fn attr14(&self, name: &str) -> Option<&str> {
        self.value(AttrSpace::Word14, name)
    }

    /// Whether blanks at the ends of the text count.
    pub(super) fn preserves_space(&self) -> bool {
        self.value(AttrSpace::Xml, "space") == Some("preserve")
    }

    /// The `w:val` of the child `name`.
    pub(super) fn val(&self, name: &str) -> Option<&str> {
        self.child(name)?.attr("val")
    }

    pub(super) fn int(&self, name: &str) -> Option<i64> {
        self.attr(name)?.trim().parse().ok()
    }

    /// The `w:val` of the child `name` as a number.
    pub(super) fn val_int(&self, name: &str) -> Option<i64> {
        self.child(name)?.int("val")
    }

    /// An on/off child: there with no value or a true one.
    pub(super) fn flag(&self, name: &str) -> Option<bool> {
        let element = self.child(name)?;
        Some(!matches!(
            element.attr("val"),
            Some("0" | "false" | "off" | "none")
        ))
    }
}

fn space_of(uri: &str) -> Option<Space> {
    match uri {
        namespace::WORDPROCESSING => Some(Space::Word),
        W14 => Some(Space::Word14),
        MATH => Some(Space::Math),
        VML | OFFICE_VML => Some(Space::Vml),
        _ if PICTURE_PREFIXES
            .iter()
            .any(|prefix| uri.starts_with(prefix)) =>
        {
            Some(Space::Drawing)
        }
        _ => None,
    }
}

fn attributes_of(element: &Element) -> Box<[(AttrSpace, Box<str>, Box<str>)]> {
    element
        .attributes()
        .filter_map(|(space, name, value)| {
            let space = match space {
                "" | namespace::WORDPROCESSING => AttrSpace::Plain,
                namespace::RELATIONSHIPS => AttrSpace::Relationship,
                namespace::XML => AttrSpace::Xml,
                W14 if name == "val" => AttrSpace::Word14,
                _ => return None,
            };
            (!name.starts_with("rsid")).then(|| (space, name.into(), value.into()))
        })
        .collect()
}

/// What the parts read so far have taken.
#[derive(Debug, Default)]
pub(super) struct Budget {
    elements: usize,
    attributes: usize,
}

impl Budget {
    /// The root element of a part. A `DOCTYPE` or an entity is refused by the reader.
    pub(super) fn parse(&mut self, bytes: &[u8]) -> Result<Xml, OfficeError> {
        if bytes.len() > MAX_PART_BYTES {
            return Err(OfficeError::PayloadTooLarge);
        }
        let mut reader = XmlReader::new(bytes, UNDERSTOOD)?;
        let mut open = vec![Xml::default()];
        loop {
            match reader.next_node()? {
                Node::Start(element) => {
                    // A name of another vocabulary is nothing this reader knows.
                    let Some(space) = space_of(element.namespace()) else {
                        reader.skip()?;
                        continue;
                    };
                    let attrs = attributes_of(&element);
                    self.elements += 1;
                    self.attributes += attrs.len();
                    if self.elements > MAX_ELEMENTS || self.attributes > MAX_ATTRIBUTES {
                        return Err(OfficeError::PayloadTooLarge);
                    }
                    let node = Xml {
                        space,
                        name: element.local_name().into(),
                        attrs,
                        ..Xml::default()
                    };
                    if space == Space::Word && UNREAD.contains(&element.local_name()) {
                        reader.skip()?;
                        open.last_mut().ok_or(OfficeError::Invalid)?.kids.push(node);
                    } else {
                        open.push(node);
                    }
                }
                Node::End => {
                    let mut done = open.pop().ok_or(OfficeError::Invalid)?;
                    done.kids.shrink_to_fit();
                    open.last_mut().ok_or(OfficeError::Invalid)?.kids.push(done);
                }
                Node::Text(text) => {
                    // Blanks between elements are of no use, and `w:t`, `w:instrText` and `m:t`
                    // are the elements that hold text.
                    if let Some(node) = open.last_mut()
                        && matches!(&*node.name, "t" | "instrText")
                    {
                        if node.text.is_empty() {
                            node.text = text;
                        } else {
                            node.text.push_str(&text);
                        }
                    }
                }
                Node::Eof => break,
            }
        }
        let document = open.pop().filter(|_| open.is_empty());
        document
            .and_then(|document| document.kids.into_iter().next())
            .ok_or(OfficeError::Invalid)
    }
}
