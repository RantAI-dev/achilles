//! The shared cases, which the web reader runs too, read as the values the crate takes.

#![allow(dead_code, reason = "each test binary uses a part")]

pub mod parts;

use achilles_slide_codec::Value;

/// A file of `apps/web/src/lib/__tests__/fixtures`.
pub fn cases(file: &str) -> Vec<serde_json::Value> {
    let path = format!(
        "{}/../../apps/web/src/lib/__tests__/fixtures/{file}",
        env!("CARGO_MANIFEST_DIR")
    );
    let text = std::fs::read_to_string(&path).expect(&path);
    let cases: Vec<serde_json::Value> = serde_json::from_str(&text).expect(&path);
    assert!(!cases.is_empty(), "{path} has no case");
    cases
}

pub fn value(json: &serde_json::Value) -> Value {
    use serde_json::Value as Json;
    match json {
        Json::Null => Value::Null,
        Json::Bool(flag) => Value::Bool(*flag),
        Json::Number(number) => Value::Number(number.as_f64().expect("a number")),
        Json::String(text) => Value::Text(text.clone()),
        Json::Array(items) => Value::List(items.iter().map(value).collect()),
        Json::Object(entries) => Value::Map(
            entries
                .iter()
                .map(|(key, item)| (key.clone(), value(item)))
                .collect(),
        ),
    }
}
