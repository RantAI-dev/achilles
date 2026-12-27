//! Reads the plain values of the case files. Another kind of value fails.

use serde_json::Value;

pub fn int(value: &Value) -> i64 {
    value
        .as_i64()
        .unwrap_or_else(|| panic!("a signed number that fits: {value}"))
}

pub fn uint<T: TryFrom<u64>>(value: &Value) -> T {
    value
        .as_u64()
        .and_then(|n| T::try_from(n).ok())
        .unwrap_or_else(|| panic!("an unsigned number that fits: {value}"))
}

pub fn flag(value: &Value) -> bool {
    value.as_bool().expect("a boolean")
}

/// A time, or `null` for one that is not set.
pub fn time(value: &Value) -> Option<i64> {
    (!value.is_null()).then(|| int(value))
}

/// An object with exactly these keys.
pub fn keys(value: &Value, expected: &[&str]) {
    let object = value.as_object().expect("an object");
    assert!(
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key)),
        "unknown keys in {value}"
    );
}

/// A signed number of the width the port takes.
pub fn number<T: TryFrom<i64>>(value: &Value) -> T {
    T::try_from(int(value)).unwrap_or_else(|_| panic!("a number that fits: {value}"))
}

pub fn list(value: &Value) -> &[Value] {
    value
        .as_array()
        .unwrap_or_else(|| panic!("{value} is no list"))
}
