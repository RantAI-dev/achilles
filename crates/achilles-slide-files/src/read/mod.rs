//! A PowerPoint file as a deck (docs/slides.md). The bytes come from somebody else and are read in
//! a child process: they are refused as a whole when the archive or its XML is broken or over a
//! limit, and everything else the document has no key for is left out and counted.

mod color;
mod deck;
mod dropped;
mod fill;
mod notes;
mod package;
mod pages;
mod picture;
mod shapes;
mod store;
mod table;
mod text;
mod theme;
mod transition;
mod xml;

use std::collections::HashMap;

use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_office::{Dropped, OfficeError, OfficeFormat, extract_safe_entries};

pub use picture::ReadPicture;

use self::deck::Ids;
use self::dropped::{Counter, EFFECTS};
use self::package::Rels;
use self::picture::Pictures;
use self::theme::Theme;
use self::xml::Xml;

/// A deck read from a file.
#[derive(Debug)]
pub struct ReadPptx {
    /// The whole document as one Yjs v1 update of client id 2, without the `images` entries.
    pub update: Vec<u8>,
    /// The pictures the document names, each once. The importer adds their `images` entries.
    pub pictures: Vec<ReadPicture>,
    pub dropped: Vec<Dropped>,
}

/// Reads the bytes of a `.pptx`. The update is the whole first document, for
/// `CrdtStore::pack_seed`: the limit of a document holds for it, not that of one update.
///
/// # Errors
///
/// [`OfficeError::Invalid`] or [`OfficeError::UnsafeXml`] for a file that is no sound package of a
/// presentation, and [`OfficeError::PayloadTooLarge`] for one over a limit.
pub fn read_pptx(source: &[u8]) -> Result<ReadPptx, OfficeError> {
    let entries = extract_safe_entries(source, OfficeFormat::Pptx)?;
    let package = PackageReader::new(entries)?;
    let mut reader = Reader {
        package: &package,
        dropped: Counter::default(),
        ids: Ids::default(),
        pictures: Pictures::default(),
        slides: HashMap::new(),
    };
    let (size, pages) = pages::read(&mut reader)?;
    Ok(ReadPptx {
        update: store::write(size, &pages)?,
        pictures: reader.pictures.list,
        dropped: reader.dropped.list(),
    })
}

/// What the reading of all parts shares.
struct Reader<'p> {
    package: &'p PackageReader,
    dropped: Counter,
    ids: Ids,
    pictures: Pictures,
    /// The page id of each slide part, for links to a slide.
    slides: HashMap<PartName, String>,
}

/// What the reading of one part needs beside its XML.
struct Part<'p> {
    rels: Rels,
    theme: &'p Theme,
    /// For a master: what of its `otherStyle` the presentation's defaults put out of sight.
    lost: Vec<deck::Keys>,
}

impl Reader<'_> {
    /// The image id of the picture that a `blipFill` embeds. A linked picture is not opened.
    fn picture(&mut self, part: &Part<'_>, fill: &Xml) -> Result<Option<String>, OfficeError> {
        let Some(blip) = fill.child("blip") else {
            return Ok(None);
        };
        let recolored = ["grayscl", "duotone", "biLevel", "lum", "clrChange"];
        if recolored.iter().any(|name| blip.child(name).is_some()) {
            self.dropped.add(EFFECTS);
        }
        let name = blip.rel("embed").and_then(|id| part.rels.part(id));
        match name {
            Some(name) => self.pictures.add(self.package, name, &mut self.ids),
            None => Ok(None),
        }
    }
}
