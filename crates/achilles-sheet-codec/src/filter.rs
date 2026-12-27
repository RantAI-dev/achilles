//! The filter of a sheet (docs/sheets.md, "Filter"): the stored value, the one reader that checks
//! it, and what it resolves to by reading rule R10. A row's answer is in [`Matcher`].

use std::collections::{BTreeMap, HashSet};

use serde::ser::{Serialize, SerializeMap, Serializer};

use crate::Area;
use crate::axis::AxisIndex;
use crate::ids::is_id;
use crate::limits::{
    MAX_DATE_SERIAL, MAX_FILTER_CONDITIONS, MAX_FILTER_TEXT_UTF16, MAX_FILTER_TEXTS,
    MAX_FILTER_TEXTS_UTF16,
};
use crate::rules::{RuleError, require, within_utf16};

mod matching;

pub use matching::Matcher;

/// `top`, `left`, `right`, `bottom` and `cols`.
const FILTER_KEYS: u64 = 5;
/// `hide` or `show`, and `if`.
const CONDITION_KEYS: u64 = 2;
/// `is`, `value` and `to`.
const TEST_KEYS: u64 = 3;

/// A filter as a document holds it: ids, and conditions by column id.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct StoredFilter {
    /// The header row.
    pub top: String,
    pub left: String,
    pub right: String,
    /// Without it the filter runs to the last row of the sheet.
    pub bottom: Option<String>,
    pub cols: BTreeMap<String, Condition>,
}

/// A filter of the neutral workbook.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Filter {
    /// `top` is the header row and `bottom` the last row, also when none is stored.
    pub area: Area,
    /// By the 1-based column of the sheet, within the area.
    pub cols: BTreeMap<u32, Condition>,
}

/// The condition of one column. It has a list, a test or both.
#[derive(Debug, Clone, PartialEq)]
pub struct Condition {
    pub list: Option<List>,
    pub test: Option<Test>,
}

/// Shown texts, the empty one for blank cells.
#[derive(Debug, Clone, PartialEq)]
pub enum List {
    /// Rows with one of these are hidden.
    Hide(Vec<String>),
    /// Only rows with one of these show.
    Show(Vec<String>),
}

