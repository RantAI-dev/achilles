//! A theme: its colours, its two fonts and the widths of its lines.

use achilles_slide_codec::color::SCHEME;

use super::color::hex;
use super::dropped::{GRADIENTS, IMAGES, PATTERN_FILLS};
use super::text::font_name;
use super::xml::Xml;

/// The colours and fonts of the theme Office starts a file with, for a master without a usable one.
const DEFAULT_COLORS: [&str; 12] = [
    "#000000", "#FFFFFF", "#44546A", "#E7E6E6", "#4472C4", "#ED7D31", "#A5A5A5", "#FFC000",
    "#5B9BD5", "#70AD47", "#0563C1", "#954F72",
];
const DEFAULT_FONT: &str = "Calibri";
const DEFAULT_LINE: i64 = 9_525;

pub(crate) struct Theme {
    /// In the order of [`SCHEME`].
    pub(crate) colors: [String; 12],
    pub(crate) major: String,
    pub(crate) minor: String,
    lines: Vec<i64>,
    /// For each background style, the key it is dropped under when it is more than a colour.
    backgrounds: Vec<Option<&'static str>>,
}

impl Theme {
    pub(crate) fn read(part: Option<&Xml>) -> Self {
        let elements = part.and_then(|part| part.child("themeElements"));
        let scheme = elements.and_then(|elements| elements.child("clrScheme"));
        let colors = std::array::from_fn(|at| {
            let name = SCHEME.get(at).copied().unwrap_or_default();
            let slot = scheme.and_then(|scheme| scheme.child(name));
            let found = slot.and_then(|slot| slot.kids.first()).and_then(|color| {
                let value = match &*color.name {
                    "sysClr" => color.attr("lastClr").or(match color.attr("val") {
                        Some("windowText") => Some("000000"),
                        Some("window") => Some("FFFFFF"),
                        _ => None,
                    }),
                    _ => color.attr("val").filter(|_| &*color.name == "srgbClr"),
                };
                value.and_then(hex)
            });
            found.unwrap_or_else(|| {
                DEFAULT_COLORS
                    .get(at)
                    .copied()
                    .unwrap_or_default()
                    .to_owned()
            })
        });
        let fonts = elements.and_then(|elements| elements.child("fontScheme"));
        let font = |name| {
            let latin = fonts.and_then(|fonts| fonts.path(&[name, "latin"]));
            let typeface = latin.and_then(|latin| latin.attr("typeface"));
            let typeface = typeface.filter(|face| !face.starts_with('+'));
            let typeface = typeface.and_then(font_name);
            typeface.unwrap_or_else(|| DEFAULT_FONT.to_owned())
        };
        let lines = elements.and_then(|elements| elements.path(&["fmtScheme", "lnStyleLst"]));
        let widths = lines.into_iter().flat_map(|list| list.all("ln"));
        let backgrounds =
            elements.and_then(|elements| elements.path(&["fmtScheme", "bgFillStyleLst"]));
        let backgrounds = backgrounds.into_iter().flat_map(|list| &list.kids);
        let backgrounds = backgrounds.map(|fill| match &*fill.name {
            "gradFill" => Some(GRADIENTS),
            "blipFill" => Some(IMAGES),
            "pattFill" => Some(PATTERN_FILLS),
            _ => None,
        });
        Self {
            backgrounds: backgrounds.collect(),
            colors,
            major: font("majorFont"),
            minor: font("minorFont"),
            lines: widths
                .map(|ln| ln.int("w").unwrap_or(DEFAULT_LINE))
                .collect(),
        }
    }

    /// What a `bgRef` of `index` loses by reading as its colour. The first style is 1001.
    pub(crate) fn background_loss(&self, index: i64) -> Option<&'static str> {
        let at = index
            .checked_sub(1001)
            .and_then(|at| usize::try_from(at).ok());
        at.and_then(|at| self.backgrounds.get(at).copied().flatten())
    }

    /// The width of the line style `index` of the theme, counted from 1.
    pub(crate) fn line_width(&self, index: i64) -> i64 {
        let at = index.checked_sub(1).and_then(|at| usize::try_from(at).ok());
        let width = at.and_then(|at| self.lines.get(at));
        width.copied().unwrap_or(DEFAULT_LINE)
    }
}
