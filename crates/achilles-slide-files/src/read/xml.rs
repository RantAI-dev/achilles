//! One XML part as a small tree. Elements are matched by their local name: the names a slide file
//! uses do not collide between its namespaces, so only attributes keep one.

use achilles_office::OfficeError;
use achilles_office::ooxml::xml_in::{Element, Node, XmlReader, namespace};

/// The most elements, attributes and bytes of one part.
const MAX_ELEMENTS: usize = 400_000;
const MAX_ATTRIBUTES: usize = 800_000;
const MAX_PART_BYTES: usize = 32 << 20;
/// An `mc:Choice` of this namespace is taken: it is how a paragraph holds an equation, which must
/// be seen to be listed.
const UNDERSTOOD: &[&str] = &["http://schemas.microsoft.com/office/drawing/2010/main"];

#[derive(Debug, Default)]
pub(crate) struct Xml {
    pub(crate) name: Box<str>,
    /// Whether it is in the relationship namespace, the local name and the value.
    attrs: Vec<(bool, Box<str>, Box<str>)>,
    pub(crate) kids: Vec<Xml>,
    pub(crate) text: String,
}

impl Xml {
    fn new(element: &Element) -> Self {
        let attrs = element.attributes().map(|(space, name, value)| {
            (space == namespace::RELATIONSHIPS, name.into(), value.into())
        });
        Self {
            name: element.local_name().into(),
            attrs: attrs.collect(),
            ..Self::default()
        }
    }

    pub(crate) fn child(&self, name: &str) -> Option<&Xml> {
        self.kids.iter().find(|kid| &*kid.name == name)
    }

    pub(crate) fn path(&self, names: &[&str]) -> Option<&Xml> {
        names.iter().try_fold(self, |node, name| node.child(name))
    }

    pub(crate) fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Xml> {
        self.kids.iter().filter(move |kid| &*kid.name == name)
    }

    /// The first element of this name at any depth.
    pub(crate) fn find(&self, name: &str) -> Option<&Xml> {
        self.child(name)
            .or_else(|| self.kids.iter().find_map(|kid| kid.find(name)))
    }

    /// How many elements below this one pass `test`.
    pub(crate) fn count(&self, test: &impl Fn(&Xml) -> bool) -> u64 {
        let kids = self.kids.iter();
        kids.map(|kid| u64::from(test(kid)) + kid.count(test)).sum()
    }

    fn value(&self, relationship: bool, name: &str) -> Option<&str> {
        let found = self
            .attrs
            .iter()
            .find(|(space, key, _)| *space == relationship && &**key == name);
        found.map(|(_, _, value)| &**value)
    }

    pub(crate) fn attr(&self, name: &str) -> Option<&str> {
        self.value(false, name)
    }

    /// An attribute that names a relationship, such as `r:id`.
    pub(crate) fn rel(&self, name: &str) -> Option<&str> {
        self.value(true, name)
    }

    pub(crate) fn int(&self, name: &str) -> Option<i64> {
        self.attr(name)?.trim().parse().ok()
    }

    pub(crate) fn flag(&self, name: &str) -> Option<bool> {
        match self.attr(name)? {
            "1" | "true" | "on" => Some(true),
            "0" | "false" | "off" => Some(false),
            _ => None,
        }
    }
}

/// The same, with what PowerPoint 2010 adds taken from its choices.
const NEWER: &[&str] = &["http://schemas.microsoft.com/office/powerpoint/2010/main"];

/// The root element of a part. A `DOCTYPE` or an entity is refused by the reader.
pub(crate) fn parse(bytes: &[u8]) -> Result<Xml, OfficeError> {
    parse_with(bytes, UNDERSTOOD)
}

/// [`parse`] for the one thing that needs the choices of PowerPoint 2010. Elsewhere their
/// fallbacks are wanted: they hold a picture of what only that program draws.
pub(crate) fn parse_newer(bytes: &[u8]) -> Result<Xml, OfficeError> {
    parse_with(bytes, NEWER)
}

fn parse_with(bytes: &[u8], understood: &'static [&'static str]) -> Result<Xml, OfficeError> {
    if bytes.len() > MAX_PART_BYTES {
        return Err(OfficeError::PayloadTooLarge);
    }
    let mut reader = XmlReader::new(bytes, understood)?;
    let mut open = vec![Xml::default()];
    let mut elements = 0_usize;
    let mut attributes = 0_usize;
    loop {
        match reader.next_node()? {
            Node::Start(element) => {
                elements += 1;
                attributes += element.attributes().count();
                if elements > MAX_ELEMENTS || attributes > MAX_ATTRIBUTES {
                    return Err(OfficeError::PayloadTooLarge);
                }
                open.push(Xml::new(&element));
            }
            Node::End => {
                let done = open.pop().ok_or(OfficeError::Invalid)?;
                let parent = open.last_mut().ok_or(OfficeError::Invalid)?;
                parent.kids.push(done);
            }
            Node::Text(text) => {
                match open.last_mut() {
                    // A run of text can be as long as the part: it is moved, not copied.
                    Some(node) if node.text.is_empty() => node.text = text,
                    Some(node) => node.text.push_str(&text),
                    None => {}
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
