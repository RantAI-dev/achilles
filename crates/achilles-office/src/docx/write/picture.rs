//! Image blocks to inline drawings, and their media parts.

use std::collections::BTreeMap;

use achilles_doc_codec::PmNode;

use crate::docx::write::blocks::{Context, Props, Tail, paragraph};
use crate::docx::write::{DOCUMENT_PART, PICTURE_NAMESPACE, State, attr_int, attr_str, clean};
use crate::docx::{Picture, PictureKind};
use crate::error::OfficeError;
use crate::ooxml::package_write::PackageWriter;
use crate::ooxml::relationship;
use crate::ooxml::xml_out::XmlWriter;

/// The width of the text on the page, in English Metric Units.
const TEXT_WIDTH: u128 = 5_731_510;
/// The height of the text on the page, in the same units.
const TEXT_HEIGHT: u128 = 8_863_330;
const PIXEL: u128 = 9_525;
/// Far past any page, and small enough that the arithmetic below cannot overflow.
const MAX_PIXELS: u64 = 1_000_000_000;

impl PictureKind {
    fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpeg",
            Self::Gif => "gif",
        }
    }

    fn content_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
        }
    }
}

/// A picture that has its place in the package.
struct Placed {
    relationship: String,
    name: String,
    width: u32,
    height: u32,
}

pub(super) struct Pictures {
    waiting: BTreeMap<String, Picture>,
    placed: BTreeMap<String, Placed>,
    /// Part name, content type and bytes, added after the XML parts.
    media: Vec<(String, &'static str, Vec<u8>)>,
    drawings: u32,
    missing: u32,
}

impl Pictures {
    pub fn new(waiting: BTreeMap<String, Picture>) -> Self {
        Self {
            waiting,
            placed: BTreeMap::new(),
            media: Vec::new(),
            drawings: 0,
            missing: 0,
        }
    }

    /// Image nodes left out for want of a picture.
    pub fn missing(&self) -> u32 {
        self.missing
    }

    pub fn add_parts(self, package: &mut PackageWriter) -> Result<(), OfficeError> {
        for (name, content_type, data) in self.media {
            package.add_part(&name, content_type, data)?;
        }
        Ok(())
    }