/// The `if` of a condition.
#[derive(Debug, Clone, PartialEq)]
pub enum Test {
    Empty,
    NotEmpty,
    Text(TextOp, String),
    Number(NumberOp, f64),
    /// Both bounds are included, in either order. `negated` is `notBetween`.
    Between {
        negated: bool,
        value: f64,
        to: f64,
    },
    /// The serial number of a day.
    Date(DateOp, u32),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextOp {
    Contains,
    NotContains,
    StartsWith,
    EndsWith,
    Is,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NumberOp {
    Eq,
    Ne,
    Gt,
    Ge,
    Lt,
    Le,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DateOp {
    Is,
    Before,
    After,
}

const TEXT_OPS: [(&str, TextOp); 5] = [
    ("contains", TextOp::Contains),
    ("notContains", TextOp::NotContains),
    ("startsWith", TextOp::StartsWith),
    ("endsWith", TextOp::EndsWith),
    ("textIs", TextOp::Is),
];
const NUMBER_OPS: [(&str, NumberOp); 6] = [
    ("eq", NumberOp::Eq),
    ("ne", NumberOp::Ne),
    ("gt", NumberOp::Gt),
    ("ge", NumberOp::Ge),
    ("lt", NumberOp::Lt),
    ("le", NumberOp::Le),
];
const DATE_OPS: [(&str, DateOp); 3] = [
    ("dateIs", DateOp::Is),
    ("dateBefore", DateOp::Before),
    ("dateAfter", DateOp::After),
];

fn named<T: Copy>(ops: &[(&str, T)], name: &str) -> Option<T> {
    ops.iter()
        .find_map(|(known, op)| (*known == name).then_some(*op))
}

fn name_of<T: PartialEq>(ops: &[(&'static str, T)], op: &T) -> &'static str {
    ops.iter()
        .find_map(|(name, known)| (known == op).then_some(*name))
        .unwrap_or_default()
}

impl Serialize for Condition {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        match &self.list {
            Some(List::Hide(texts)) => map.serialize_entry("hide", texts)?,
            Some(List::Show(texts)) => map.serialize_entry("show", texts)?,
            None => {}
        }
        if let Some(test) = &self.test {
            map.serialize_entry("if", test)?;
        }
        map.end()
    }
}

impl Serialize for Test {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        match self {
            Self::Empty => map.serialize_entry("is", "empty")?,
            Self::NotEmpty => map.serialize_entry("is", "notEmpty")?,
            Self::Text(op, value) => {
                map.serialize_entry("is", name_of(&TEXT_OPS, op))?;
                map.serialize_entry("value", value)?;
            }
            Self::Number(op, value) => {
                map.serialize_entry("is", name_of(&NUMBER_OPS, op))?;
                map.serialize_entry("value", value)?;
            }
            Self::Between { negated, value, to } => {
                let is = if *negated { "notBetween" } else { "between" };
                map.serialize_entry("is", is)?;
                map.serialize_entry("value", value)?;
                map.serialize_entry("to", to)?;
            }
            Self::Date(op, day) => {
                map.serialize_entry("is", name_of(&DATE_OPS, op))?;
                map.serialize_entry("value", day)?;
            }
        }
        map.end()
    }
}

/// The next value of a stored filter, as its reader meets it. A list or a map says how many items
/// or entries follow.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Item<'a> {
    Number(f64),
    Text(&'a str),
    List(u64),
    Map(u64),
    /// Anything else: no place of a filter takes it.
    Other,
}

/// A stored value read head by head, so that nothing is built for a value that is refused.
/// `None` means the value ends early.
pub trait Source<'a> {
    fn item(&mut self) -> Option<Item<'a>>;
    /// The key of the next entry of a map.
    fn key(&mut self) -> Option<&'a str>;
}

/// Reads one stored filter and checks it. A list or a map longer than its limit is refused before
/// its items are read, so the reader stops in the middle of a refused value.
pub fn read_filter<'a>(source: &mut impl Source<'a>) -> Result<StoredFilter, RuleError> {
    let (mut top, mut left, mut right, mut bottom, mut cols) = (None, None, None, None, None);
    let mut texts = Texts::default();
    for _ in 0..map(source, FILTER_KEYS)? {
        match key(source)? {
            "top" if top.is_none() => top = Some(id(source)?),
            "left" if left.is_none() => left = Some(id(source)?),
            "right" if right.is_none() => right = Some(id(source)?),
            "bottom" if bottom.is_none() => bottom = Some(id(source)?),
            "cols" if cols.is_none() => cols = Some(conditions(source, &mut texts)?),
            _ => return Err(RuleError::Invalid),
        }
    }
    let (Some(top), Some(left), Some(right), Some(cols)) = (top, left, right, cols) else {
        return Err(RuleError::Invalid);
    };
    Ok(StoredFilter {
        top,
        left,
        right,
        bottom,
        cols,
    })
}

/// The texts of one filter so far, those of its lists and of its `if` together.
#[derive(Default)]
struct Texts {
    count: usize,
    units: usize,
}

impl Texts {
    fn take(&mut self, text: &str) -> Result<(), RuleError> {
        if !within_utf16(text, MAX_FILTER_TEXT_UTF16) {
            return Err(RuleError::TooLong);
        }
        self.count += 1;
        self.units += text.encode_utf16().count();
        require(self.count <= MAX_FILTER_TEXTS && self.units <= MAX_FILTER_TEXTS_UTF16)
    }
}

fn item<'a>(source: &mut impl Source<'a>) -> Result<Item<'a>, RuleError> {
    source.item().ok_or(RuleError::Invalid)
}

fn key<'a>(source: &mut impl Source<'a>) -> Result<&'a str, RuleError> {
    source.key().ok_or(RuleError::Invalid)
}

/// The count of a map with at most `most` entries.
fn map<'a>(source: &mut impl Source<'a>, most: u64) -> Result<u64, RuleError> {
    match item(source)? {
        Item::Map(count) if count <= most => Ok(count),
        _ => Err(RuleError::Invalid),
    }
}

fn id<'a>(source: &mut impl Source<'a>) -> Result<String, RuleError> {
    match item(source)? {
        Item::Text(id) if is_id(id) => Ok(id.to_owned()),
        _ => Err(RuleError::Invalid),
    }
}

fn conditions<'a>(
    source: &mut impl Source<'a>,
    texts: &mut Texts,
) -> Result<BTreeMap<String, Condition>, RuleError> {
    let mut cols = BTreeMap::new();
    for _ in 0..map(source, MAX_FILTER_CONDITIONS as u64)? {
        let col = key(source)?;
        require(is_id(col) && !cols.contains_key(col))?;
        cols.insert(col.to_owned(), condition(source, texts)?);
    }
    Ok(cols)
}

