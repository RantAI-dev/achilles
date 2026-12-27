//! A DrawingML colour as the value a document stores.

use achilles_office::ooxml::color::{Color, ColorBase, ColorMap, PresetName, Theme as SrgbTheme};
use achilles_office::ooxml::units::{Angle, FixedAngle, Percent};
use achilles_slide_codec::color::THEME_NAMES;
use achilles_slide_codec::limits::{ALL_PERMILLE, MAX_LUM_MOD, MAX_LUM_OFF};
use yrs::Any;

use super::deck::{Keys, map, num, text};
use super::xml::Xml;

/// `RRGGBB` as `#RRGGBB`.
pub(crate) fn hex(value: &str) -> Option<String> {
    let digits = value.len() == 6 && value.bytes().all(|byte| byte.is_ascii_hexdigit());
    digits.then(|| format!("#{value}"))
}

/// The colour that the children of `parent` name. `placeholder` is what `phClr` stands for.
pub(crate) fn color(parent: &Xml, placeholder: Option<&Any>) -> Option<Any> {
    let (node, base) = parent.kids.iter().find_map(|node| {
        let value = node.attr("val");
        let base = match &*node.name {
            "srgbClr" => text(&hex(value?)?),
            "schemeClr" if value? == "phClr" => return Some((node, None)),
            "schemeClr" => text(THEME_NAMES.iter().find(|name| Some(**name) == value)?),
            "sysClr" => {
                let shown = node.attr("lastClr").or(match value? {
                    "windowText" => Some("000000"),
                    "window" => Some("FFFFFF"),
                    _ => None,
                });
                text(&hex(shown?)?)
            }
            "prstClr" | "hslClr" | "scrgbClr" => text(&computed(node)?),
            _ => return None,
        };
        Some((node, Some(base)))
    })?;
    let mut keys: Keys = match base {
        Some(base) => vec![("c", base)],
        // A colour of the style that refers here, with the changes of both.
        None => match placeholder? {
            Any::Map(entries) => {
                let names = ["c", "tint", "shade", "alpha", "mod", "off"];
                let found = names.map(|name| Some((name, entries.get(name)?.clone())));
                found.into_iter().flatten().collect()
            }
            _ => return None,
        },
    };
    for change in &node.kids {
        let (name, low, high) = match &*change.name {
            "tint" => ("tint", 0, ALL_PERMILLE),
            "shade" => ("shade", 0, ALL_PERMILLE),
            "alpha" => ("alpha", 0, ALL_PERMILLE),
            "lumMod" => ("mod", 0, MAX_LUM_MOD),
            "lumOff" => ("off", -MAX_LUM_OFF, MAX_LUM_OFF),
            _ => continue,
        };
        let Some(value) = change.attr("val").and_then(|v| Percent::parse(v).ok()) else {
            continue;
        };
        keys.retain(|(key, _)| *key != name);
        keys.push((name, num(i64::from(value.get()).clamp(low, high))));
    }
    Some(map(keys))
}

/// The colour of a solid style of a theme that is referred to with the colour `referred`.
/// `style` was read with an empty `phClr`.
pub(crate) fn over(style: &Any, referred: Option<Any>) -> Option<Any> {
    let Any::Map(own) = style else {
        return referred;
    };
    if own.contains_key("c") {
        return Some(style.clone());
    }
    let Any::Map(under) = referred? else {
        return None;
    };
    let mut both = (*under).clone();
    both.extend(
        own.iter()
            .map(|(name, value)| (name.clone(), value.clone())),
    );
    Some(Any::from(both))
}

/// The colours that no document names: preset, HSL and linear RGB ones, as sRGB.
fn computed(node: &Xml) -> Option<String> {
    let percent = |name| Percent::parse(node.attr(name)?).ok();
    let base = match &*node.name {
        "prstClr" => ColorBase::Preset(PresetName::new(node.attr("val")?)?),
        "hslClr" => ColorBase::Hsl {
            hue: FixedAngle::new(Angle::parse(node.attr("hue")?).ok()?),
            saturation: percent("sat")?,
            luminance: percent("lum")?,
        },
        _ => ColorBase::ScRgb {
            red: percent("r")?,
            green: percent("g")?,
            blue: percent("b")?,
        },
    };
    let color = Color {
        base,
        changes: Vec::new(),
    };
    let rgb = color.resolve(&SrgbTheme::default(), &ColorMap::default())?;
    Some(format!("#{:02X}{:02X}{:02X}", rgb.red, rgb.green, rgb.blue))
}
