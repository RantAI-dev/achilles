#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The shared cases of a filter, which the web reads too. They run here because this crate reads
//! JSON and the stored values of a document.

mod support;

use achilles_crdt::HandlerViolation;
use achilles_sheet_codec::filter::{Item, Source, read_filter};
use achilles_sheets::project;
use serde_json::{Value, json};
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

const CASES: &str = include_str!("../../achilles-sheet-codec/tests/fixtures/filter-cases.json");

fn cases(list: &str) -> Vec<Value> {
    let mut all: Value = serde_json::from_str(CASES).unwrap();
    let found: Vec<Value> = serde_json::from_value(all[list].take()).unwrap();
    assert!(!found.is_empty(), "{list}");
    found
}

/// A JSON value read as the codec reads a stored one.
struct Json<'a>(Vec<Step<'a>>);

enum Step<'a> {
    Value(&'a Value),
    Key(&'a str),
}

impl<'a> Source<'a> for Json<'a> {
    fn item(&mut self) -> Option<Item<'a>> {
        let Step::Value(value) = self.0.pop()? else {
            return None;
        };
        Some(match value {
            Value::Number(number) => Item::Number(number.as_f64()?),
            Value::String(text) => Item::Text(text),
            Value::Array(items) => {
                self.0.extend(items.iter().rev().map(Step::Value));
                Item::List(items.len() as u64)
            }
            Value::Object(entries) => {
                for (key, value) in entries.iter().rev() {
                    self.0.push(Step::Value(value));
                    self.0.push(Step::Key(key));
                }
                Item::Map(entries.len() as u64)
            }
            Value::Null | Value::Bool(_) => Item::Other,
        })
    }

    fn key(&mut self) -> Option<&'a str> {
        match self.0.pop()? {
            Step::Key(key) => Some(key),
            Step::Value(_) => None,
        }
    }
}

#[test]
fn every_match_case() {
    let mut failed = Vec::new();
    for case in cases("matches") {
        let name = case["name"].as_str().unwrap();
        let filter = json!({"top": "r1", "left": "c1", "right": "c1",
            "cols": {"c1": case["condition"]}});
        let read = read_filter(&mut Json(vec![Step::Value(&filter)]))
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        let matcher = read.cols["c1"].matcher();
        let number = match &case["number"] {
            Value::Null => None,
            number => Some(number.as_f64().unwrap()),
        };
        let passes = matcher.passes(case["text"].as_str().unwrap(), number);
        if passes != case["expected"].as_bool().unwrap() {
            failed.push(name.to_owned());
        }
    }
    assert_eq!(failed, Vec::<String>::new());
}

fn any_of(value: &Value) -> AnySpec {
    match value {
        Value::Null => AnySpec::Null,
        Value::Bool(flag) => AnySpec::Bool(*flag),
        Value::Number(number) => match number.as_i64() {
            Some(whole) => int(whole),
            None => float(number.as_f64().unwrap()),
        },
        Value::String(value) => text(value),
        Value::Array(items) => AnySpec::Array(items.iter().map(any_of).collect()),
        Value::Object(entries) => AnySpec::Map(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), any_of(value)))
                .collect(),
        ),
    }
}

/// The room and the reading of a stored document answer alike.
#[test]
fn every_value_case() {
    let base = base();
    for case in cases("values") {
        let name = case["name"].as_str().unwrap();
        let valid = case["valid"].as_bool().unwrap();
        let expected = match (valid, case["tooLong"].as_bool()) {
            (true, _) => Ok(()),
            (false, Some(true)) => Err(HandlerViolation::TextTooLong),
            (false, _) => Err(S),
        };
        let mut draft = Draft::new(CLIENT);
        draft.key(base.sheet.map, "filter", one(any_of(&case["filter"])));

        assert_eq!(base.room().check(&draft.bytes()), expected, "{name}");

        let doc = loaded(&base.bytes);
        let update = Update::decode_v1(&draft.bytes()).unwrap();
        doc.transact_mut().apply_update(update).unwrap();
        assert_eq!(project(&doc).is_ok(), valid, "{name}: stored");
    }
}
