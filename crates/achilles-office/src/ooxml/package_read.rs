//! Reads a package from the entries the ZIP guard extracted.

use std::collections::{BTreeMap, BTreeSet};

use crate::archive::SafeEntry;
use crate::error::OfficeError;
use crate::ooxml::part_name::PartName;
use crate::ooxml::relationship::{Relationship, Target};
use crate::ooxml::xml_in::{Element, Node, XmlReader, namespace};

const CONTENT_TYPES_PART: &str = "/[Content_Types].xml";
/// The most entries of one content types or relationships part.
const MAX_ENTRIES: usize = 65_536;
/// The most attributes those entries may carry together.
const MAX_ENTRY_ATTRIBUTES: usize = 500_000;

/// The parts of one package. Following relationships is left to the caller, so a cycle
/// between parts is never walked here.
pub struct PackageReader {
    parts: BTreeMap<PartName, Vec<u8>>,
    /// Content type by lowercase extension.
    defaults: BTreeMap<String, String>,
    overrides: BTreeMap<PartName, String>,
}

impl PackageReader {
    /// Refuses two entries for one part name, and a package without content types.
    pub fn new(entries: Vec<SafeEntry>) -> Result<Self, OfficeError> {
        let mut parts = BTreeMap::new();
        for entry in entries {
            let name = PartName::new(&entry.name)?;
            if parts.insert(name, entry.data).is_some() {
                return Err(OfficeError::Invalid);
            }
        }
        let types = parts
            .remove(&PartName::new(CONTENT_TYPES_PART)?)
            .ok_or(OfficeError::Invalid)?;
        let mut defaults = BTreeMap::new();
        let mut overrides = BTreeMap::new();
        for element in children(&types, namespace::CONTENT_TYPES, "Types")? {
            let content_type = || required(&element, "ContentType");
            let repeated = if element.is(namespace::CONTENT_TYPES, "Default") {
                let extension = required(&element, "Extension")?.to_ascii_lowercase();
                defaults.insert(extension, content_type()?).is_some()
            } else if element.is(namespace::CONTENT_TYPES, "Override") {
                let name = PartName::new(&required(&element, "PartName")?)?;
                overrides.insert(name, content_type()?).is_some()
            } else {
                false
            };
            if repeated {
                return Err(OfficeError::Invalid);
            }
        }
        Ok(Self {
            parts,
            defaults,
            overrides,
        })
    }

    /// Every part but the content types, ordered by name.
    pub fn part_names(&self) -> impl Iterator<Item = &PartName> {
        self.parts.keys()
    }

    #[must_use]
    pub fn contains(&self, name: &PartName) -> bool {
        self.parts.contains_key(name)
    }

    /// The bytes of a part. A part that is not there is [`OfficeError::Invalid`].
    pub fn part(&self, name: &PartName) -> Result<&[u8], OfficeError> {
        self.parts
            .get(name)
            .map(Vec::as_slice)
            .ok_or(OfficeError::Invalid)
    }

    /// By override, then by extension.
    #[must_use]
    pub fn content_type(&self, name: &PartName) -> Option<&str> {
        self.overrides
            .get(name)
            .or_else(|| {
                let extension = name.extension()?.to_ascii_lowercase();
                self.defaults.get(&extension)
            })
            .map(String::as_str)
    }

    /// The relationships of `source`, of the package when `None`, in file order. A source
    /// without a `.rels` part has none.
    pub fn relationships(
        &self,
        source: Option<&PartName>,
    ) -> Result<Vec<Relationship>, OfficeError> {
        let Some(bytes) = self.parts.get(&PartName::relationships_of(source)) else {
            return Ok(Vec::new());
        };
        let mut ids = BTreeSet::new();
        let mut list = Vec::new();
        for element in children(bytes, namespace::PACKAGE_RELATIONSHIPS, "Relationships")? {
            if !element.is(namespace::PACKAGE_RELATIONSHIPS, "Relationship") {
                continue;
            }
            let id = required(&element, "Id")?;
            if !ids.insert(id.clone()) {
                return Err(OfficeError::Invalid);
            }
            let external = match element.attr("TargetMode") {
                None | Some("Internal") => false,
                Some("External") => true,
                Some(_) => return Err(OfficeError::Invalid),
            };
            list.push(Relationship {
                source: source.cloned(),
                id,
                kind: required(&element, "Type")?,
                target: required(&element, "Target")?,
                external,
            });
        }
        Ok(list)
    }

    /// The part the package's `officeDocument` relationships lead to. More than one is
    /// taken only when all of them name the same part.
    pub fn main_part(&self) -> Result<PartName, OfficeError> {
        let mut main = None;
        for relationship in self.relationships(None)? {
            if !relationship.is_kind("officeDocument") {
                continue;
            }
            match relationship.target()? {
                Target::Part(name)
                    if self.contains(&name) && main.as_ref().is_none_or(|main| *main == name) =>
                {
                    main = Some(name);
                }
                _ => return Err(OfficeError::Invalid),
            }
        }
        main.ok_or(OfficeError::Invalid)
    }
}

fn required(element: &Element, name: &str) -> Result<String, OfficeError> {
    element
        .attr(name)
        .map(str::to_owned)
        .ok_or(OfficeError::Invalid)
}

/// The child elements of a document whose root is `root` in `space`.
fn children(bytes: &[u8], space: &str, root: &str) -> Result<Vec<Element>, OfficeError> {
    let mut reader = XmlReader::new(bytes, &[])?;
    let mut children = Vec::new();
    let mut attributes = 0;
    let mut inside = false;
    loop {
        match reader.next_node()? {
            Node::Start(element) if !inside => {
                if !element.is(space, root) {
                    return Err(OfficeError::Invalid);
                }
                inside = true;
            }
            Node::Start(element) => {
                attributes += element.attributes().count();
                if children.len() >= MAX_ENTRIES || attributes > MAX_ENTRY_ATTRIBUTES {
                    return Err(OfficeError::PayloadTooLarge);
                }
                children.push(element);
                reader.skip()?;
            }
            Node::Eof => return Ok(children),
            Node::End | Node::Text(_) => {}
        }
    }
}
