//! A plain value as a rule reads it, and the checks every rule is made of. A rule reads in place
//! and only goes into the keys and items it knows, so it never walks further than the schema is
//! deep, and it counts a list or a map before it copies anything out of it.

use std::collections::{BTreeMap, BTreeSet};

/// Why a value breaks its rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum RuleError {
    #[error("the value is not allowed here")]
    Invalid,
    #[error("the text is too long")]
    TooLong,
}

/// What a plain value is. A list and a map say how many they hold.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Shape<'a> {
    Null,
    Bool(bool),
    Number(f64),
    Text(&'a str),
    List(usize),
    Map(usize),
    /// A buffer, a BigInt or nothing at all: never part of a document.
    Other,
}

/// A plain value, wherever it is stored.
///
/// An implementation owes three things. The number in `Shape::List` and `Shape::Map` is how many
/// items or entries the iterator gives. A key it gives lives as long as the value, `'a`. A key that
/// is stored twice is given twice, not merged, so that a rule can refuse it. A rule refuses a count
/// that does not hold.
pub trait Plain<'a>: Copy {
    fn shape(self) -> Shape<'a>;
    /// The items of a list, and nothing for another shape.
    fn items(self) -> impl Iterator<Item = Self>;
    /// The entries of a map, and nothing for another shape.
    fn entries(self) -> impl Iterator<Item = (&'a str, Self)>;
}

/// A plain value that owns what it holds, for a writer and for tests.
#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    List(Vec<Value>),
    Map(BTreeMap<String, Value>),
    Other,
}

impl<'a> Plain<'a> for &'a Value {
    fn shape(self) -> Shape<'a> {
        match self {
            Value::Null => Shape::Null,
            Value::Bool(flag) => Shape::Bool(*flag),
            Value::Number(number) => Shape::Number(*number),
            Value::Text(text) => Shape::Text(text),
            Value::List(items) => Shape::List(items.len()),
            Value::Map(entries) => Shape::Map(entries.len()),
            Value::Other => Shape::Other,
        }
    }

    fn items(self) -> impl Iterator<Item = Self> {
        match self {
            Value::List(items) => items.as_slice(),
            _ => &[],
        }
        .iter()
    }

    fn entries(self) -> impl Iterator<Item = (&'a str, Self)> {
        let entries = match self {
            Value::Map(entries) => Some(entries),
            _ => None,
        };
        entries
            .into_iter()
            .flatten()
            .map(|(key, value)| (key.as_str(), value))
    }
}

pub(crate) fn require(holds: bool) -> Result<(), RuleError> {
    if holds {
        Ok(())
    } else {
        Err(RuleError::Invalid)
    }
}

/// A flag that is only stored when set: `true`.
pub fn flag<'a>(value: impl Plain<'a>) -> Result<bool, RuleError> {
    require(value.shape() == Shape::Bool(true))?;
    Ok(true)
}

pub(crate) fn boolean<'a>(value: impl Plain<'a>) -> Result<bool, RuleError> {
    match value.shape() {
        Shape::Bool(flag) => Ok(flag),
        _ => Err(RuleError::Invalid),
    }
}

/// A number without a fraction from `min` to `max`. NaN and the infinities are in no range.
pub(crate) fn whole<'a>(value: impl Plain<'a>, min: i64, max: i64) -> Result<i64, RuleError> {
    let Shape::Number(number) = value.shape() else {
        return Err(RuleError::Invalid);
    };
    require(number.fract() == 0.0 && (min as f64..=max as f64).contains(&number))?;
    Ok(number as i64)
}

/// [`whole`] for a range that fits the type asked for.
pub(crate) fn whole_as<'a, T: TryFrom<i64>>(
    value: impl Plain<'a>,
    min: i64,
    max: i64,
) -> Result<T, RuleError> {
    T::try_from(whole(value, min, max)?).map_err(|_| RuleError::Invalid)
}

pub(crate) fn text<'a>(value: impl Plain<'a>) -> Result<&'a str, RuleError> {
    match value.shape() {
        Shape::Text(text) => Ok(text),
        _ => Err(RuleError::Invalid),
    }
}

/// One of the words of `allowed`, given back as that word.
pub(crate) fn one_of<'a>(
    value: impl Plain<'a>,
    allowed: &[&'static str],
) -> Result<&'static str, RuleError> {
    let text = text(value)?;
    let word = allowed.iter().find(|word| **word == text);
    word.copied().ok_or(RuleError::Invalid)
}

/// A text of 1 to `max` UTF-16 units. It reads no further than one unit past.
pub(crate) fn units(text: &str, max: usize) -> Result<(), RuleError> {
    require(!text.is_empty())?;
    if text.len() > max && text.encode_utf16().nth(max).is_some() {
        return Err(RuleError::TooLong);
    }
    Ok(())
}

/// What `found` gives, when it is `len` of them. It reads no further than one past.
fn exactly<T>(found: impl Iterator<Item = T>, len: usize) -> Result<Vec<T>, RuleError> {
    let found: Vec<T> = found.take(len.saturating_add(1)).collect();
    require(found.len() == len)?;
    Ok(found)
}

/// The items of a list of `min` to `max` of them, counted before one is read.
pub(crate) fn list<'a, V: Plain<'a>>(
    value: V,
    min: usize,
    max: usize,
) -> Result<Vec<V>, RuleError> {
    let Shape::List(len) = value.shape() else {
        return Err(RuleError::Invalid);
    };
    require((min..=max).contains(&len))?;
    exactly(value.items(), len)
}

/// The entries of a map of at most `max` keys, none of them twice.
pub(crate) fn entries<'a, V: Plain<'a>>(
    value: V,
    max: usize,
) -> Result<Vec<(&'a str, V)>, RuleError> {
    let Shape::Map(len) = value.shape() else {
        return Err(RuleError::Invalid);
    };
    require(len <= max)?;
    let found = exactly(value.entries(), len)?;
    let mut keys = BTreeSet::new();
    require(found.iter().all(|(key, _)| keys.insert(*key)))?;
    Ok(found)
}

/// The items of a list of exactly `N`.
pub(crate) fn tuple<'a, V: Plain<'a>, const N: usize>(value: V) -> Result<[V; N], RuleError> {
    let items = list(value, N, N)?;
    items.try_into().map_err(|_| RuleError::Invalid)
}

/// Four numbers from `min` to `max`, and `min_last` for the last two.
pub(crate) fn quad<'a, V: Plain<'a>>(
    value: V,
    min: i64,
    min_last: i64,
    max: i64,
) -> Result<[i64; 4], RuleError> {
    let [a, b, c, d] = tuple::<V, 4>(value)?;
    Ok([
        whole(a, min, max)?,
        whole(b, min, max)?,
        whole(c, min_last, max)?,
        whole(d, min_last, max)?,
    ])
}

/// The values of a map that has no key outside `keys`, each in the place of its key.
pub(crate) fn fields<'a, V: Plain<'a>, const N: usize>(
    value: V,
    keys: [&str; N],
) -> Result<[Option<V>; N], RuleError> {
    let mut found = [None; N];
    for (key, item) in entries(value, N)? {
        let slot = keys.iter().position(|known| *known == key);
        let slot = slot.and_then(|index| found.get_mut(index));
        *slot.ok_or(RuleError::Invalid)? = Some(item);
    }
    Ok(found)
}

pub(crate) fn needed<V>(value: Option<V>) -> Result<V, RuleError> {
    value.ok_or(RuleError::Invalid)
}
