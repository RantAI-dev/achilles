//! The geometry of boxes: frames, turns, insets, crops and the sizes of slides, rows and columns.
//! Lengths are EMU, angles 1/60000 of a degree, parts 1/1000 of a percent.

use crate::limits::{
    ALL_PERMILLE, MAX_ANGLE, MAX_LENGTH, MAX_SLIDE_SIDE, MIN_CROP, MIN_SLIDE_SIDE,
};
use crate::value::{Plain, RuleError, one_of, quad, require, tuple, whole_as};

/// The ways to flip.
pub const FLIPS: [&str; 3] = ["h", "v", "hv"];

/// `[x, y, w, h]`: the box before turning.
pub fn frame<'a>(value: impl Plain<'a>) -> Result<[i64; 4], RuleError> {
    quad(value, -MAX_LENGTH, 0, MAX_LENGTH)
}

/// `rot`, clockwise around the middle of the frame.
pub fn rotation<'a>(value: impl Plain<'a>) -> Result<u32, RuleError> {
    whole_as(value, 0, MAX_ANGLE)
}

/// `flip`.
pub fn flip<'a>(value: impl Plain<'a>) -> Result<&'static str, RuleError> {
    one_of(value, &FLIPS)
}

/// `[left, top, right, bottom]` of an `inset`.
pub fn inset<'a>(value: impl Plain<'a>) -> Result<[i64; 4], RuleError> {
    quad(value, 0, 0, MAX_LENGTH)
}

/// `[left, top, right, bottom]` of a `crop`, which leaves something of the picture.
pub fn crop<'a>(value: impl Plain<'a>) -> Result<[i64; 4], RuleError> {
    let sides = quad(value, MIN_CROP, MIN_CROP, ALL_PERMILLE)?;
    let [left, top, right, bottom] = sides;
    require(left + right < ALL_PERMILLE && top + bottom < ALL_PERMILLE)?;
    Ok(sides)
}

/// `[w, h]` of `settings.size`.
pub fn slide_size<'a, V: Plain<'a>>(value: V) -> Result<[u32; 2], RuleError> {
    let [width, height] = tuple::<V, 2>(value)?;
    Ok([
        whole_as(width, MIN_SLIDE_SIDE, MAX_SLIDE_SIDE)?,
        whole_as(height, MIN_SLIDE_SIDE, MAX_SLIDE_SIDE)?,
    ])
}

/// The `size` of a row or column.
pub fn track_size<'a>(value: impl Plain<'a>) -> Result<u32, RuleError> {
    whole_as(value, 1, MAX_LENGTH)
}
