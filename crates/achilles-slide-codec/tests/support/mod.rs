//! Short ways to write a value in a test.

#![allow(dead_code, reason = "each test binary uses a part")]

use achilles_slide_codec::Value;

pub fn n(number: impl Into<f64>) -> Value {
    Value::Number(number.into())
}

pub fn s(text: impl Into<String>) -> Value {
    Value::Text(text.into())
}

pub fn b(flag: bool) -> Value {
    Value::Bool(flag)
}

pub fn l(items: impl IntoIterator<Item = Value>) -> Value {
    Value::List(items.into_iter().collect())
}

pub fn m<'a>(entries: impl IntoIterator<Item = (&'a str, Value)>) -> Value {
    Value::Map(
        entries
            .into_iter()
            .map(|(key, value)| (key.to_owned(), value))
            .collect(),
    )
}

pub fn nums<const N: usize>(numbers: [f64; N]) -> Value {
    l(numbers.map(Value::Number))
}

/// `map` with `key` set to `value`.
pub fn with(map: &Value, key: &str, value: Value) -> Value {
    let mut map = map.clone();
    if let Value::Map(entries) = &mut map {
        entries.insert(key.to_owned(), value);
    }
    map
}

pub fn without(map: &Value, key: &str) -> Value {
    let mut map = map.clone();
    if let Value::Map(entries) = &mut map {
        entries.remove(key);
    }
    map
}

/// Values of the wrong shape for any rule that wants something else.
pub fn others() -> [Value; 7] {
    [
        Value::Null,
        Value::Other,
        b(false),
        n(f64::NAN),
        s(""),
        l([]),
        m([("nope", n(1))]),
    ]
}
