//! A DrawingML colour as data: what the file says, so that it can be written back, and what
//! it comes to under a theme.

use std::collections::BTreeMap;

use crate::error::OfficeError;
use crate::ooxml::color_math::{byte, hsl_to_rgb, linear_to_srgb, rgb_to_hsl, srgb_to_linear};
use crate::ooxml::color_presets::preset;
use crate::ooxml::units::{Angle, FixedAngle, FixedPercent, Percent};
use crate::ooxml::xml_in::{Element, Node, XmlReader, namespace};
use crate::ooxml::xml_out::XmlWriter;

macro_rules! named {
    ($(#[$doc:meta])* $name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$doc])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
        pub enum $name {
            $($variant),+
        }

        impl $name {
            /// The attribute value in a file.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text),+
                }
            }

            #[must_use]
            pub fn parse(text: &str) -> Option<Self> {
                match text {
                    $($text => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

named!(
    /// The value of a `schemeClr`.
    SchemeColor {
        Dk1 = "dk1", Lt1 = "lt1", Dk2 = "dk2", Lt2 = "lt2",
        Bg1 = "bg1", Tx1 = "tx1", Bg2 = "bg2", Tx2 = "tx2",
        Accent1 = "accent1", Accent2 = "accent2", Accent3 = "accent3",
        Accent4 = "accent4", Accent5 = "accent5", Accent6 = "accent6",
        Hlink = "hlink", FolHlink = "folHlink", PhClr = "phClr",
    }
);

named!(
    /// One of the twelve colours of a theme.
    ThemeSlot {
        Dk1 = "dk1", Lt1 = "lt1", Dk2 = "dk2", Lt2 = "lt2",
        Accent1 = "accent1", Accent2 = "accent2", Accent3 = "accent3",
        Accent4 = "accent4", Accent5 = "accent5", Accent6 = "accent6",
        Hlink = "hlink", FolHlink = "folHlink",
    }
);

named!(
    /// The value of a `sysClr` (`ST_SystemColorVal`).
    SystemColor {
        ScrollBar = "scrollBar", Background = "background",
        ActiveCaption = "activeCaption", InactiveCaption = "inactiveCaption", Menu = "menu",
        Window = "window", WindowFrame = "windowFrame", MenuText = "menuText",
        WindowText = "windowText", CaptionText = "captionText", ActiveBorder = "activeBorder",
        InactiveBorder = "inactiveBorder", AppWorkspace = "appWorkspace",
        Highlight = "highlight", HighlightText = "highlightText", BtnFace = "btnFace",
        BtnShadow = "btnShadow", GrayText = "grayText", BtnText = "btnText",
        InactiveCaptionText = "inactiveCaptionText", BtnHighlight = "btnHighlight",
        DkShadow3d = "3dDkShadow", Light3d = "3dLight", InfoText = "infoText",
        InfoBk = "infoBk", HotLight = "hotLight",
        GradientActiveCaption = "gradientActiveCaption",
        GradientInactiveCaption = "gradientInactiveCaption",
        MenuHighlight = "menuHighlight", MenuBar = "menuBar",
    }
);

/// A name `prstClr` takes, as the file spells it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresetName(String);

impl PresetName {
    /// `None` for a name that is no preset colour.
    #[must_use]
    pub fn new(name: &str) -> Option<Self> {
        preset(name)?;
        Some(Self(name.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A theme's colours as sRGB.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Theme(pub BTreeMap<ThemeSlot, [u8; 3]>);

/// A `clrMap`: which theme slot a scheme colour means. What it does not say follows the
/// usual map of a light slide. `dk1`, `lt1`, `dk2` and `lt2` never go through it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ColorMap(pub BTreeMap<SchemeColor, ThemeSlot>);

impl ColorMap {
    fn slot(&self, scheme: SchemeColor) -> Option<ThemeSlot> {
        let usual = match scheme {
            SchemeColor::Dk1 => return Some(ThemeSlot::Dk1),
            SchemeColor::Lt1 => return Some(ThemeSlot::Lt1),
            SchemeColor::Dk2 => return Some(ThemeSlot::Dk2),
            SchemeColor::Lt2 => return Some(ThemeSlot::Lt2),
            SchemeColor::PhClr => return None,
            SchemeColor::Bg1 => ThemeSlot::Lt1,
            SchemeColor::Tx1 => ThemeSlot::Dk1,
            SchemeColor::Bg2 => ThemeSlot::Lt2,
            SchemeColor::Tx2 => ThemeSlot::Dk2,
            SchemeColor::Accent1 => ThemeSlot::Accent1,
            SchemeColor::Accent2 => ThemeSlot::Accent2,
            SchemeColor::Accent3 => ThemeSlot::Accent3,
            SchemeColor::Accent4 => ThemeSlot::Accent4,
            SchemeColor::Accent5 => ThemeSlot::Accent5,
            SchemeColor::Accent6 => ThemeSlot::Accent6,
            SchemeColor::Hlink => ThemeSlot::Hlink,
            SchemeColor::FolHlink => ThemeSlot::FolHlink,
        };
        Some(self.0.get(&scheme).copied().unwrap_or(usual))
    }
}

/// How the file names the colour.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ColorBase {
    Srgb([u8; 3]),
    Scheme(SchemeColor),
    /// `last` is what the writing machine showed for the system colour.
    System {
        name: SystemColor,
        last: Option<[u8; 3]>,
    },
    Preset(PresetName),
    Hsl {
        hue: FixedAngle,
        saturation: Percent,
        luminance: Percent,
    },
    /// Linear parts, not sRGB ones.
    ScRgb {
        red: Percent,
        green: Percent,
        blue: Percent,
    },
}

/// A change of a colour. Other changes a file may hold are skipped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Change {
    Tint(FixedPercent),
    Shade(FixedPercent),
    LumMod(Percent),
    LumOff(Percent),
    Alpha(FixedPercent),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rgba {
    pub red: u8,
    pub green: u8,
    pub blue: u8,
    /// 255 is opaque.
    pub alpha: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Color {
    pub base: ColorBase,
    /// In file order, which is the order they apply in.
    pub changes: Vec<Change>,
}

impl Color {
    /// Reads the colour that `element`, the start the reader last returned, begins, through
    /// its end. `None`, with nothing consumed, when it is no colour element.
    pub fn read(
        reader: &mut XmlReader<'_>,
        element: &Element,
    ) -> Result<Option<Self>, OfficeError> {
        if element.namespace() != namespace::DRAWING {
            return Ok(None);
        }
        let value = |name| element.attr(name).ok_or(OfficeError::Invalid);
        let percent = |name| Percent::parse(value(name)?);
        let base = match element.local_name() {
            "srgbClr" => ColorBase::Srgb(hex(value("val")?)?),
            "schemeClr" => {
                ColorBase::Scheme(SchemeColor::parse(value("val")?).ok_or(OfficeError::Invalid)?)
            }
            "sysClr" => ColorBase::System {
                name: SystemColor::parse(value("val")?).ok_or(OfficeError::Invalid)?,
                last: element.attr("lastClr").map(hex).transpose()?,
            },
            "prstClr" => {
                ColorBase::Preset(PresetName::new(value("val")?).ok_or(OfficeError::Invalid)?)
            }
            "hslClr" => ColorBase::Hsl {
                hue: FixedAngle::new(Angle::parse(value("hue")?)?),
                saturation: percent("sat")?,
                luminance: percent("lum")?,
            },
            "scrgbClr" => ColorBase::ScRgb {
                red: percent("r")?,
                green: percent("g")?,
                blue: percent("b")?,
            },
            _ => return Ok(None),
        };
        let mut changes = Vec::new();
        loop {
            match reader.next_node()? {
                Node::Start(child) => {
                    changes.extend(change(&child)?);
                    reader.skip()?;
                }
                Node::End => return Ok(Some(Self { base, changes })),
                Node::Text(_) => {}
                Node::Eof => return Err(OfficeError::Invalid),
            }
        }
    }

    /// Writes the element. The document declares the prefix `a` for DrawingML.
    pub fn write(&self, writer: &mut XmlWriter) {
        let hex = |[r, g, b]: [u8; 3]| format!("{r:02X}{g:02X}{b:02X}");
        let number = |percent: Percent| percent.get().to_string();
        let (name, attributes): (_, Vec<(&'static str, String)>) = match &self.base {
            ColorBase::Srgb(rgb) => ("a:srgbClr", vec![("val", hex(*rgb))]),
            ColorBase::Scheme(scheme) => ("a:schemeClr", vec![("val", scheme.as_str().into())]),
            ColorBase::System { name, last } => {
                let mut attributes = vec![("val", name.as_str().into())];
                attributes.extend(last.map(|rgb| ("lastClr", hex(rgb))));
                ("a:sysClr", attributes)
            }
            ColorBase::Preset(name) => ("a:prstClr", vec![("val", name.as_str().into())]),
            ColorBase::Hsl {
                hue,
                saturation,
                luminance,
            } => (
                "a:hslClr",
                vec![
                    ("hue", hue.get().get().to_string()),
                    ("sat", number(*saturation)),
                    ("lum", number(*luminance)),
                ],
            ),
            ColorBase::ScRgb { red, green, blue } => (
                "a:scrgbClr",
                vec![
                    ("r", number(*red)),
                    ("g", number(*green)),
                    ("b", number(*blue)),
                ],
            ),
        };
        let attributes: Vec<(&'static str, &str)> = attributes
            .iter()
            .map(|(name, value)| (*name, value.as_str()))
            .collect();
        writer.element(name, &attributes, |writer| {
            for change in &self.changes {
                let (name, value) = match *change {
                    Change::Tint(value) => ("a:tint", value.get()),
                    Change::Shade(value) => ("a:shade", value.get()),
                    Change::LumMod(value) => ("a:lumMod", value),
                    Change::LumOff(value) => ("a:lumOff", value),
                    Change::Alpha(value) => ("a:alpha", value.get()),
                };
                writer.empty(name, &[("val", &number(value))]);
            }
        });
    }

    /// The colour under `theme` and `map`. `None` when nothing here gives it a value: a
    /// theme slot the theme lacks, `phClr`, an unknown preset, or a system colour other than
    /// `window` and `windowText` without its last value.
    ///
    /// Tint and shade work on linear parts, the two luminance changes on the HSL lightness
    /// of the sRGB parts. Nothing is rounded before the end, where each part goes to the
    /// nearest of 0 to 255, a half upwards.
    #[must_use]
    pub fn resolve(&self, theme: &Theme, map: &ColorMap) -> Option<Rgba> {
        let mut rgb = self.base_rgb(theme, map)?;
        let mut alpha = 1.0;
        for change in &self.changes {
            match *change {
                Change::Tint(value) => {
                    let tint = value.get().to_fraction();
                    rgb =
                        rgb.map(|part| linear_to_srgb(srgb_to_linear(part) * tint + (1.0 - tint)));
                }
                Change::Shade(value) => {
                    let shade = value.get().to_fraction();
                    rgb = rgb.map(|part| linear_to_srgb(srgb_to_linear(part) * shade));
                }
                Change::LumMod(value) => {
                    let [hue, saturation, lightness] = rgb_to_hsl(rgb);
                    let lightness = (lightness * value.to_fraction()).clamp(0.0, 1.0);
                    rgb = hsl_to_rgb([hue, saturation, lightness]);
                }
                Change::LumOff(value) => {
                    let [hue, saturation, lightness] = rgb_to_hsl(rgb);
                    let lightness = (lightness + value.to_fraction()).clamp(0.0, 1.0);
                    rgb = hsl_to_rgb([hue, saturation, lightness]);
                }
                Change::Alpha(value) => alpha = value.get().to_fraction(),
            }
        }
        let [red, green, blue] = rgb.map(byte);
        Some(Rgba {
            red,
            green,
            blue,
            alpha: byte(alpha),
        })
    }

    /// The sRGB parts, `0..=1`, before any change.
    fn base_rgb(&self, theme: &Theme, map: &ColorMap) -> Option<[f64; 3]> {
        let parts = |rgb: [u8; 3]| rgb.map(|part| f64::from(part) / 255.0);
        let unit = |percent: Percent| percent.to_fraction().clamp(0.0, 1.0);
        Some(match &self.base {
            ColorBase::Srgb(rgb) => parts(*rgb),
            ColorBase::Scheme(scheme) => parts(*theme.0.get(&map.slot(*scheme)?)?),
            ColorBase::System { name, last } => parts(last.or(match name {
                SystemColor::Window => Some([255; 3]),
                SystemColor::WindowText => Some([0; 3]),
                _ => None,
            })?),
            ColorBase::Preset(name) => parts(preset(name.as_str())?),
            ColorBase::Hsl {
                hue,
                saturation,
                luminance,
            } => hsl_to_rgb([
                hue.get().to_degrees() / 360.0,
                unit(*saturation),
                unit(*luminance),
            ]),
            ColorBase::ScRgb { red, green, blue } => {
                [*red, *green, *blue].map(|percent| linear_to_srgb(unit(percent)))
            }
        })
    }
}

fn change(element: &Element) -> Result<Option<Change>, OfficeError> {
    if element.namespace() != namespace::DRAWING {
        return Ok(None);
    }
    let kind: fn(Percent) -> Change = match element.local_name() {
        "tint" => |value| Change::Tint(FixedPercent::new(value)),
        "shade" => |value| Change::Shade(FixedPercent::new(value)),
        "lumMod" => Change::LumMod,
        "lumOff" => Change::LumOff,
        "alpha" => |value| Change::Alpha(FixedPercent::new(value)),
        _ => return Ok(None),
    };
    let value = element.attr("val").ok_or(OfficeError::Invalid)?;
    Ok(Some(kind(Percent::parse(value)?)))
}

/// Six hexadecimal digits (`ST_HexColorRGB`).
fn hex(text: &str) -> Result<[u8; 3], OfficeError> {
    if text.len() != 6 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(OfficeError::Invalid);
    }
    let value = u32::from_str_radix(text, 16).map_err(|_| OfficeError::Invalid)?;
    let [_, r, g, b] = value.to_be_bytes();
    Ok([r, g, b])
}
