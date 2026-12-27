use std::collections::BTreeMap;

use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::ooxml::relationship::Target;
use achilles_office::ooxml::xml_in::{Element, Node, XmlReader, namespace};
use achilles_office::{OfficeFormat, extract_safe_entries, validate_xml};
use achilles_slide_codec::deck::Deck;
use achilles_slide_files::{PictureFile, PictureKind, PptxFile, write_pptx};
use serde_json::Value as Json;

use crate::shared;

pub const EVERY_FEATURE: &str = include_str!("fixtures/every_feature.json");
pub const CAP: u64 = 50 * 1024 * 1024;
const P14: &str = "http://schemas.microsoft.com/office/powerpoint/2010/main";

pub fn deck(parts: &Json) -> Deck {
    shared::parts::raw(&shared::value(parts)).assemble()
}

pub fn every_feature() -> Deck {
    deck(&serde_json::from_str(EVERY_FEATURE).unwrap())
}

pub fn seed() -> Deck {
    achilles_slides::stored_deck(&achilles_crdt::new_document())
}

/// The files of the pictures of [`every_feature`]; `gone` has none.
pub fn pictures() -> BTreeMap<String, PictureFile> {
    let file = |bytes: &[u8], kind| PictureFile {
        bytes: bytes.to_vec(),
        kind,
    };
    BTreeMap::from([
        (
            "wide".to_owned(),
            file(include_bytes!("fixtures/wide.png"), PictureKind::Png),
        ),
        (
            "tall".to_owned(),
            file(include_bytes!("fixtures/tall.jpg"), PictureKind::Jpeg),
        ),
        (
            "square".to_owned(),
            file(include_bytes!("fixtures/square.gif"), PictureKind::Gif),
        ),
    ])
}

pub fn written(deck: &Deck) -> PptxFile {
    write_pptx(deck, "Quarterly review", pictures(), CAP).unwrap()
}

/// A package as our own import guard reads it, each XML part checked.
pub struct Package {
    pub reader: PackageReader,
}

impl Package {
    pub fn open(bytes: &[u8]) -> Self {
        let entries = extract_safe_entries(bytes, OfficeFormat::Pptx).unwrap();
        for entry in &entries {
            if entry.name.ends_with(".xml") || entry.name.ends_with(".rels") {
                validate_xml(&entry.data).unwrap_or_else(|e| panic!("{}: {e}", entry.name));
            }
        }
        Self {
            reader: PackageReader::new(entries).unwrap(),
        }
    }

    pub fn of(deck: &Deck) -> Self {
        Self::open(&written(deck).bytes)
    }

    /// The names of the parts, the relationship parts left out.
    pub fn parts(&self) -> Vec<String> {
        let names = self
            .reader
            .part_names()
            .map(|name| name.as_str().to_owned());
        names.filter(|name| !name.ends_with(".rels")).collect()
    }

    pub fn has(&self, name: &str) -> bool {
        self.reader.contains(&PartName::new(name).unwrap())
    }

    pub fn text(&self, name: &str) -> String {
        let bytes = self.reader.part(&PartName::new(name).unwrap()).unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    pub fn xml(&self, name: &str) -> Xml {
        Xml::read(self.text(name).as_bytes())
    }

    /// `(id, kind, target)` of each relationship of a part, of the package when `None`. The kind
    /// is the last step of its type.
    pub fn links(&self, source: Option<&str>) -> Vec<(String, String, Target)> {
        let source = source.map(|name| PartName::new(name).unwrap());
        let links = self.reader.relationships(source.as_ref()).unwrap();
        let read = links.iter().map(|link| {
            let kind = link.type_uri().rsplit('/').next().unwrap();
            (
                link.id().to_owned(),
                kind.to_owned(),
                link.target().unwrap(),
            )
        });
        read.collect()
    }
}

/// An element of a part, with the usual prefix of its namespace.
#[derive(Debug, Default)]
pub struct Xml {
    pub name: String,
    pub attributes: Vec<(String, String)>,
    pub children: Vec<Xml>,
    pub text: String,
}

impl Xml {
    pub fn read(bytes: &[u8]) -> Self {
        let mut reader = XmlReader::new(bytes, &[P14]).unwrap();
        loop {
            if let Node::Start(element) = reader.next_node().unwrap() {
                return Self::element(&mut reader, &element);
            }
        }
    }

    fn element(reader: &mut XmlReader<'_>, element: &Element) -> Self {
        let prefix = |space: &str| match space {
            namespace::PRESENTATION => "p:",
            namespace::DRAWING => "a:",
            namespace::RELATIONSHIPS => "r:",
            P14 => "p14:",
            _ => "",
        };
        let name = format!("{}{}", prefix(element.namespace()), element.local_name());
        let attributes = element
            .attributes()
            .map(|(space, name, value)| (format!("{}{name}", prefix(space)), value.to_owned()))
            .collect();
        let mut xml = Self {
            name,
            attributes,
            ..Self::default()
        };
        loop {
            match reader.next_node().unwrap() {
                Node::Start(child) => xml.children.push(Self::element(reader, &child)),
                Node::Text(text) => xml.text.push_str(&text),
                Node::End | Node::Eof => return xml,
            }
        }
    }

    pub fn attr(&self, name: &str) -> Option<&str> {
        let found = self.attributes.iter().find(|(key, _)| key == name);
        found.map(|(_, value)| value.as_str())
    }

    /// Every element of this one, itself included, that has this name.
    pub fn all(&self, name: &str) -> Vec<&Xml> {
        let mut found = Vec::new();
        self.walk(&mut |xml| {
            if xml.name == name {
                found.push(xml);
            }
        });
        found
    }

    pub fn walk<'a>(&'a self, visit: &mut impl FnMut(&'a Xml)) {
        visit(self);
        for child in &self.children {
            child.walk(visit);
        }
    }

    /// The first child with this name.
    pub fn child(&self, name: &str) -> Option<&Xml> {
        self.children.iter().find(|child| child.name == name)
    }

    pub fn path(&self, names: &[&str]) -> Option<&Xml> {
        names.iter().try_fold(self, |xml, name| xml.child(name))
    }

    /// The object of a page whose `cNvPr` has this name.
    pub fn object(&self, name: &str) -> &Xml {
        let objects = ["p:sp", "p:cxnSp", "p:pic", "p:graphicFrame", "p:grpSp"];
        let named = |xml: &&Xml| {
            let properties = xml.children.first().and_then(|nv| nv.child("p:cNvPr"));
            properties.and_then(|cnv| cnv.attr("name")) == Some(name)
        };
        let found = objects.iter().flat_map(|kind| self.all(kind)).find(named);
        found.unwrap_or_else(|| panic!("no object {name}"))
    }

    /// The text of its runs and fields.
    pub fn words(&self) -> String {
        self.all("a:t").iter().map(|t| t.text.as_str()).collect()
    }
}
