//! Reads a `.docx` into a Docs tree. Pure: bytes in, the tree and what was left out of it out.
//!
//! A table comes out as the text of its cells. Pictures, drawings, text boxes, notes, headers and
//! footers are left out. All of it is listed.
//!
//! The file is somebody else's. The archive guard and the XML reader bound what is read, the
//! reader bounds what it keeps and what it builds, and an external target is never opened.

mod blocks;
mod dropped;
mod fields;
mod lists;
mod numbering;
mod runs;
mod styles;
mod xml;

use std::collections::{BTreeSet, HashMap, HashSet};

use achilles_doc_codec::{Limits, PmNode, normalize_doc, schema, validate_doc};

use crate::archive::extract_safe_entries;
use crate::docx::read::dropped::Counter;
use crate::docx::read::fields::Fields;
use crate::docx::read::lists::Assembler;
use crate::docx::read::numbering::Numbering;
use crate::docx::read::styles::Styles;
use crate::docx::read::xml::{Budget, Space, Xml};
use crate::error::OfficeError;
use crate::format::OfficeFormat;
use crate::ooxml::package_read::PackageReader;
use crate::ooxml::part_name::PartName;
use crate::ooxml::relationship::{Relationship, Target};
use crate::payload::Dropped;

/// The most relationships of one part.
const MAX_RELATIONSHIPS: usize = 10_000;

/// A document read from a `.docx`.
#[derive(Clone, Debug, PartialEq)]
pub struct Imported {
    /// The `doc` node, normalized and valid.
    pub doc: PmNode,
    /// What the file has and the document does not, by key.
    pub dropped: Vec<Dropped>,
}

/// The nodes made so far, so that building stops at the limit of the schema.
struct Nodes {
    made: usize,
    max: usize,
}

impl Nodes {
    fn make(&mut self, kind: &str) -> Result<PmNode, OfficeError> {
        self.made += 1;
        if self.made > self.max {
            return Err(OfficeError::PayloadTooLarge);
        }
        Ok(PmNode {
            kind: kind.to_owned(),
            attrs: Default::default(),
            content: Vec::new(),
            text: None,
            marks: Vec::new(),
        })
    }

    /// Gives back nodes that were made and are not kept.
    fn release(&mut self, count: usize) {
        self.made = self.made.saturating_sub(count);
    }
}

/// The relationships of one part.
#[derive(Default)]
struct Rels(HashMap<String, Relationship>);

impl Rels {
    fn of(package: &PackageReader, part: &PartName) -> Result<Self, OfficeError> {
        let list = package.relationships(Some(part))?;
        if list.len() > MAX_RELATIONSHIPS {
            return Err(OfficeError::PayloadTooLarge);
        }
        Ok(Self(
            list.into_iter()
                .map(|relationship| (relationship.id().to_owned(), relationship))
                .collect(),
        ))
    }

    /// The address outside the package that `id` names.
    fn external(&self, id: &str) -> Option<String> {
        match self.0.get(id)?.target() {
            Ok(Target::External(address)) => Some(address),
            _ => None,
        }
    }

    /// The part of the package that a relationship of this kind leads to.
    fn of_kind(&self, package: &PackageReader, kind: &str) -> Option<PartName> {
        let mut parts = self.0.values().filter(|of| of.is_kind(kind));
        parts.find_map(|of| match of.target() {
            Ok(Target::Part(part)) if package.contains(&part) => Some(part),
            _ => None,
        })
    }

    /// The header and footer parts, each once.
    fn around(&self, package: &PackageReader) -> BTreeSet<PartName> {
        let around = self.0.values();
        around
            .filter(|of| of.is_kind("header") || of.is_kind("footer"))
            .filter_map(|of| match of.target() {
                Ok(Target::Part(part)) if package.contains(&part) => Some(part),
                _ => None,
            })
            .collect()
    }
}

