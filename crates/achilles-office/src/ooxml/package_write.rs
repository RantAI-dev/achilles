//! Writes a package. The same calls give the same bytes: entries come in a fixed order with
//! one fixed time stamp.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Seek, SeekFrom, Write};

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::archive::{MAX_EXPANSION_RATIO, RATIO_CHECK_MIN_DECOMPRESSED_BYTES};
use crate::error::OfficeError;
use crate::ooxml::part_name::PartName;
use crate::ooxml::relationship::Target;
use crate::ooxml::xml_in::namespace;
use crate::ooxml::xml_out::document;

const RELATIONSHIPS_TYPE: &str = "application/vnd.openxmlformats-package.relationships+xml";

struct Part {
    name: PartName,
    content_type: String,
    data: Vec<u8>,
}

/// One ZIP entry to write: its name, its bytes and how they are held.
type Entry<'a> = (&'a str, &'a [u8], CompressionMethod);

struct Link {
    id: String,
    kind: String,
    target: Target,
}

/// Collects parts and relationships, then writes them.
///
/// A part name is ASCII letters, digits, `-`, `_` and `.` in `/`-separated segments, so it
/// is never percent-encoded. A broken package is the server's fault, so those refusals are
/// [`OfficeError::Internal`].
#[derive(Default)]
pub struct PackageWriter {
    parts: Vec<Part>,
    names: BTreeSet<PartName>,
    /// The links of each source, of the package under `None`, in call order.
    links: BTreeMap<Option<PartName>, Vec<Link>>,
}

impl PackageWriter {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_part(
        &mut self,
        name: &str,
        content_type: &str,
        data: Vec<u8>,
    ) -> Result<(), OfficeError> {
        let name = writable(name)?;
        if !self.names.insert(name.clone()) {
            return Err(broken("part name used twice", name.as_str()));
        }
        self.parts.push(Part {
            name,
            content_type: content_type.to_owned(),
            data,
        });
        Ok(())
    }

    /// Links `source`, the package when `None`, to the part `target`, and returns the id
    /// for the source's XML. Either part may be added later.
    pub fn relate(
        &mut self,
        source: Option<&str>,
        kind: &str,
        target: &str,
    ) -> Result<String, OfficeError> {
        let target = Target::Part(writable(target)?);
        self.link(source, kind, target)
    }

    /// Links `source` to an address outside the package.
    pub fn relate_external(
        &mut self,
        source: Option<&str>,
        kind: &str,
        address: &str,
    ) -> Result<String, OfficeError> {
        self.link(source, kind, Target::External(address.to_owned()))
    }

    fn link(
        &mut self,
        source: Option<&str>,
        kind: &str,
        target: Target,
    ) -> Result<String, OfficeError> {
        let source = source.map(writable).transpose()?;
        let links = self.links.entry(source).or_default();
        let id = format!("rId{}", links.len() + 1);
        links.push(Link {
            id: id.clone(),
            kind: kind.to_owned(),
            target,
        });
        Ok(id)
    }

    /// Writes the package, and stops with [`OfficeError::PayloadTooLarge`] as soon as it
    /// would pass `max_bytes`.
    ///
    /// A package that deflates further than the import guard's ratio allows has its largest
    /// entries stored instead. That keeps the ratio only: the guard's limits on compressed
    /// size, total size and entry count are not checked here. A single very repetitive part
    /// over the format's compressed limit, for example, is refused whether it is stored
    /// (size) or deflated (ratio).
    pub fn write(self, max_bytes: u64) -> Result<Vec<u8>, OfficeError> {
        for (source, links) in &self.links {
            let targets = links.iter().filter_map(|link| match &link.target {
                Target::Part(name) => Some(name),
                Target::External(_) => None,
            });
            for name in source.iter().chain(targets) {
                if !self.names.contains(name) {
                    return Err(broken("relationship without its part", name.as_str()));
                }
            }
        }
        let types = self.content_types()?;
        let root = self.relationships_part(None)?;
        let mut beside = Vec::with_capacity(self.parts.len());
        for part in &self.parts {
            beside.push(self.relationships_part(Some(&part.name))?);
        }
        let mut entries: Vec<Entry<'_>> = Vec::new();
        let deflated = CompressionMethod::Deflated;
        entries.push(("[Content_Types].xml", &types, deflated));
        if let Some((name, data)) = &root {
            entries.push((name.zip_name(), data, deflated));
        }
        for (part, links) in self.parts.iter().zip(&beside) {
            entries.push((part.name.zip_name(), &part.data, method(&part.content_type)));
            if let Some((name, data)) = links {
                entries.push((name.zip_name(), data, deflated));
            }
        }
        let bytes = zip_package(&entries, max_bytes)?;
        let total = entries.iter().fold(0_u64, |total, (_, data, _)| {
            total.saturating_add(data.len() as u64)
        });
        // What the guard of `archive` refuses, over the same entries it counts.
        if total <= RATIO_CHECK_MIN_DECOMPRESSED_BYTES
            || total <= MAX_EXPANSION_RATIO.saturating_mul(bytes.len() as u64)
        {
            return Ok(bytes);
        }
        drop(bytes);
        store_largest(&mut entries, total);
        zip_package(&entries, max_bytes)
    }

