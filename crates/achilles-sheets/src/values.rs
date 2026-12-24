//! What one stored value must be in each place of the schema. The value rules themselves are those
//! of achilles-sheet-codec; this module only reads the shapes.

use achilles_crdt::{HandlerViolation, Head, ValueReader};
use achilles_sheet_codec::filter::read_filter;
use achilles_sheet_codec::ids::{is_id, split_key};
use achilles_sheet_codec::rules::{self, RuleError};
use achilles_sheet_codec::{Border, Edge, Props, Scalar, SheetState, Style, formula};

use crate::filter_source::Encoded;

const REFUSED: HandlerViolation = HandlerViolation::Structural;

/// The fields of a style, so a map with more entries is refused before any is read.
const STYLE_FIELDS: u64 = 13;
/// `size`, `hidden` and `style`.
const PROP_FIELDS: u64 = 3;
const BORDER_SIDES: u64 = 4;
/// `style` and `color`.
const EDGE_FIELDS: u64 = 2;

/// The rule of a place that holds values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ValueRule {
    /// An item of `order`: a sheet id.
    SheetId,
    Style,
    /// The formula of a defined name.
    NameFormula,
    Setting,
    SheetName,
    SheetState,
    Color,
    Frozen,
    Filter,
    /// An item of an id list.
    AxisId,
    /// An entry of `rowProps` or `colProps`.
    PropsEntry,
    CellEntry,
    CellStyleEntry,
    /// The value of a merge: the `row:col` key of its last corner.
    MergeCorner,
}

/// Reads exactly one value and checks it.
pub(crate) fn check(rule: ValueRule, values: &mut ValueReader<'_>) -> Result<(), HandlerViolation> {
    match rule {
        ValueRule::SheetId | ValueRule::AxisId => id(text(values)?),
        ValueRule::Style => style(values),
        ValueRule::NameFormula => formula_text(text(values)?),
        ValueRule::Setting => ruled(rules::setting(text(values)?)),
        ValueRule::SheetName => ruled(rules::sheet_name(text(values)?)),
        ValueRule::SheetState => ruled(SheetState::parse(text(values)?).map(drop)),
        ValueRule::Color => ruled(rules::color(text(values)?)),
        ValueRule::Filter => ruled(read_filter(&mut Encoded(values)).map(drop)),
        ValueRule::Frozen => match head(values)? {
            Head::Number(number) => ruled(rules::frozen(number).map(drop)),
            _ => Err(REFUSED),
        },
        ValueRule::PropsEntry => {
            id(entry_key(values)?)?;
            props(values)
        }
        ValueRule::CellEntry => {
            key(entry_key(values)?)?;
            cell(values)
        }
        ValueRule::CellStyleEntry => {
            key(entry_key(values)?)?;
            id(text(values)?)
        }
        ValueRule::MergeCorner => key(text(values)?),
    }
}

/// A key of `names`: `name` or `sheetId/name`.
pub(crate) fn name_key(text: &str) -> Result<(), HandlerViolation> {
    ruled(rules::name_key(text).map(drop))
}

pub(crate) fn id(text: &str) -> Result<(), HandlerViolation> {
    if is_id(text) { Ok(()) } else { Err(REFUSED) }
}

pub(crate) fn key(text: &str) -> Result<(), HandlerViolation> {
    split_key(text).map(drop).ok_or(REFUSED)
}

fn ruled<T>(result: Result<T, RuleError>) -> Result<T, HandlerViolation> {
    result.map_err(|error| match error {
        RuleError::TooLong => HandlerViolation::TextTooLong,
        RuleError::Invalid => REFUSED,
    })
}

fn formula_text(text: &str) -> Result<(), HandlerViolation> {
    ruled(formula::check(text).map_err(RuleError::from))
}

fn head<'a>(values: &mut ValueReader<'a>) -> Result<Head<'a>, HandlerViolation> {
    values.head().ok_or(REFUSED)
}

