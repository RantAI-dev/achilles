//! Office files of a Slides deck (docs/slides.md). No database, no clock and no randomness: the
//! same deck gives the same bytes.

pub mod adjust;
pub mod dropped;
mod read;
mod write;

use achilles_office::Dropped;

pub use read::{ReadPicture, ReadPptx, read_pptx};
pub use write::write_pptx;

/// A picture format that a .pptx holds and PowerPoint draws.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PictureKind {
    Png,
    Jpeg,
    Gif,
}

/// The file behind one entry of a deck's `images`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PictureFile {
    pub bytes: Vec<u8>,
    pub kind: PictureKind,
}

/// A written .pptx, and what of the deck it does not hold.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PptxFile {
    pub bytes: Vec<u8>,
    pub dropped: Vec<Dropped>,
}