    /// The `.rels` part of `source`, unless it links to nothing.
    fn relationships_part(
        &self,
        source: Option<&PartName>,
    ) -> Result<Option<(PartName, Vec<u8>)>, OfficeError> {
        let Some(links) = self.links.get(&source.cloned()) else {
            return Ok(None);
        };
        let root = [("xmlns", namespace::PACKAGE_RELATIONSHIPS)];
        let data = document("Relationships", &root, |writer| {
            for link in links {
                let (target, external) = match &link.target {
                    Target::Part(name) => (relative(source, name), false),
                    Target::External(address) => (address.clone(), true),
                };
                let mut attributes = vec![
                    ("Id", link.id.as_str()),
                    ("Type", link.kind.as_str()),
                    ("Target", target.as_str()),
                ];
                if external {
                    attributes.push(("TargetMode", "External"));
                }
                writer.empty("Relationship", &attributes);
            }
            Ok(())
        })?;
        Ok(Some((PartName::relationships_of(source), data)))
    }

    /// A part that is not XML gets its type from its extension where it can; every XML part,
    /// and a second type under one extension, gets an override.
    fn content_types(&self) -> Result<Vec<u8>, OfficeError> {
        let mut defaults = BTreeMap::from([
            ("rels".to_owned(), RELATIONSHIPS_TYPE),
            ("xml".to_owned(), "application/xml"),
        ]);
        let mut overrides = Vec::new();
        for part in &self.parts {
            let by_extension = part.name.extension().is_some_and(|extension| {
                let extension = extension.to_ascii_lowercase();
                extension != "xml"
                    && *defaults.entry(extension).or_insert(&part.content_type) == part.content_type
            });
            if !by_extension {
                overrides.push(part);
            }
        }
        let root = [("xmlns", namespace::CONTENT_TYPES)];
        document("Types", &root, |writer| {
            for (extension, content_type) in &defaults {
                writer.empty(
                    "Default",
                    &[("Extension", extension), ("ContentType", content_type)],
                );
            }
            for part in overrides {
                writer.empty(
                    "Override",
                    &[
                        ("PartName", part.name.as_str()),
                        ("ContentType", &part.content_type),
                    ],
                );
            }
            Ok(())
        })
    }
}

/// A name the writer may give a part.
fn writable(name: &str) -> Result<PartName, OfficeError> {
    let path = name.strip_prefix('/').unwrap_or(name);
    let spelled = path.split('/').all(|segment| {
        !segment.is_empty()
            && !segment.ends_with('.')
            && !segment.eq_ignore_ascii_case("_rels")
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    });
    PartName::new(path)
        .ok()
        .filter(|part| {
            let reserved = part
                .extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("rels"));
            spelled && !reserved
        })
        .ok_or_else(|| broken("part name not allowed", name))
}

fn broken(what: &str, name: &str) -> OfficeError {
    OfficeError::Internal(format!("{what}: {name}"))
}

/// Pictures are stored: deflating compressed pixels only costs time. A vector picture that
/// is XML still deflates.
fn method(content_type: &str) -> CompressionMethod {
    if content_type.starts_with("image/") && !content_type.ends_with("+xml") {
        CompressionMethod::Stored
    } else {
        CompressionMethod::Deflated
    }
}

