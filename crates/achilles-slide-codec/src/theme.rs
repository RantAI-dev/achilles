//! R6: what a theme colour name stands for where it is shown, and what the changes of a colour
//! make of it.

use crate::color::{Color, ColorBase, SCHEME, THEME_NAMES};
use crate::limits::ALL_PERMILLE;

/// A colour as a person sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rgba {
    pub rgb: [u8; 3],
    /// In 1/1000 of a percent: 100,000 is opaque.
    pub alpha: u32,
}

/// A `colorMap`, as [`crate::color::color_map`] gives it.
pub type ColorMap = Vec<(&'static str, &'static str)>;

/// What each name of [`THEME_NAMES`] stands for on one page.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Palette {
    names: [Option<[u8; 3]>; 16],
}

impl Palette {
    /// `maps`: that of the page shown, then of its layout, then of its master, as far as there
    /// are. `colors` in the order of [`SCHEME`]; without it no theme name stands for a colour.
    #[must_use]
    pub fn new(maps: &[&ColorMap], colors: Option<&[String; 12]>) -> Self {
        let names = THEME_NAMES.map(|name| {
            let mapped = maps.iter().find_map(|map| {
                let entry = map.iter().find(|(key, _)| *key == name);
                entry.map(|(_, to)| *to)
            });
            let to = mapped.unwrap_or(match name {
                "bg1" => "lt1",
                "tx1" => "dk1",
                "bg2" => "lt2",
                "tx2" => "dk2",
                other => other,
            });
            let index = SCHEME.iter().position(|known| *known == to)?;
            parts(colors?.get(index)?)
        });
        Self { names }
    }

    /// Nothing for a theme colour when the page has no `colors` to take it from.
    #[must_use]
    pub fn resolve(&self, color: &Color) -> Option<Rgba> {
        let base = match &color.base {
            ColorBase::Rgb(hex) => parts(hex)?,
            ColorBase::Theme(name) => {
                let index = THEME_NAMES.iter().position(|known| known == name)?;
                (*self.names.get(index)?)?
            }
        };
        Some(Rgba {
            rgb: changed(base, color),
            alpha: color.alpha.unwrap_or(ALL_PERMILLE as u32),
        })
    }
}

/// The three parts of `#RRGGBB`.
fn parts(hex: &str) -> Option<[u8; 3]> {
    let number = u32::from_str_radix(hex.strip_prefix('#')?, 16).ok()?;
    let [_, red, green, blue] = number.to_be_bytes();
    Some([red, green, blue])
}

fn share(permille: u32) -> f64 {
    f64::from(permille) / ALL_PERMILLE as f64
}

/// `tint`, `shade`, then `mod` and `off`, in 64-bit floats, rounded once at the end.
fn changed(rgb: [u8; 3], color: &Color) -> [u8; 3] {
    let mut srgb = rgb.map(|part| f64::from(part) / 255.0);
    if color.tint.is_some() || color.shade.is_some() {
        let tint = color.tint.map_or(1.0, share);
        let shade = color.shade.map_or(1.0, share);
        srgb = srgb.map(|part| encoded((linear(part) * tint + 1.0 - tint) * shade));
    }
    if color.lum_mod.is_some() || color.lum_off.is_some() {
        let times = color.lum_mod.map_or(1.0, share);
        let plus = color
            .lum_off
            .map_or(0.0, |off| f64::from(off) / ALL_PERMILLE as f64);
        srgb = lit(srgb, times, plus);
    }
    // `round` takes a half away from zero, which is upwards here.
    srgb.map(|part| (part * 255.0).round().clamp(0.0, 255.0) as u8)
}

/// The sRGB transfer function of IEC 61966-2-1.
fn linear(part: f64) -> f64 {
    if part <= 0.040_45 {
        part / 12.92
    } else {
        ((part + 0.055) / 1.055).powf(2.4)
    }
}

fn encoded(part: f64) -> f64 {
    let part = part.clamp(0.0, 1.0);
    if part <= 0.003_130_8 {
        part * 12.92
    } else {
        1.055 * part.powf(1.0 / 2.4) - 0.055
    }
}

/// The HSL lightness times `times` plus `plus`, hue and saturation kept. A part stands from the
/// middle by a share of the room there is at that lightness, and that share is what hue and
/// saturation are. So no saturation is divided out, which near black and near white has no bound.
fn lit(srgb: [f64; 3], times: f64, plus: f64) -> [f64; 3] {
    let [red, green, blue] = srgb;
    let max = red.max(green).max(blue);
    let min = red.min(green).min(blue);
    let old = f64::midpoint(max, min);
    let new = (old * times + plus).clamp(0.0, 1.0);
    let room = old.min(1.0 - old);
    srgb.map(|part| {
        if room > 0.0 {
            new + ((part - old) / room).clamp(-1.0, 1.0) * new.min(1.0 - new)
        } else {
            new
        }
    })
}