fn condition<'a>(source: &mut impl Source<'a>, texts: &mut Texts) -> Result<Condition, RuleError> {
    let count = map(source, CONDITION_KEYS)?;
    require(count > 0)?;
    let (mut list, mut test) = (None, None);
    for _ in 0..count {
        match key(source)? {
            "hide" if list.is_none() => list = Some(List::Hide(listed(source, texts)?)),
            "show" if list.is_none() => list = Some(List::Show(listed(source, texts)?)),
            "if" if test.is_none() => test = Some(test_of(source, texts)?),
            _ => return Err(RuleError::Invalid),
        }
    }
    Ok(Condition { list, test })
}

/// The texts of `hide` or `show`, none of them twice.
fn listed<'a>(source: &mut impl Source<'a>, texts: &mut Texts) -> Result<Vec<String>, RuleError> {
    let Item::List(count) = item(source)? else {
        return Err(RuleError::Invalid);
    };
    require(count <= (MAX_FILTER_TEXTS - texts.count) as u64)?;
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for _ in 0..count {
        let Item::Text(text) = item(source)? else {
            return Err(RuleError::Invalid);
        };
        texts.take(text)?;
        require(seen.insert(text))?;
        found.push(text.to_owned());
    }
    Ok(found)
}

/// The keys of `if` come in any order, so the operands are judged once all are read.
fn test_of<'a>(source: &mut impl Source<'a>, texts: &mut Texts) -> Result<Test, RuleError> {
    let (mut is, mut value, mut to) = (None, None, None);
    for _ in 0..map(source, TEST_KEYS)? {
        let slot = match key(source)? {
            "is" => &mut is,
            "value" => &mut value,
            "to" => &mut to,
            _ => return Err(RuleError::Invalid),
        };
        // A list or a map would leave its items unread.
        let found = item(source)?;
        require(matches!(found, Item::Text(_) | Item::Number(_)))?;
        require(slot.replace(found).is_none())?;
    }
    let Some(Item::Text(is)) = is else {
        return Err(RuleError::Invalid);
    };
    match (value, to) {
        (None, None) if is == "empty" => Ok(Test::Empty),
        (None, None) if is == "notEmpty" => Ok(Test::NotEmpty),
        (Some(Item::Text(value)), None) => {
            let op = named(&TEXT_OPS, is).ok_or(RuleError::Invalid)?;
            require(!value.is_empty())?;
            texts.take(value)?;
            Ok(Test::Text(op, value.to_owned()))
        }
        (Some(Item::Number(value)), None) => {
            require(value.is_finite())?;
            match named(&NUMBER_OPS, is) {
                Some(op) => Ok(Test::Number(op, value)),
                None => day(is, value),
            }
        }
        (Some(Item::Number(value)), Some(Item::Number(to))) => {
            require(value.is_finite() && to.is_finite())?;
            let negated = match is {
                "between" => false,
                "notBetween" => true,
                _ => return Err(RuleError::Invalid),
            };
            Ok(Test::Between { negated, value, to })
        }
        _ => Err(RuleError::Invalid),
    }
}

fn day(is: &str, value: f64) -> Result<Test, RuleError> {
    let op = named(&DATE_OPS, is).ok_or(RuleError::Invalid)?;
    require(value.fract() == 0.0 && (0.0..=f64::from(MAX_DATE_SERIAL)).contains(&value))?;
    Ok(Test::Date(op, value as u32))
}

impl StoredFilter {
    /// Reading rule R10. `None` drops the filter.
    pub(crate) fn resolve(self, rows: &AxisIndex<'_>, cols: &AxisIndex<'_>) -> Option<Filter> {
        let top = rows.number(&self.top)?;
        let bottom = match &self.bottom {
            Some(id) => rows.number_at_or_before(id)?,
            None => rows.live(),
        };
        if bottom < top {
            return None;
        }
        let (left, right) = cols.span(cols.place(&self.left)?, cols.place(&self.right)?)?;
        let conditions = self
            .cols
            .into_iter()
            .filter_map(|(id, condition)| {
                let col = cols.number(&id)?;
                (left..=right).contains(&col).then_some((col, condition))
            })
            .collect();
        Some(Filter {
            area: Area {
                top,
                left,
                bottom,
                right,
            },
            cols: conditions,
        })
    }
}