    /// Moves the picture of `src` into the package the first time it is asked for.
    fn place(&mut self, src: &str, package: &mut PackageWriter) -> Result<(), OfficeError> {
        // A source placed before is no longer waiting.
        let Some(picture) = self.waiting.remove(src) else {
            return Ok(());
        };
        let name = format!("image{}.{}", self.media.len() + 1, picture.kind.extension());
        let part = format!("word/media/{name}");
        let relationship =
            package.relate(Some(DOCUMENT_PART), &relationship::kind("image"), &part)?;
        self.media
            .push((part, picture.kind.content_type(), picture.data));
        self.placed.insert(
            src.to_owned(),
            Placed {
                relationship,
                name,
                width: picture.width,
                height: picture.height,
            },
        );
        Ok(())
    }
}

/// The size on the page: the node's, else the pixels', scaled down to fit the text of a page.
/// A node with one side keeps the shape of the picture.
fn extent(node: &PmNode, width: u32, height: u32) -> (u128, u128) {
    let asked = |name: &str| {
        let value = attr_int(node, name).and_then(|value| u64::try_from(value).ok());
        value
            .filter(|value| *value > 0)
            .map(|value| u128::from(value.min(MAX_PIXELS)))
    };
    let (pixels_wide, pixels_high) = (u128::from(width.max(1)), u128::from(height.max(1)));
    let (wide, high) = match (asked("width"), asked("height")) {
        (Some(wide), Some(high)) => (wide, high),
        (Some(wide), None) => (wide, wide.saturating_mul(pixels_high) / pixels_wide),
        (None, Some(high)) => (high.saturating_mul(pixels_wide) / pixels_high, high),
        (None, None) => (pixels_wide, pixels_high),
    };
    let (mut wide, mut high) = (wide.saturating_mul(PIXEL), high.saturating_mul(PIXEL));
    if wide > TEXT_WIDTH {
        high = high.saturating_mul(TEXT_WIDTH) / wide;
        wide = TEXT_WIDTH;
    }
    if high > TEXT_HEIGHT {
        wide = wide.saturating_mul(TEXT_HEIGHT) / high;
        high = TEXT_HEIGHT;
    }
    (wide.max(1), high.max(1))
}

impl State {
    pub(super) fn image(
        &mut self,
        w: &mut XmlWriter,
        node: &PmNode,
        context: Context,
        tail: &mut Tail,
    ) -> Result<(), OfficeError> {
        let src = attr_str(node, "src").unwrap_or_default();
        self.pictures.place(src, &mut self.package)?;
        let pictures = &mut self.pictures;
        let Some(placed) = pictures.placed.get(src) else {
            pictures.missing = pictures.missing.saturating_add(1);
            return Ok(());
        };
        pictures.drawings = pictures.drawings.saturating_add(1);
        let (wide, high) = extent(node, placed.width, placed.height);
        let drawing = Drawing {
            id: pictures.drawings.to_string(),
            size: [wide.to_string(), high.to_string()],
            alt: attr_str(node, "alt").map(clean),
            title: attr_str(node, "title").map(clean),
            placed,
        };
        let props = Props::styled(context.text_style(), context);
        paragraph(w, props, tail, |w| {
            w.element("w:r", &[], |w| {
                w.element("w:drawing", &[], |w| drawing.write(w));
            });
        });
        Ok(())
    }
}

struct Drawing<'a> {
    id: String,
    size: [String; 2],
    alt: Option<String>,
    title: Option<String>,
    placed: &'a Placed,
}

impl Drawing<'_> {
    fn write(&self, w: &mut XmlWriter) {
        let [wide, high] = &self.size;
        let size = [("cx", wide.as_str()), ("cy", high.as_str())];
        let none = [
            ("distT", "0"),
            ("distB", "0"),
            ("distL", "0"),
            ("distR", "0"),
        ];
        w.element("wp:inline", &none, |w| {
            w.empty("wp:extent", &size);
            let name = format!("Picture {}", self.id);
            let mut properties = vec![("id", self.id.as_str()), ("name", name.as_str())];
            if let Some(alt) = &self.alt {
                properties.push(("descr", alt));
            }
            if let Some(title) = &self.title {
                properties.push(("title", title));
            }
            w.empty("wp:docPr", &properties);
            w.element("wp:cNvGraphicFramePr", &[], |w| {
                w.empty("a:graphicFrameLocks", &[("noChangeAspect", "1")]);
            });
            w.element("a:graphic", &[], |w| {
                w.element("a:graphicData", &[("uri", PICTURE_NAMESPACE)], |w| {
                    self.picture(w, &size);
                });
            });
        });
    }

    fn picture(&self, w: &mut XmlWriter, size: &[(&'static str, &str)]) {
        w.element("pic:pic", &[], |w| {
            w.element("pic:nvPicPr", &[], |w| {
                w.empty("pic:cNvPr", &[("id", "0"), ("name", &self.placed.name)]);
                w.empty("pic:cNvPicPr", &[]);
            });
            w.element("pic:blipFill", &[], |w| {
                w.empty("a:blip", &[("r:embed", &self.placed.relationship)]);
                w.element("a:stretch", &[], |w| w.empty("a:fillRect", &[]));
            });
            w.element("pic:spPr", &[], |w| {
                w.element("a:xfrm", &[], |w| {
                    w.empty("a:off", &[("x", "0"), ("y", "0")]);
                    w.empty("a:ext", size);
                });
                w.element("a:prstGeom", &[("prst", "rect")], |w| {
                    w.empty("a:avLst", &[]);
                });
            });
        });
    }
}