/// The relative reference from the folder of `source` to `target`.
fn relative(source: Option<&PartName>, target: &PartName) -> String {
    let from = source.map_or_else(Vec::new, PartName::folders);
    let to: Vec<&str> = target.zip_name().split('/').collect();
    let folders = to.len().saturating_sub(1);
    let common = from
        .iter()
        .zip(to.iter().take(folders))
        .take_while(|(a, b)| a == b)
        .count();
    let up = "../".repeat(from.len() - common);
    let down: Vec<&str> = to.into_iter().skip(common).collect();
    format!("{up}{}", down.join("/"))
}

/// Stores the largest deflated entries until they alone are one part in
/// `MAX_EXPANSION_RATIO` of `total`; the package is longer than they are. Not every entry:
/// many large parts stored could pass the cap on the package.
fn store_largest(entries: &mut [Entry<'_>], total: u64) {
    let mut deflated: Vec<&mut Entry<'_>> = entries
        .iter_mut()
        .filter(|(_, _, method)| *method == CompressionMethod::Deflated)
        .collect();
    // The sort is stable, so entries of one size keep their order.
    deflated.sort_by_key(|(_, data, _)| Reverse(data.len()));
    let mut stored = 0_u64;
    for (_, data, method) in deflated {
        if stored.saturating_mul(MAX_EXPANSION_RATIO) >= total {
            break;
        }
        *method = CompressionMethod::Stored;
        stored = stored.saturating_add(data.len() as u64);
    }
}

/// The archive of `entries`, or [`OfficeError::PayloadTooLarge`] past `max_bytes`.
fn zip_package(entries: &[Entry<'_>], max_bytes: u64) -> Result<Vec<u8>, OfficeError> {
    let mut sink = CappedSink::new(max_bytes);
    let written = zip_entries(&mut sink, entries);
    if sink.full {
        return Err(OfficeError::PayloadTooLarge);
    }
    written.map_err(|error| OfficeError::Internal(error.to_string()))?;
    Ok(sink.bytes)
}

fn zip_entries(sink: &mut CappedSink, entries: &[Entry<'_>]) -> zip::result::ZipResult<()> {
    let mut zip = ZipWriter::new(sink);
    for (name, data, method) in entries {
        // The default time stamp is the clock when `zip` has its `time` feature.
        let options = SimpleFileOptions::default()
            .compression_method(*method)
            .last_modified_time(zip::DateTime::default())
            .unix_permissions(0o644);
        zip.start_file(*name, options)?;
        zip.write_all(data)?;
    }
    zip.finish()?;
    Ok(())
}

/// A memory sink that fails the first write past its cap. After that it keeps nothing and
/// accepts everything, so that the `ZipWriter` can be dropped without a second failure.
struct CappedSink {
    bytes: Vec<u8>,
    position: u64,
    max_bytes: u64,
    full: bool,
}

impl CappedSink {
    const fn new(max_bytes: u64) -> Self {
        Self {
            bytes: Vec::new(),
            position: 0,
            max_bytes,
            full: false,
        }
    }
}

impl Write for CappedSink {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let end = self.position.saturating_add(data.len() as u64);
        if !self.full && end > self.max_bytes {
            self.full = true;
            self.bytes = Vec::new();
            return Err(std::io::Error::other("package over its cap"));
        }
        if !self.full {
            let start = usize::try_from(self.position).map_err(std::io::Error::other)?;
            let end = usize::try_from(end).map_err(std::io::Error::other)?;
            if self.bytes.len() < end {
                self.bytes.resize(end, 0);
            }
            if let Some(slot) = self.bytes.get_mut(start..end) {
                slot.copy_from_slice(data);
            }
        }
        self.position = end;
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Seek for CappedSink {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let position = match to {
            SeekFrom::Start(position) => Some(position),
            SeekFrom::Current(offset) => self.position.checked_add_signed(offset),
            SeekFrom::End(offset) => (self.bytes.len() as u64).checked_add_signed(offset),
        };
        self.position = position.ok_or_else(|| std::io::Error::other("seek before the start"))?;
        Ok(self.position)
    }
}
