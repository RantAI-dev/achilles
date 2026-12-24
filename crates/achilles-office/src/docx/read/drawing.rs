//! Pictures and text boxes, from DrawingML and from the older VML.
//!
//! The tree names each distinct picture by a placeholder `src`,
//! `/v1/blobs/00000000-0000-0000-0000-<number>`: a valid blob reference of the same length as a
//! real one, so that a caller puts the address of the stored picture in its place and the document
//! keeps its size. The pictures of [`super::Imported`] say which part each placeholder stands for.

use std::collections::HashMap;

use achilles_blobs::image_dims::{EMBEDDED_IMAGE_MAX_PX, image_dimensions, within_cap};
use achilles_blobs::sniff::detect_file;
use serde_json::Value;

use crate::docx::read::Reader;
use crate::docx::read::runs::{Content, Segment, shortened};
use crate::docx::read::xml::{Space, Xml};
use crate::error::OfficeError;
use crate::ooxml::part_name::PartName;

/// The most distinct pictures of one file and the most bytes of each. Their bytes together are
/// under the 100 MiB the archive guard allows a whole `.docx`.
const MAX_PICTURES: usize = 200;
const MAX_PICTURE_BYTES: usize = 10 << 20;
/// The most bytes of the alternative text and of the title of a picture.
const MAX_LABEL_BYTES: usize = 1_024;
const EMU_PER_PIXEL: i64 = 9_525;
const MAX_SIDE: i64 = 10_000;

/// One distinct picture that the tree shows.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportedPicture {
    /// The `src` of the image nodes that show it.
    pub src: String,
    /// The name of its ZIP entry, to be looked up as it stands.
    pub part: String,
    /// Its sides in pixels, read from its bytes.
    pub width: u32,
    pub height: u32,
}

#[derive(Default)]
pub(super) struct Pictures {
    pub list: Vec<ImportedPicture>,
    /// The placeholder of each part seen, or nothing for one that is no picture.
    seen: HashMap<PartName, Option<String>>,
}

/// What a drawing says about the picture it shows.
#[derive(Default)]
struct Frame<'a> {
    alt: Option<&'a str>,
    title: Option<&'a str>,
    width: Option<i64>,
    height: Option<i64>,
}

/// The elements a drawing is made of that the reader cares about.
#[derive(Default)]
struct Parts<'a> {
    pictures: Vec<&'a Xml>,
    boxes: Vec<&'a Xml>,
    frame: Frame<'a>,
    floating: bool,
    chart: bool,
}

fn collect<'a>(element: &'a Xml, parts: &mut Parts<'a>) {
    match (element.space, &*element.name) {
        (Space::Word, "txbxContent") => {
            parts.boxes.push(element);
            return;
        }
        (Space::Drawing, "blip") | (Space::Vml, "imagedata") => parts.pictures.push(element),
        (Space::Drawing, "anchor") => parts.floating = true,
        (Space::Drawing, "extent") => {
            let pixels = |name: &str| {
                let emu = element.int(name)?;
                Some((emu / EMU_PER_PIXEL).clamp(1, MAX_SIDE))
            };
            parts.frame.width = pixels("cx");
            parts.frame.height = pixels("cy");
        }
        (Space::Drawing, "docPr") => {
            parts.frame.alt = element.attr("descr");
            parts.frame.title = element.attr("title");
        }
        (Space::Vml, "shape") => parts.frame.alt = parts.frame.alt.or(element.attr("alt")),
        (Space::Drawing, "graphicData") => {
            let uri = element.attr("uri").unwrap_or_default();
            parts.chart |= uri.ends_with("/chart") || uri.ends_with("/chartex");
        }
        _ => {}
    }
    for kid in &element.kids {
        collect(kid, parts);
    }
}

impl<'a> Reader<'_> {
    /// Takes one `w:drawing` or `w:pict` of a run.
    pub(super) fn drawing(
        &mut self,
        content: &mut Content<'a>,
        element: &'a Xml,
    ) -> Result<(), OfficeError> {
        let mut parts = Parts::default();
        collect(element, &mut parts);
        if parts.chart {
            self.dropped.add("charts");
            return Ok(());
        }
        if parts.pictures.is_empty() && parts.boxes.is_empty() {
            self.dropped.add("drawings");
        }
        self.dropped.add_all("textBoxes", parts.boxes.len() as u64);
        content.boxes.extend(parts.boxes);
        for picture in parts.pictures {
            if let Some(src) = self.picture(picture)? {
                if parts.floating {
                    self.dropped.add("pageLayout");
                }
                let mut node = self.node("image")?;
                node.attrs.insert("src".to_owned(), Value::from(src));
                let label = |text: Option<&str>| {
                    text.filter(|text| !text.is_empty())
                        .map(|text| Value::from(shortened(text, MAX_LABEL_BYTES)))
                };
                let frame = &parts.frame;
                for (name, value) in [
                    ("alt", label(frame.alt)),
                    ("title", label(frame.title)),
                    ("width", frame.width.map(Value::from)),
                    ("height", frame.height.map(Value::from)),
                ] {
                    if let Some(value) = value {
                        node.attrs.insert(name.to_owned(), value);
                    }
                }
                content.cut();
                content.segments.push(Segment::Image(node));
            }
        }
        Ok(())
    }

    /// The placeholder of the picture an `a:blip` or a `v:imagedata` shows, and nothing for one
    /// that is left out. A linked picture is never fetched.
    fn picture(&mut self, element: &Xml) -> Result<Option<String>, OfficeError> {
        let id = element.rel("embed").or_else(|| element.rel("id"));
        let Some(id) = id else {
            let linked = element.rel("link").or_else(|| element.rel("href"));
            self.dropped.add(if linked.is_some() {
                "externalImages"
            } else {
                "images"
            });
            return Ok(None);
        };
        if self.rels.external(id).is_some() {
            self.dropped.add("externalImages");
            return Ok(None);
        }
        let src = match self.rels.part(self.package, id) {
            Some(part) => self.pictures.add(self.package.part(&part)?, part)?,
            None => None,
        };
        if src.is_none() {
            self.dropped.add("images");
        }
        Ok(src)
    }
}

impl Pictures {
    fn add(&mut self, bytes: &[u8], part: PartName) -> Result<Option<String>, OfficeError> {
        if let Some(src) = self.seen.get(&part) {
            return Ok(src.clone());
        }
        let raster = matches!(
            detect_file(bytes),
            Some("image/png" | "image/jpeg" | "image/gif" | "image/webp")
        );
        let sides =
            image_dimensions(bytes).filter(|_| raster && within_cap(bytes, EMBEDDED_IMAGE_MAX_PX));
        let src = match sides {
            Some((width, height)) => {
                if self.list.len() >= MAX_PICTURES || bytes.len() > MAX_PICTURE_BYTES {
                    return Err(OfficeError::PayloadTooLarge);
                }
                let number = self.list.len() + 1;
                let src = format!("/v1/blobs/00000000-0000-0000-0000-{number:012x}");
                self.list.push(ImportedPicture {
                    src: src.clone(),
                    part: part.zip_name().to_owned(),
                    width,
                    height,
                });
                Some(src)
            }
            None => None,
        };
        self.seen.insert(part, src.clone());
        Ok(src)
    }
}