/// Whether a header or a footer shows anything.
fn shows(element: &Xml) -> bool {
    let here = match (element.space, &*element.name) {
        (Space::Word, "t") => !element.text.trim().is_empty(),
        (Space::Word, "drawing" | "pict" | "object") => true,
        _ => false,
    };
    here || element.kids.iter().any(shows)
}

/// What reading the body needs and collects.
struct Reader {
    styles: Styles,
    numbering: Numbering,
    rels: Rels,
    fields: Fields,
    dropped: Counter,
    nodes: Nodes,
    limits: Limits,
    /// Text of a paragraph whose mark was deleted, for the next one.
    carried: Vec<PmNode>,
    /// The lists whose labels have been counted as not kept.
    unkept_lists: HashSet<i64>,
}

impl Reader {
    fn node(&mut self, kind: &str) -> Result<PmNode, OfficeError> {
        self.nodes.make(kind)
    }
}

/// Reads the `.docx` in `bytes`.
///
/// # Errors
///
/// [`OfficeError::UnsupportedMediaType`] for what is no ZIP, [`OfficeError::Invalid`] for a
/// package or a part that is broken or missing, [`OfficeError::UnsafeXml`] for a `DOCTYPE` or an
/// entity, and [`OfficeError::PayloadTooLarge`] for a file, a part or a document over a limit.
pub fn read_docx(bytes: &[u8]) -> Result<Imported, OfficeError> {
    let package = PackageReader::new(extract_safe_entries(bytes, OfficeFormat::Docx)?)?;
    let main = package.main_part()?;
    let rels = Rels::of(&package, &main)?;
    let schema = schema().map_err(|error| OfficeError::Internal(error.to_string()))?;
    let limits = schema.limits.clone();
    let mut budget = Budget::default();
    let mut part = |kind: &str| -> Result<Option<Xml>, OfficeError> {
        let Some(name) = rels.of_kind(&package, kind) else {
            return Ok(None);
        };
        budget.parse(package.part(&name)?).map(Some)
    };

    let mut styles = match part("styles")? {
        Some(root) => Styles::read(&root)?,
        None => Styles::default(),
    };
    let numbering = match part("numbering")? {
        Some(root) => Numbering::read(&root, &mut styles)?,
        None => Numbering::default(),
    };
    let document = budget.parse(package.part(&main)?)?;
    let body = document
        .child("body")
        .filter(|_| document.is("document"))
        .ok_or(OfficeError::Invalid)?;
    let mut shown = 0;
    for name in rels.around(&package) {
        if shows(&budget.parse(package.part(&name)?)?) {
            shown += 1;
        }
    }

    let mut reader = Reader {
        styles,
        numbering,
        rels,
        fields: Fields::default(),
        dropped: Counter::default(),
        nodes: Nodes {
            made: 0,
            max: limits.max_nodes,
        },
        limits,
        carried: Vec::new(),
        unkept_lists: HashSet::new(),
    };
    let macros = package.part_names().any(|name| {
        name.as_str()
            .to_ascii_lowercase()
            .ends_with("/vbaproject.bin")
    });
    if macros {
        reader.dropped.add("macros");
    }
    reader.dropped.add_all("headersFooters", shown);
    let mut doc = reader.node("doc")?;
    reader.fields.scan(body);
    let mut top = Assembler::new(
        1,
        reader.limits.max_depth,
        reader.limits.max_textblock_bytes,
    );
    reader.blocks(body, &mut top)?;
    reader.flush_carried(&mut top)?;
    let (blocks, flattened) = top.finish(&mut reader.nodes)?;
    reader.dropped.add_all("listLevels", flattened);

    doc.content = blocks;
    if doc.content.is_empty() {
        doc.content.push(reader.node("paragraph")?);
    }
    if doc.content.len() > reader.limits.max_top_level_block_nodes {
        return Err(OfficeError::PayloadTooLarge);
    }
    normalize_doc(&mut doc);
    // Nothing downstream has to repair what a strange file led to.
    validate_doc(&doc).map_err(|error| OfficeError::Internal(error.to_string()))?;
    Ok(Imported {
        doc,
        dropped: reader.dropped.list(),
    })
}
