//! The child task that writes a Word file: the document and its pictures framed into the one
//! input of the child, and the file with what it left out as its answer.
//!
//! The input is a four byte big-endian length, that many bytes of JSON `{"doc":..,"pictures":[..]}`,
//! then the bytes of the pictures in the order the JSON names them.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::time::Duration;

use achilles_blobs::sniff::detect_file;
use achilles_doc_codec::PmNode;
use serde::{Deserialize, Serialize};

use crate::docx::{Picture, PictureKind, write_docx};
use crate::error::OfficeError;
use crate::payload::ImportPayload;
use crate::worker::ChildLimits;

/// The task name. It takes no argument.
pub const EXPORT_DOCX: &str = "export-docx";

/// The size at which a Word export stops (docs/ARCHITECTURE.md §4.6).
pub const MAX_DOCX_BYTES: u64 = 100 << 20;

/// What the child's answer holds beside the file: the length and the list of what was left out.
const FRAME_BYTES: u64 = 16_388;

/// What the child of this task may use.
pub const EXPORT_DOCX_LIMITS: ChildLimits = ChildLimits {
    // A person waits for the download.
    wall: Duration::from_secs(30),
    // The pictures, the file being written from them and the answer copied from it, each up to
    // the cap, and the growth of the file's buffer.
    heap_bytes: 768 << 20,
    output_bytes: MAX_DOCX_BYTES + FRAME_BYTES,
};

/// A picture on its way to the child, keyed by the `src` of the image nodes that show it.
pub struct InputPicture {
    pub src: String,
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

#[derive(Serialize)]
struct HeaderOut<'a> {
    doc: &'a PmNode,
    pictures: Vec<PictureHeader>,
}

#[derive(Deserialize)]
struct HeaderIn {
    doc: PmNode,
    pictures: Vec<PictureHeader>,
}

#[derive(Serialize, Deserialize)]
struct PictureHeader {
    src: String,
    width: u32,
    height: u32,
    bytes: usize,
}

/// The input of one export. The pictures are moved in, each freed as soon as it is in.
///
/// # Errors
///
/// [`OfficeError::Internal`] for a document that does not serialize.
pub fn export_input(doc: &PmNode, pictures: Vec<InputPicture>) -> Result<Vec<u8>, OfficeError> {
    let header = serde_json::to_vec(&HeaderOut {
        doc,
        pictures: pictures
            .iter()
            .map(|picture| PictureHeader {
                src: picture.src.clone(),
                width: picture.width,
                height: picture.height,
                bytes: picture.data.len(),
            })
            .collect(),
    })
    .map_err(|error| OfficeError::Internal(error.to_string()))?;
    let length = u32::try_from(header.len()).map_err(|_| OfficeError::PayloadTooLarge)?;
    let total: usize = pictures.iter().map(|picture| picture.data.len()).sum();
    let mut input = Vec::with_capacity(4 + header.len() + total);
    input.extend_from_slice(&length.to_be_bytes());
    input.extend_from_slice(&header);
    for picture in pictures {
        input.extend_from_slice(&picture.data);
    }
    Ok(input)
}

/// Writes the `.docx` of the input of [`export_input`], as the answer [`ImportPayload`] reads.
/// A picture that is no PNG, JPEG or GIF is left out and counted `images`.
///
/// # Errors
///
/// [`OfficeError::Internal`] for an input [`export_input`] did not make, and
/// [`OfficeError::PayloadTooLarge`] for a file over [`MAX_DOCX_BYTES`].
pub fn export_docx(_args: &[String], input: &mut dyn Read) -> Result<Vec<u8>, OfficeError> {
    let mut length = [0; 4];
    input.read_exact(&mut length).map_err(unread)?;
    let length = u64::from(u32::from_be_bytes(length));
    let mut header = Vec::new();
    input
        .take(length)
        .read_to_end(&mut header)
        .map_err(unread)?;
    let header: HeaderIn = serde_json::from_slice(&header)
        .map_err(|error| OfficeError::Internal(error.to_string()))?;
    let mut pictures = BTreeMap::new();
    for picture in header.pictures {
        // One buffer per picture, read straight off the pipe: the whole input is held once.
        let mut data = vec![0; picture.bytes];
        input.read_exact(&mut data).map_err(unread)?;
        let kind = match detect_file(&data) {
            Some("image/png") => PictureKind::Png,
            Some("image/jpeg") => PictureKind::Jpeg,
            Some("image/gif") => PictureKind::Gif,
            _ => continue,
        };
        let held = Picture {
            kind,
            data,
            width: picture.width,
            height: picture.height,
        };
        pictures.insert(picture.src, held);
    }
    let written = write_docx(&header.doc, pictures, MAX_DOCX_BYTES)?;
    ImportPayload {
        dropped: written.dropped,
        payload: written.bytes,
    }
    .encode()
}

fn unread(error: io::Error) -> OfficeError {
    OfficeError::Internal(format!("the export input was cut: {error}"))
}
