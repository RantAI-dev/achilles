//! Colours, fills, lines, geometry and transforms of DrawingML.

use achilles_office::OfficeError;
use achilles_office::ooxml::color::{Change, Color, ColorBase, SchemeColor};
use achilles_office::ooxml::units::{FixedPercent, Percent};
use achilles_office::ooxml::xml_out::XmlWriter;
use achilles_slide_codec::color as deck;
use achilles_slide_codec::limits::ALL_PERMILLE;
use achilles_slide_codec::paint::{Fill, Line};

use super::refs::PageRefs;
use super::xml::Attributes;

/// The colour with its changes in the order of R6. A base that is no colour writes nothing.
pub(super) fn color(writer: &mut XmlWriter, color: &deck::Color) {
    let base = match &color.base {
        deck::ColorBase::Rgb(text) => rgb(text).map(ColorBase::Srgb),
        deck::ColorBase::Theme(name) => SchemeColor::parse(name).map(ColorBase::Scheme),
    };
    let Some(base) = base else {
        return;
    };
    // The rules hold each of these inside `i32`.
    let percent = |part: u32| Percent::new(i32::try_from(part).unwrap_or(i32::MAX));
    let fixed = |part: u32| FixedPercent::new(percent(part));
    let changes = [
        color.tint.map(|part| Change::Tint(fixed(part))),
        color.shade.map(|part| Change::Shade(fixed(part))),
        color.lum_mod.map(|part| Change::LumMod(percent(part))),
        color.lum_off.map(|off| Change::LumOff(Percent::new(off))),
        color.alpha.map(|part| Change::Alpha(fixed(part))),
    ];
    Color {
        base,
        changes: changes.into_iter().flatten().collect(),
    }
    .write(writer);
}

/// The three parts of `#RRGGBB`.
fn rgb(text: &str) -> Option<[u8; 3]> {
    let number = u32::from_str_radix(text.strip_prefix('#')?, 16).ok()?;
    let [_, red, green, blue] = number.to_be_bytes();
    Some([red, green, blue])
}

pub(super) fn solid(writer: &mut XmlWriter, paint: &deck::Color) {
    writer.element("a:solidFill", &[], |writer| color(writer, paint));
}

/// How far `cover` cuts each side of a picture to the shape of its box: left, top, right, bottom.
fn cover(picture: [u32; 2], boxed: [i64; 2]) -> [i64; 4] {
    let [width, height] = picture.map(i128::from);
    let [wide, high] = boxed.map(i128::from);
    let (own, wanted) = (width * high, wide * height);
    if own <= 0 || wanted <= 0 {
        return [0; 4];
    }
    let half = i128::from(ALL_PERMILLE) / 2;
    let cut = |kept: i128, whole: i128| {
        let cut = (half * (whole - kept) + whole / 2) / whole;
        i64::try_from(cut).unwrap_or_default()
    };
    if own > wanted {
        let side = cut(wanted, own);
        [side, 0, side, 0]
    } else {
        let side = cut(own, wanted);
        [0, side, 0, side]
    }
}

/// `a:srcRect`, unless no side is cut.
pub(super) fn source(writer: &mut XmlWriter, sides: [i64; 4]) {
    let attributes = ["l", "t", "r", "b"].into_iter().zip(sides);
    let attributes = attributes.fold(Attributes::new(), |attributes, (name, side)| {
        attributes.maybe(name, (side != 0).then_some(side))
    });
    if !attributes.is_empty() {
        attributes.empty(writer, "a:srcRect");
    }
}

/// `a:blip` with its transparency.
pub(super) fn blip(writer: &mut XmlWriter, relationship: &str, alpha: u32) {
    let attributes = Attributes::new().with("r:embed", relationship);
    attributes.element(writer, "a:blip", |writer| {
        if i64::from(alpha) < ALL_PERMILLE {
            let amount = Attributes::new().with("amt", alpha);
            amount.empty(writer, "a:alphaModFix");
        }
    });
}

pub(super) fn stretch(writer: &mut XmlWriter) {
    writer.element("a:stretch", &[], |writer| writer.empty("a:fillRect", &[]));
}

