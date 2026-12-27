//! The pictures of a deck: what kind they are, told by their bytes, and their sides, read from the
//! header only.

use std::collections::HashMap;

use achilles_office::OfficeError;
use achilles_office::ooxml::package_read::PackageReader;
use achilles_office::ooxml::part_name::PartName;
use achilles_slide_codec::limits::MAX_IMAGE_SIDE_PX;

use super::deck::Ids;

/// The most different pictures of one file, their most bytes each and together.
const MAX_PICTURES: usize = 200;
const MAX_PICTURE_BYTES: usize = 10 << 20;
const MAX_ALL_BYTES: usize = 100 << 20;

/// One picture of the file. The importer stores the bytes of `part` and makes the `images` entry
/// `id` of them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadPicture {
    pub id: String,
    /// The decoded name of the ZIP entry. It is looked up as it stands and never read as a
    /// `PartName` again, which would decode it a second time.
    pub part: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Default)]
pub(crate) struct Pictures {
    pub(crate) list: Vec<ReadPicture>,
    seen: HashMap<PartName, Option<String>>,
    parts: Vec<PartName>,
    bytes: usize,
}

impl Pictures {
    /// The image id of the picture in `part`, and nothing when it is no picture a deck takes.
    /// Equal bytes are one picture, whatever their parts are called.
    pub(crate) fn add(
        &mut self,
        package: &PackageReader,
        part: PartName,
        ids: &mut Ids,
    ) -> Result<Option<String>, OfficeError> {
        if let Some(id) = self.seen.get(&part) {
            return Ok(id.clone());
        }
        let bytes = package.part(&part)?;
        let same = self.parts.iter().zip(&self.list);
        let mut same = same.filter(|(other, _)| package.part(other).is_ok_and(|b| b == bytes));
        if let Some((_, picture)) = same.next() {
            let id = Some(picture.id.clone());
            self.seen.insert(part, id.clone());
            return Ok(id);
        }
        let sides = dimensions(bytes).filter(|sides| {
            let fits = |side: &u32| *side > 0 && i64::from(*side) <= MAX_IMAGE_SIDE_PX;
            bytes.len() <= MAX_PICTURE_BYTES && sides.iter().all(fits)
        });
        let id = match sides {
            Some([width, height]) => {
                self.bytes += bytes.len();
                if self.list.len() >= MAX_PICTURES || self.bytes > MAX_ALL_BYTES {
                    return Err(OfficeError::PayloadTooLarge);
                }
                let id = ids.next();
                self.parts.push(part.clone());
                self.list.push(ReadPicture {
                    id: id.clone(),
                    part: part.zip_name().to_owned(),
                    width,
                    height,
                });
                Some(id)
            }
            None => None,
        };
        self.seen.insert(part, id.clone());
        Ok(id)
    }
}

/// `[width, height]` of a PNG, JPEG or GIF.
fn dimensions(bytes: &[u8]) -> Option<[u32; 2]> {
    let big = |at: usize| {
        let four: [u8; 4] = bytes.get(at..at + 4)?.try_into().ok()?;
        Some(u32::from_be_bytes(four))
    };
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.get(12..16) == Some(b"IHDR") {
        return Some([big(16)?, big(20)?]);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        let little =
            |at: usize| Some(u32::from(*bytes.get(at)?) | u32::from(*bytes.get(at + 1)?) << 8);
        return Some([little(6)?, little(8)?]);
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return jpeg(bytes);
    }
    None
}

/// Walks the segments of a JPEG to its frame header.
fn jpeg(bytes: &[u8]) -> Option<[u32; 2]> {
    let short = |at: usize| Some(u32::from(*bytes.get(at)?) << 8 | u32::from(*bytes.get(at + 1)?));
    let mut at = 2;
    loop {
        if *bytes.get(at)? != 0xFF {
            return None;
        }
        let marker = *bytes.get(at + 1)?;
        match marker {
            0xFF => at += 1,
            0x01 | 0xD0..=0xD7 => at += 2,
            // Start of frame, the three that are tables or reserved left out.
            0xC0..=0xCF if ![0xC4, 0xC8, 0xCC].contains(&marker) => {
                return Some([short(at + 7)?, short(at + 5)?]);
            }
            // The picture data begins, or the file ends.
            0xD9 | 0xDA => return None,
            _ => at += 2 + usize::try_from(short(at + 2)?).ok()?,
        }
    }
}
