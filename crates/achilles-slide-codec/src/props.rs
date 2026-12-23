//! The other values of pages, elements and cells.

use achilles_doc_codec::parse_blob_ref;

use crate::ids::id;
use crate::limits::{
    ALL_PERMILLE, MAX_ADJUST, MAX_IMAGE_SIDE_PX, MAX_PLACEHOLDER_INDEX, MAX_TRANSITION_MS,
    MIN_FIT_SCALE, MIN_TRANSITION_MS,
};
use crate::value::{
    Plain, RuleError, Shape, fields, list, needed, one_of, require, text, tuple, whole_as,
};

/// The roles of a placeholder.
pub const ROLES: [&str; 9] = [
    "title",
    "centerTitle",
    "subtitle",
    "body",
    "object",
    "picture",
    "date",
    "footer",
    "number",
];
/// The ends of a line.
pub const LINE_ENDS: [&str; 6] = ["none", "triangle", "stealth", "diamond", "oval", "arrow"];
/// Where text stands in its box.
pub const V_ALIGNS: [&str; 3] = ["top", "middle", "bottom"];
/// The words of `fit`.
pub const FIT_WORDS: [&str; 2] = ["none", "grow"];
/// How one slide comes after another.
pub const TRANSITIONS: [&str; 4] = ["none", "fade", "push", "wipe"];

/// `ph`: `[role, index]`.
pub fn placeholder<'a, V: Plain<'a>>(value: V) -> Result<(&'static str, u32), RuleError> {
    let [role, index] = tuple::<V, 2>(value)?;
    Ok((
        one_of(role, &ROLES)?,
        whole_as(index, 0, MAX_PLACEHOLDER_INDEX)?,
    ))
}

/// `adjust`: 1 to 8 numbers in PowerPoint's order.
pub fn adjust<'a>(value: impl Plain<'a>) -> Result<Vec<i32>, RuleError> {
    list(value, 1, MAX_ADJUST)?
        .into_iter()
        .map(|number| whole_as(number, i32::MIN.into(), i32::MAX.into()))
        .collect()
}

/// `ends`: `[start, end]`.
pub fn ends<'a, V: Plain<'a>>(value: V) -> Result<[&'static str; 2], RuleError> {
    let [start, end] = tuple::<V, 2>(value)?;
    Ok([one_of(start, &LINE_ENDS)?, one_of(end, &LINE_ENDS)?])
}

/// `vAlign`.
pub fn v_align<'a>(value: impl Plain<'a>) -> Result<&'static str, RuleError> {
    one_of(value, &V_ALIGNS)
}

/// A part of the whole, like `alpha`.
pub fn permille<'a>(value: impl Plain<'a>) -> Result<u32, RuleError> {
    whole_as(value, 0, ALL_PERMILLE)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fit {
    None,
    Grow,
    /// The text is made smaller by these two parts.
    Shrink {
        font_scale: u32,
        space_cut: u32,
    },
}

/// `fit`: `none`, `grow` or `[fontScale, spaceCut]`.
pub fn fit<'a, V: Plain<'a>>(value: V) -> Result<Fit, RuleError> {
    if let Shape::Text(_) = value.shape() {
        return Ok(match one_of(value, &FIT_WORDS)? {
            "grow" => Fit::Grow,
            _ => Fit::None,
        });
    }
    let [scale, cut] = tuple::<V, 2>(value)?;
    Ok(Fit::Shrink {
        font_scale: whole_as(scale, MIN_FIT_SCALE, ALL_PERMILLE)?,
        space_cut: whole_as(cut, 0, ALL_PERMILLE)?,
    })
}

/// An entry of `images`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageEntry {
    /// `/v1/blobs/<uuid>`.
    pub src: String,
    pub width: u32,
    pub height: u32,
}

/// `[src, width, height]`.
pub fn image_entry<'a, V: Plain<'a>>(value: V) -> Result<ImageEntry, RuleError> {
    let [src, width, height] = tuple::<V, 3>(value)?;
    let src = text(src)?;
    require(parse_blob_ref(src).is_some())?;
    Ok(ImageEntry {
        src: src.to_owned(),
        width: whole_as(width, 1, MAX_IMAGE_SIDE_PX)?,
        height: whole_as(height, 1, MAX_IMAGE_SIDE_PX)?,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Transition {
    pub kind: &'static str,
    pub ms: Option<u32>,
}

/// `transition`: `{"type", "ms"?}`.
pub fn transition<'a>(value: impl Plain<'a>) -> Result<Transition, RuleError> {
    let [kind, ms] = fields(value, ["type", "ms"])?;
    let time = |v| whole_as(v, MIN_TRANSITION_MS, MAX_TRANSITION_MS);
    Ok(Transition {
        kind: one_of(needed(kind)?, &TRANSITIONS)?,
        ms: ms.map(time).transpose()?,
    })
}

/// `spanTo`: the row id and column id of the last corner of a merge.
pub fn span_to<'a, V: Plain<'a>>(value: V) -> Result<(&'a str, &'a str), RuleError> {
    let [row, col] = tuple::<V, 2>(value)?;
    Ok((id(row)?, id(col)?))
}
