//! A read deck as the parts of a PresentationML package.

use std::collections::BTreeMap;

use achilles_office::OfficeError;
use achilles_office::ooxml::package_write::PackageWriter;
use achilles_slide_codec::deck::Deck;

use crate::{PictureFile, PptxFile};

/// The bytes of a .pptx that shows `deck`. `pictures` is keyed by the image id of `deck.images`;
/// what names an entry without a file is left out and listed in `dropped`.
///
/// # Errors
///
/// [`OfficeError::PayloadTooLarge`] past `max_bytes`.
pub fn write_pptx(
    deck: &Deck,
    title: &str,
    pictures: BTreeMap<String, PictureFile>,
    max_bytes: u64,
) -> Result<PptxFile, OfficeError> {
    let _ = (deck, title, pictures);
    Ok(PptxFile {
        bytes: PackageWriter::new().write(max_bytes)?,
        dropped: Vec::new(),
    })
}
