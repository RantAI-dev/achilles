//! Word documents (ECMA-376 WordprocessingML) of Achilles Docs.

mod write;

use std::collections::BTreeMap;

use achilles_doc_codec::PmNode;
use serde::Serialize;

use crate::error::OfficeError;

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

/// Something the document holds that the file does not.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Dropped {
    /// `images` or `internalLinks`.
    pub feature: &'static str,
    pub count: u32,
}

/// A written file and what was left out of it.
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