fn text<'a>(values: &mut ValueReader<'a>) -> Result<&'a str, HandlerViolation> {
    match head(values)? {
        Head::Text(text) => Ok(text),
        _ => Err(REFUSED),
    }
}

/// The count of a map with at most `most` entries.
fn map(values: &mut ValueReader<'_>, most: u64) -> Result<u64, HandlerViolation> {
    match head(values)? {
        Head::Map(count) if count <= most => Ok(count),
        _ => Err(REFUSED),
    }
}

/// The next key of a map, which the map has not had before.
fn map_key<'a>(
    values: &mut ValueReader<'a>,
    seen: &mut Vec<&'a str>,
) -> Result<&'a str, HandlerViolation> {
    let key = values.text().ok_or(REFUSED)?;
    if seen.contains(&key) {
        return Err(REFUSED);
    }
    seen.push(key);
    Ok(key)
}

/// The `[key, value]` pair of an entry list, up to its value.
fn entry_key<'a>(values: &mut ValueReader<'a>) -> Result<&'a str, HandlerViolation> {
    match head(values)? {
        Head::Array(2) => text(values),
        _ => Err(REFUSED),
    }
}

fn scalar(value: Head<'_>) -> Result<Scalar<'_>, HandlerViolation> {
    match value {
        Head::Bool(flag) => Ok(Scalar::Bool(flag)),
        Head::Number(number) => Ok(Scalar::Number(number)),
        Head::Text(text) => Ok(Scalar::Text(text)),
        _ => Err(REFUSED),
    }
}

fn props(values: &mut ValueReader<'_>) -> Result<(), HandlerViolation> {
    let mut props = Props::default();
    let mut seen = Vec::new();
    for _ in 0..map(values, PROP_FIELDS)? {
        let key = map_key(values, &mut seen)?;
        ruled(props.set(key, scalar(head(values)?)?))?;
    }
    Ok(())
}

fn style(values: &mut ValueReader<'_>) -> Result<(), HandlerViolation> {
    let mut style = Style::default();
    let mut seen = Vec::new();
    for _ in 0..map(values, STYLE_FIELDS)? {
        let key = map_key(values, &mut seen)?;
        if key == "border" {
            border(values)?;
        } else {
            ruled(style.set(key, scalar(head(values)?)?))?;
        }
    }
    Ok(())
}

fn border(values: &mut ValueReader<'_>) -> Result<(), HandlerViolation> {
    let mut border = Border::default();
    let mut seen = Vec::new();
    for _ in 0..map(values, BORDER_SIDES)? {
        let side = map_key(values, &mut seen)?;
        let edge = edge(values)?;
        ruled(border.set(side, edge))?;
    }
    Ok(())
}

fn edge(values: &mut ValueReader<'_>) -> Result<Edge, HandlerViolation> {
    let (mut style, mut color) = (None, None);
    let mut seen = Vec::new();
    for _ in 0..map(values, EDGE_FIELDS)? {
        match map_key(values, &mut seen)? {
            "style" => style = Some(scalar(head(values)?)?),
            "color" => color = Some(scalar(head(values)?)?),
            _ => return Err(REFUSED),
        }
    }
    ruled(Edge::new(style.ok_or(REFUSED)?, color))
}

fn cell(values: &mut ValueReader<'_>) -> Result<(), HandlerViolation> {
    match head(values)? {
        Head::Bool(_) => Ok(()),
        Head::Number(number) => ruled(rules::number(number)),
        Head::Text(text) => ruled(rules::cell_text(text)),
        Head::Map(2) => array_formula(values),
        _ => Err(REFUSED),
    }
}

/// `{"f": formula, "to": "row:col"}` with exactly those keys.
fn array_formula(values: &mut ValueReader<'_>) -> Result<(), HandlerViolation> {
    let mut seen = Vec::new();
    for _ in 0..2 {
        match map_key(values, &mut seen)? {
            "f" => formula_text(text(values)?)?,
            "to" => key(text(values)?)?,
            _ => return Err(REFUSED),
        }
    }
    Ok(())
}
