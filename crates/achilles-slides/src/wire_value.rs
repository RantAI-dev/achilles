//! The codec's [`Plain`] over the two forms a value of an update has: the encoded `Any` bytes,
//! read in place, and the parsed JSON of a format value.

use achilles_crdt::{Head, ValueReader};
use achilles_slide_codec::{Plain, Shape};

/// The tag of `null`. The reader reports it with everything else no place takes.
const NULL: u8 = 126;

/// An encoded value: the bytes from its head on, which may go past its end.
///
/// The caller has refused an `Any` that holds a buffer or a `BigInt`, whose payload the reader
/// does not step over.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Wire<'a>(pub(crate) &'a [u8]);

impl<'a> Wire<'a> {
    /// The bytes after this value. The stack is as deep as the value, which the wire decoder
    /// bounds.
    pub(crate) fn after(self) -> &'a [u8] {
        let mut reader = ValueReader::new(self.0);
        // The values still to step over in each open list or map, and whether each has a key.
        let mut open = vec![(1_u64, false)];
        while let Some((left, keyed)) = open.last_mut() {
            if *left == 0 {
                open.pop();
                continue;
            }
            *left -= 1;
            if *keyed && reader.text().is_none() {
                return &[];
            }
            match reader.head() {
                Some(Head::Array(count)) => open.push((count, false)),
                Some(Head::Map(count)) => open.push((count, true)),
                Some(_) => {}
                None => return &[],
            }
        }
        reader.rest()
    }
}

impl<'a> Plain<'a> for Wire<'a> {
    fn shape(self) -> Shape<'a> {
        let length = |count: u64| usize::try_from(count).unwrap_or(usize::MAX);
        match ValueReader::new(self.0).head() {
            Some(Head::Bool(flag)) => Shape::Bool(flag),
            Some(Head::Number(number)) => Shape::Number(number),
            Some(Head::Text(text)) => Shape::Text(text),
            Some(Head::Array(count)) => Shape::List(length(count)),
            Some(Head::Map(count)) => Shape::Map(length(count)),
            Some(Head::Other) if self.0.first() == Some(&NULL) => Shape::Null,
            Some(Head::Other) | None => Shape::Other,
        }
    }

    fn items(self) -> impl Iterator<Item = Self> {
        let mut reader = ValueReader::new(self.0);
        let count = match reader.head() {
            Some(Head::Array(count)) => count,
            _ => 0,
        };
        let mut rest = reader.rest();
        (0..count).map_while(move |_| {
            let item = Wire(rest);
            (!rest.is_empty()).then(|| {
                rest = item.after();
                item
            })
        })
    }

    /// Every entry as written: a repeated key is handed over twice, for the rule to refuse.
    fn entries(self) -> impl Iterator<Item = (&'a str, Self)> {
        let mut reader = ValueReader::new(self.0);
        let count = match reader.head() {
            Some(Head::Map(count)) => count,
            _ => 0,
        };
        let mut rest = reader.rest();
        (0..count).map_while(move |_| {
            let mut reader = ValueReader::new(rest);
            let key = reader.text()?;
            let item = Wire(reader.rest());
            rest = item.after();
            Some((key, item))
        })
    }
}

/// A parsed format value.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Json<'a>(pub(crate) &'a serde_json::Value);

impl<'a> Plain<'a> for Json<'a> {
    fn shape(self) -> Shape<'a> {
        use serde_json::Value;
        match self.0 {
            Value::Null => Shape::Null,
            Value::Bool(flag) => Shape::Bool(*flag),
            Value::Number(number) => number.as_f64().map_or(Shape::Other, Shape::Number),
            Value::String(text) => Shape::Text(text),
            Value::Array(items) => Shape::List(items.len()),
            Value::Object(entries) => Shape::Map(entries.len()),
        }
    }

    fn items(self) -> impl Iterator<Item = Self> {
        self.0.as_array().into_iter().flatten().map(Json)
    }

    fn entries(self) -> impl Iterator<Item = (&'a str, Self)> {
        let entries = self.0.as_object().into_iter().flatten();
        entries.map(|(key, value)| (key.as_str(), Json(value)))
    }
}
