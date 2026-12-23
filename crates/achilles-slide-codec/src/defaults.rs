//! What an absent key reads as (reading rules R5, R10 and R12 of docs/slides.md).

use crate::props::Fit;

/// `settings.size`, in EMU.
pub const SLIDE_SIZE: [i64; 2] = [12_192_000, 6_858_000];
/// `rot`.
pub const ROTATION: u32 = 0;
/// `vAlign`.
pub const V_ALIGN: &str = "top";
/// `inset` of an element and of a cell, in EMU: left, top, right, bottom.
pub const INSET: [u32; 4] = [91_440, 45_720, 91_440, 45_720];
/// `fit`.
pub const FIT: Fit = Fit::None;
/// `ends`.
pub const ENDS: [&str; 2] = ["none", "none"];
/// `alpha`, in 1/1000 of a percent.
pub const ALPHA: u32 = 100_000;
/// `mode` of a picture fill.
pub const IMAGE_MODE: &str = "stretch";
/// `ms` of a transition.
pub const TRANSITION_MS: u32 = 500;
/// The `type` of a `transition`.
pub const TRANSITION: &str = "none";
/// The theme colour of a `bg` that no page has, as a solid fill.
pub const BACKGROUND: &str = "bg1";
/// `geom` of a shape that a reader cannot draw, and of an image.
pub const GEOM: &str = "rect";
/// `geom` of a line.
pub const LINE_GEOM: &str = "straight";
/// The font size of notes, in 1/100 of a point.
pub const NOTES_FONT_SIZE: u32 = 1_200;
/// Past this number, letters and Roman numbers are written as digits.
pub const MAX_LETTERED_NUMBER: u32 = 3_999;
