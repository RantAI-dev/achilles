//! Colours, the colour scheme and colour map of a page, and the fonts of a theme.

use crate::ids::real_font;
use crate::limits::{ALL_PERMILLE, MAX_LUM_MOD, MAX_LUM_OFF};
use crate::value::{Plain, RuleError, Shape, fields, needed, one_of, require, text, whole_as};

/// The names of a colour scheme.
pub const SCHEME: [&str; 12] = [
    "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6",
    "hlink", "folHlink",
];
/// What a colour can call a theme colour: the scheme and the four that a colour map moves.
pub const THEME_NAMES: [&str; 16] = [
    "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6",
    "hlink", "folHlink", "bg1", "tx1", "bg2", "tx2",
];
/// The keys of a colour map.
pub const COLOR_MAP_KEYS: [&str; 12] = [
    "bg1", "tx1", "bg2", "tx2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6",
    "hlink", "folHlink",
];

/// What a colour starts from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ColorBase {
    /// `#RRGGBB`, as written.
    Rgb(String),
    Theme(&'static str),
}

/// A colour and its changes, in 1/1000 of a percent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Color {
    pub base: ColorBase,
    pub tint: Option<u32>,
    pub shade: Option<u32>,
    pub alpha: Option<u32>,
    /// `mod`.
    pub lum_mod: Option<u32>,
    /// `off`.
    pub lum_off: Option<i32>,
}

/// `#RRGGBB`.
pub fn rgb<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    let text = text(value)?;
    let hex = text.strip_prefix('#');
    require(hex.is_some_and(|hex| hex.len() == 6 && hex.bytes().all(|b| b.is_ascii_hexdigit())))?;
    Ok(text)
}

/// `{"c": ...}` with any of `tint`, `shade`, `alpha`, `mod` and `off`.
pub fn color<'a, V: Plain<'a>>(value: V) -> Result<Color, RuleError> {
    let [base, tint, shade, alpha, lum_mod, lum_off] =
        fields(value, ["c", "tint", "shade", "alpha", "mod", "off"])?;
    let base = needed(base)?;
    let base = match base.shape() {
        Shape::Text(name) if name.starts_with('#') => ColorBase::Rgb(rgb(base)?.to_owned()),
        _ => ColorBase::Theme(one_of(base, &THEME_NAMES)?),
    };
    let part = |value: Option<V>| value.map(|v| whole_as(v, 0, ALL_PERMILLE)).transpose();
    Ok(Color {
        base,
        tint: part(tint)?,
        shade: part(shade)?,
        alpha: part(alpha)?,
        lum_mod: lum_mod.map(|v| whole_as(v, 0, MAX_LUM_MOD)).transpose()?,
        lum_off: lum_off
            .map(|v| whole_as(v, -MAX_LUM_OFF, MAX_LUM_OFF))
            .transpose()?,
    })
}

/// The `colors` of a master: exactly the twelve names, given back in the order of [`SCHEME`].
pub fn color_scheme<'a>(value: impl Plain<'a>) -> Result<[String; 12], RuleError> {
    let found = fields(value, SCHEME)?;
    let mut colors: [String; 12] = Default::default();
    for (slot, value) in colors.iter_mut().zip(found) {
        *slot = rgb(needed(value)?)?.to_owned();
    }
    Ok(colors)
}

/// A `colorMap`: keys of [`COLOR_MAP_KEYS`], each to a name of [`SCHEME`].
pub fn color_map<'a>(
    value: impl Plain<'a>,
) -> Result<Vec<(&'static str, &'static str)>, RuleError> {
    let found = fields(value, COLOR_MAP_KEYS)?;
    let pairs = COLOR_MAP_KEYS.into_iter().zip(found);
    pairs
        .filter_map(|(key, value)| value.map(|v| one_of(v, &SCHEME).map(|to| (key, to))))
        .collect()
}

/// The `fonts` of a master.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fonts {
    pub major: String,
    pub minor: String,
}

/// `{"major": font, "minor": font}`, both real fonts.
pub fn fonts<'a>(value: impl Plain<'a>) -> Result<Fonts, RuleError> {
    let [major, minor] = fields(value, ["major", "minor"])?;
    Ok(Fonts {
        major: real_font(needed(major)?)?.to_owned(),
        minor: real_font(needed(minor)?)?.to_owned(),
    })
}
