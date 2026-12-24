//! Word documents (ECMA-376 WordprocessingML) of Achilles Docs.

mod bound;
mod export;
mod read;
mod write;

use std::collections::BTreeMap;

use achilles_doc_codec::PmNode;

use crate::error::OfficeError;
use crate::payload::Dropped;

pub use bound::xml_bound;
pub use export::{
    EXPORT_DOCX, EXPORT_DOCX_LIMITS, InputPicture, MAX_DOCX_BYTES, export_docx, export_input,
};
pub use read::{Imported, read_docx};

/// The picture formats a document part may hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PictureKind {
    Png,
    Jpeg,
    Gif,
}

/// The bytes of one picture, with its size in pixels.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Picture {
    pub kind: PictureKind,
    pub data: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// A written file and what was left out of it: `images` and `internalLinks`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Written {
    pub bytes: Vec<u8>,
    pub dropped: Vec<Dropped>,
}

/// Writes `doc` as a `.docx` of at most `max_bytes`; a larger one is
/// [`OfficeError::PayloadTooLarge`].
///
/// `pictures` is keyed by the `src` of the image nodes. An image without its picture is left
/// out and counted. `doc` is meant to have passed `validate_doc`; one that has not is written
/// as far as it makes sense, or refused.
pub fn write_docx(
    doc: &PmNode,
    pictures: BTreeMap<String, Picture>,
    max_bytes: u64,
) -> Result<Written, OfficeError> {
    write::document(doc, pictures, max_bytes)
}