impl PageRefs<'_, '_> {
    /// A fill of a box of `boxed` EMU. A picture without a file writes nothing.
    pub(super) fn fill(
        &mut self,
        writer: &mut XmlWriter,
        fill: &Fill,
        boxed: [i64; 2],
    ) -> Result<(), OfficeError> {
        match fill {
            Fill::None => writer.empty("a:noFill", &[]),
            Fill::Solid(paint) => solid(writer, paint),
            Fill::Gradient { angle, stops } => {
                let turns = [("rotWithShape", "1")];
                writer.element("a:gradFill", &turns, |writer| {
                    writer.element("a:gsLst", &[], |writer| {
                        for (place, paint) in stops {
                            let place = Attributes::new().with("pos", place);
                            place.element(writer, "a:gs", |writer| color(writer, paint));
                        }
                    });
                    let line = Attributes::new().with("ang", angle).with("scaled", 0);
                    line.empty(writer, "a:lin");
                });
            }
            Fill::Image { image, mode, alpha } => {
                let Some(relationship) = self.picture(image)? else {
                    return Ok(());
                };
                let size = self.shared.deck.images.get(image);
                let size = size.map(|entry| [entry.width, entry.height]);
                writer.element("a:blipFill", &[("rotWithShape", "1")], |writer| {
                    blip(writer, &relationship, alpha.unwrap_or(ALL_PERMILLE as u32));
                    match *mode {
                        Some("tile") => {
                            let scale = [("tx", "0"), ("ty", "0"), ("sx", "100000")];
                            let rest = [("sy", "100000"), ("flip", "none"), ("algn", "tl")];
                            writer.empty("a:tile", &[scale, rest].concat());
                        }
                        other => {
                            if let (Some("cover"), Some(size)) = (other, size) {
                                source(writer, cover(size, boxed));
                            }
                            stretch(writer);
                        }
                    }
                });
            }
        }
        Ok(())
    }
}

/// A line style under `name`, with the ends of a line. Nothing to say writes nothing.
pub(super) fn line(
    writer: &mut XmlWriter,
    name: &'static str,
    style: Option<&Line>,
    ends: [&str; 2],
) {
    let marked = ends.iter().any(|end| *end != "none");
    if style.is_none() && !marked {
        return;
    }
    let width = match style {
        Some(Line::Solid { width, .. }) => Some(width),
        _ => None,
    };
    let attributes = Attributes::new().maybe("w", width);
    attributes.element(writer, name, |writer| {
        match style {
            Some(Line::None) => writer.empty("a:noFill", &[]),
            Some(Line::Solid { color, dash, .. }) => {
                solid(writer, color);
                if let Some(dash) = dash {
                    let dash = if *dash == "longDash" { "lgDash" } else { dash };
                    writer.empty("a:prstDash", &[("val", dash)]);
                }
            }
            None => {}
        }
        for (tag, end) in ["a:headEnd", "a:tailEnd"].into_iter().zip(ends) {
            if end != "none" {
                writer.empty(tag, &[("type", end)]);
            }
        }
    });
}

pub(super) fn geometry(writer: &mut XmlWriter, preset: &str, adjust: &[i32]) {
    writer.element("a:prstGeom", &[("prst", preset)], |writer| {
        writer.element("a:avLst", &[], |writer| {
            for (name, value) in crate::adjust::names(preset).iter().zip(adjust) {
                let formula = format!("val {value}");
                writer.empty("a:gd", &[("name", name), ("fmla", &formula)]);
            }
        });
    });
}

/// `[x, y, w, h]` as an offset and an extent, under `a:xfrm` or `p:xfrm`.
pub(super) fn transform(
    writer: &mut XmlWriter,
    name: &'static str,
    frame: [i64; 4],
    turn: u32,
    flip: Option<&str>,
) {
    let [x, y, width, height] = frame;
    let flipped = |axis| flip.is_some_and(|flip| flip.contains(axis)).then_some(1);
    let attributes = Attributes::new()
        .maybe("rot", (turn != 0).then_some(turn))
        .maybe("flipH", flipped('h'))
        .maybe("flipV", flipped('v'));
    attributes.element(writer, name, |writer| {
        let offset = Attributes::new().with("x", x).with("y", y);
        offset.empty(writer, "a:off");
        let extent = Attributes::new().with("cx", width).with("cy", height);
        extent.empty(writer, "a:ext");
    });
}
