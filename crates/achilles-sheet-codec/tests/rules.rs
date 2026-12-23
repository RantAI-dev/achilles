#![allow(clippy::unwrap_used, reason = "tests")]
//! The value rules of the schema.

use achilles_sheet_codec::ids::{is_id, split_key};
use achilles_sheet_codec::rules::{self, RuleError};
use achilles_sheet_codec::{Border, Edge, Props, Scalar, SheetState, Style};

const NO: Result<(), RuleError> = Err(RuleError::Invalid);
const LONG: Result<(), RuleError> = Err(RuleError::TooLong);

#[test]
fn ids_and_keys() {
    assert!(is_id("r_-1") && is_id(&"a".repeat(16)));
    assert!(!is_id("") && !is_id("r 1") && !is_id("é") && !is_id(&"a".repeat(17)));
    assert_eq!(split_key("r1:c1"), Some(("r1", "c1")));
    for key in ["r1c1", "r1:c1:c2", ":c1", "r1:"] {
        assert_eq!(split_key(key), None, "{key}");
    }
}

#[test]
fn cell_values() {
    assert_eq!(rules::cell_text("'"), Ok(()));
    assert_eq!(rules::cell_text(""), NO);
    assert_eq!(rules::cell_text("=`r1`"), NO);
    let full = "a".repeat(32_767);
    assert_eq!(rules::cell_text(&format!("'{full}")), Ok(()));
    assert_eq!(rules::cell_text(&format!("{full}a")), LONG);
    assert_eq!(rules::cell_text(&"😀".repeat(16_384)), LONG);
    assert_eq!(rules::cell_text(&format!("={}", "1".repeat(8_192))), LONG);
    assert_eq!(rules::number(f64::MAX), Ok(()));
    assert_eq!(rules::number(f64::NAN), NO);
}

#[test]
fn sheet_fields_and_settings() {
    assert_eq!(rules::sheet_name("a'b & é"), Ok(()));
    for name in ["", "'a", "a'", "a[b", "a\\b", "a`b", "a\u{85}b"] {
        assert_eq!(rules::sheet_name(name), NO, "{name:?}");
    }
    assert_eq!(rules::sheet_name(&"😀".repeat(16)), LONG);
    assert_eq!(rules::color("#aB09ff"), Ok(()));
    for color in ["#fff", "ffffff0", "#GGGGGG"] {
        assert_eq!(rules::color(color), NO, "{color}");
    }
    assert_eq!(rules::frozen(1_000.0), Ok(1_000));
    for frozen in [-1.0, 1.5, 1_001.0, f64::NAN] {
        assert_eq!(rules::frozen(frozen), Err(RuleError::Invalid), "{frozen}");
    }
    assert_eq!(SheetState::parse("hidden"), Ok(SheetState::Hidden));
    assert!(SheetState::parse("veryHidden").is_err());
    assert_eq!(rules::setting("Etc/GMT+7"), Ok(()));
    assert_eq!(rules::setting("en US"), NO);
    assert_eq!(rules::setting(&"a".repeat(65)), LONG);
}

#[test]
fn defined_names() {
    for key in ["_abc", "a.b_1", "\\back", "Ünits", "s1/_"] {
        assert!(rules::name_key(key).is_ok(), "{key}");
    }
    for key in ["1abc", ".a", "a b", "a-b", "", "s 1/abc", "s1/", "s1/a/b"] {
        assert_eq!(rules::name_key(key), Err(RuleError::Invalid), "{key}");
    }
    assert_eq!(rules::defined_name(&"a".repeat(256)), LONG);
    // A name of the most characters, four bytes each, fits under a sheet id of three bytes.
    let name = "\u{20000}".repeat(255);
    assert!(rules::name_key(&format!("abc/{name}")).is_ok());
    assert_eq!(rules::name_key(&format!("abcd/{name}")).map(drop), LONG);
}

#[test]
fn styles_props_and_borders() {
    let style = |key: &str, value: Scalar<'_>| Style::default().set(key, value);
    assert_eq!(style("bold", Scalar::Bool(true)), Ok(()));
    assert_eq!(style("bold", Scalar::Bool(false)), NO);
    assert_eq!(style("vAlign", Scalar::Text("middle")), Ok(()));
    assert_eq!(style("align", Scalar::Text("middle")), NO);
    assert_eq!(style("size", Scalar::Number(409.0)), Ok(()));
    assert_eq!(style("size", Scalar::Number(0.5)), NO);
    assert_eq!(style("size", Scalar::Text("12")), NO);
    assert_eq!(style("numFmt", Scalar::Text(&"a".repeat(256))), LONG);
    assert_eq!(style("font", Scalar::Text("")), NO);
    assert_eq!(style("blink", Scalar::Bool(true)), NO);

    let mut props = Props::default();
    assert_eq!(props.set("size", Scalar::Number(2_500.0)), Ok(()));
    assert_eq!(props.set("size", Scalar::Number(0.0)), NO);
    assert_eq!(props.set("hidden", Scalar::Bool(false)), NO);
    assert_eq!(props.set("style", Scalar::Text("a b")), NO);
    assert_eq!(props.set("width", Scalar::Number(1.0)), NO);

    let edge = Edge::new(Scalar::Text("thin"), Some(Scalar::Text("#112233"))).unwrap();
    let mut border = Border::default();
    assert_eq!(border.set("top", edge.clone()), Ok(()));
    assert_eq!(border.set("inner", edge), NO);
    assert!(Edge::new(Scalar::Text("hair"), None).is_err());
    assert!(Edge::new(Scalar::Text("thin"), Some(Scalar::Text("red"))).is_err());
}
