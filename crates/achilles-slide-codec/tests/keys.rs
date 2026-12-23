#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
#![allow(clippy::panic, clippy::indexing_slicing, reason = "tests")]
//! Which key stands on which page type and element kind, whether it must, and what it takes.

mod support;

use achilles_slide_codec::color::SCHEME;
use achilles_slide_codec::keys::{
    CELL_KEYS, KeyRule, Kind, PageType, ROOTS, Removal, SETTINGS_KEYS, TRACK_KEYS, element_key,
    element_keys, find, page_key, page_keys,
};
use achilles_slide_codec::{RuleError, Value};
use support::*;

const SLIDE: PageType = PageType::Slide;
const LAYOUT: PageType = PageType::Layout;
const MASTER: PageType = PageType::Master;

const TEXT: Kind = Kind::Text;
const SHAPE: Kind = Kind::Shape;
const LINE: Kind = Kind::Line;
const IMAGE: Kind = Kind::Image;
const TABLE: Kind = Kind::Table;

fn names<'a>(rules: impl Iterator<Item = &'a KeyRule>) -> Vec<&'a str> {
    let mut names: Vec<_> = rules.map(|rule| rule.name).collect();
    names.sort_unstable();
    names
}

fn sorted(text: &str) -> Vec<&str> {
    let mut names: Vec<_> = text.split_whitespace().collect();
    names.sort_unstable();
    names
}

#[test]
fn page_types_and_kinds_are_read_from_their_words() {
    for (word, page) in [("slide", SLIDE), ("layout", LAYOUT), ("master", MASTER)] {
        assert_eq!(PageType::parse(&s(word)), Ok(page));
    }
    for (word, kind) in [
        ("text", TEXT),
        ("shape", SHAPE),
        ("line", LINE),
        ("image", IMAGE),
        ("table", TABLE),
    ] {
        assert_eq!(Kind::parse(&s(word)), Ok(kind));
    }
    assert_eq!(PageType::parse(&s("notes")), Err(RuleError::Invalid));
    assert_eq!(Kind::parse(&s("video")), Err(RuleError::Invalid));
}

#[test]
fn each_page_type_has_its_keys() {
    let common = "type pos deleted name bg colorMap elements";
    for (page, own) in [
        (SLIDE, "parent hidden hideParent transition notes"),
        (LAYOUT, "parent hideParent"),
        (MASTER, "colors fonts titleStyle bodyStyle otherStyle"),
    ] {
        let expected = format!("{common} {own}");
        assert_eq!(names(page_keys(page)), sorted(&expected), "{page:?}");
    }
}

#[test]
fn each_element_kind_has_its_keys() {
    let common = "kind pos deleted frame group name alt";
    for (kind, own) in [
        (
            TEXT,
            "ph rot flip link fill stroke inset vAlign fit levels body",
        ),
        (
            SHAPE,
            "ph rot flip link fill stroke geom adjust inset vAlign fit levels body",
        ),
        (LINE, "rot flip stroke geom adjust ends"),
        (
            IMAGE,
            "ph rot flip link stroke geom adjust image crop alpha",
        ),
        (TABLE, "ph fill headerRow rows cols cells"),
    ] {
        let expected = format!("{common} {own}");
        assert_eq!(names(element_keys(kind)), sorted(&expected), "{kind:?}");
    }
}

#[test]
fn the_required_keys_of_each() {
    for (page, expected) in [
        (SLIDE, "type pos parent notes elements"),
        (LAYOUT, "type pos parent elements"),
        (MASTER, "type pos colors fonts elements"),
    ] {
        for placeholder in [false, true] {
            let required = page_keys(page).filter(|rule| rule.is_required(placeholder));
            assert_eq!(names(required), sorted(expected), "{page:?}");
        }
    }
    for (kind, with_ph, without_ph) in [
        (TEXT, "kind pos body", "kind pos body frame"),
        (SHAPE, "kind pos geom body", "kind pos geom body frame"),
        (LINE, "kind pos", "kind pos frame"),
        (IMAGE, "kind pos", "kind pos frame image"),
        (
            TABLE,
            "kind pos rows cols cells",
            "kind pos rows cols cells frame",
        ),
    ] {
        let required = element_keys(kind).filter(|rule| rule.is_required(true));
        assert_eq!(names(required), sorted(with_ph), "{kind:?}");
        let required = element_keys(kind).filter(|rule| rule.is_required(false));
        assert_eq!(names(required), sorted(without_ph), "{kind:?}");
    }
}

#[test]
fn the_keys_that_never_change() {
    for (page, expected) in [
        (SLIDE, "type notes elements"),
        (LAYOUT, "type elements"),
        (MASTER, "type elements"),
    ] {
        let fixed = page_keys(page).filter(|rule| rule.fixed);
        assert_eq!(names(fixed), sorted(expected), "{page:?}");
    }
    for (kind, expected) in [
        (TEXT, "kind ph body"),
        (SHAPE, "kind ph body"),
        (LINE, "kind"),
        (IMAGE, "kind ph"),
        (TABLE, "kind ph rows cols cells"),
    ] {
        let fixed = element_keys(kind).filter(|rule| rule.fixed);
        assert_eq!(names(fixed), sorted(expected), "{kind:?}");
    }
    assert_eq!(names(CELL_KEYS.iter().filter(|rule| rule.fixed)), ["body"]);
    assert!(TRACK_KEYS.iter().all(|rule| !rule.fixed));
}

#[test]
fn a_removal_is_never_only_on_a_placeholder_or_free() {
    let removed = |kind, removal| {
        element_keys(kind)
            .filter(|rule| rule.removal() == removal)
            .collect::<Vec<_>>()
    };
    for (kind, never, on_placeholder) in [
        (TEXT, "kind ph pos body", "frame"),
        (SHAPE, "kind ph pos geom body", "frame"),
        (LINE, "kind pos", "frame"),
        (IMAGE, "kind ph pos", "frame image"),
        (TABLE, "kind ph pos rows cols cells", "frame"),
    ] {
        let got = removed(kind, Removal::Never);
        assert_eq!(names(got.into_iter()), sorted(never), "{kind:?}");
        let got = removed(kind, Removal::OnPlaceholder);
        assert_eq!(names(got.into_iter()), sorted(on_placeholder), "{kind:?}");
        assert!(element_key(kind, "deleted").unwrap().removal() == Removal::Free);
    }
    for page in [SLIDE, LAYOUT, MASTER] {
        for rule in page_keys(page) {
            let expected = if rule.fixed || rule.is_required(false) {
                Removal::Never
            } else {
                Removal::Free
            };
            assert_eq!(rule.removal(), expected, "{}", rule.name);
        }
    }
}

#[test]
fn rows_cells_settings_and_roots() {
    assert_eq!(names(TRACK_KEYS.iter()), sorted("pos size deleted"));
    assert_eq!(
        names(TRACK_KEYS.iter().filter(|rule| rule.is_required(false))),
        sorted("pos size")
    );
    assert_eq!(
        names(CELL_KEYS.iter()),
        sorted("body fill vAlign inset spanTo borderTop borderRight borderBottom borderLeft")
    );
    assert_eq!(
        names(CELL_KEYS.iter().filter(|rule| rule.is_required(false))),
        ["body"]
    );
    assert_eq!(names(SETTINGS_KEYS.iter()), ["size"]);
    assert_eq!(SETTINGS_KEYS[0].removal(), Removal::Free);
    assert_eq!(ROOTS, ["settings", "images", "pages"]);
    assert!(find(TRACK_KEYS, "size").is_some());
    assert!(find(TRACK_KEYS, "width").is_none());
    assert!(page_key(SLIDE, "kind").is_none());
    assert!(element_key(TEXT, "parent").is_none());
}

#[test]
fn a_key_checks_its_own_value() {
    let geom = |kind| element_key(kind, "geom").unwrap();
    assert!(geom(SHAPE).check(&s("rect")).is_ok());
    assert!(geom(SHAPE).check(&s("straight")).is_err());
    assert!(geom(IMAGE).check(&s("ellipse")).is_ok());
    assert!(geom(IMAGE).check(&s("straight")).is_err());
    assert!(geom(LINE).check(&s("straight")).is_ok());
    assert!(geom(LINE).check(&s("rect")).is_err());

    let red = m([("c", s("#ff0000"))]);
    let none = m([("type", s("none"))]);
    let body = element_key(TEXT, "body").unwrap();
    for value in [s("text"), m([]), l([]), Value::Null] {
        assert!(
            body.check(&value).is_err(),
            "a shared type is no plain value"
        );
    }
    for (page, key, good) in [
        (SLIDE, "type", s("slide")),
        (SLIDE, "pos", s("V")),
        (SLIDE, "parent", s("l1")),
        (SLIDE, "deleted", b(true)),
        (SLIDE, "hidden", b(true)),
        (SLIDE, "hideParent", b(true)),
        (SLIDE, "name", s("Intro")),
        (SLIDE, "bg", none.clone()),
        (SLIDE, "transition", m([("type", s("fade"))])),
        (SLIDE, "colorMap", m([("bg1", s("dk1"))])),
        (MASTER, "fonts", m([("major", s("A")), ("minor", s("B"))])),
        (MASTER, "titleStyle", l([m([])])),
        (MASTER, "bodyStyle", l([m([])])),
        (MASTER, "otherStyle", l([m([])])),
    ] {
        let rule = page_key(page, key).unwrap();
        assert_eq!(rule.check(&good), Ok(()), "{key}");
        assert_eq!(rule.check(&Value::Other), Err(RuleError::Invalid), "{key}");
    }
    let colors = page_key(MASTER, "colors").unwrap();
    assert!(colors.check(&red).is_err());
    let scheme = m(SCHEME.map(|name| (name, s("#112233"))));
    assert_eq!(colors.check(&scheme), Ok(()));

    for (kind, key, good) in [
        (TEXT, "kind", s("text")),
        (TEXT, "ph", l([s("body"), n(1)])),
        (TEXT, "pos", s("V")),
        (TEXT, "frame", nums([0.0, 0.0, 1.0, 1.0])),
        (TEXT, "rot", n(1)),
        (TEXT, "flip", s("h")),
        (TEXT, "group", s("g1")),
        (TEXT, "name", s("Title")),
        (TEXT, "alt", s("A chart")),
        (TEXT, "link", m([("page", s("s1"))])),
        (TEXT, "fill", none.clone()),
        (TEXT, "stroke", none.clone()),
        (SHAPE, "adjust", nums([1.0])),
        (LINE, "ends", l([s("none"), s("arrow")])),
        (IMAGE, "image", s("i1")),
        (IMAGE, "crop", nums([0.0; 4])),
        (IMAGE, "alpha", n(1)),
        (TEXT, "inset", nums([0.0; 4])),
        (TEXT, "vAlign", s("top")),
        (TEXT, "fit", s("grow")),
        (TEXT, "levels", l([m([])])),
        (TABLE, "headerRow", b(true)),
    ] {
        let rule = element_key(kind, key).unwrap();
        assert_eq!(rule.check(&good), Ok(()), "{key}");
        assert_eq!(rule.check(&Value::Other), Err(RuleError::Invalid), "{key}");
    }
    for (keys, key, good) in [
        (TRACK_KEYS, "pos", s("V")),
        (TRACK_KEYS, "size", n(1)),
        (TRACK_KEYS, "deleted", b(true)),
        (CELL_KEYS, "fill", none.clone()),
        (CELL_KEYS, "vAlign", s("top")),
        (CELL_KEYS, "inset", nums([0.0; 4])),
        (CELL_KEYS, "spanTo", l([s("r1"), s("c1")])),
        (CELL_KEYS, "borderTop", none.clone()),
        (CELL_KEYS, "borderRight", none.clone()),
        (CELL_KEYS, "borderBottom", none.clone()),
        (CELL_KEYS, "borderLeft", none.clone()),
        (SETTINGS_KEYS, "size", nums([914_400.0, 914_400.0])),
    ] {
        let rule = find(keys, key).unwrap();
        assert_eq!(rule.check(&good), Ok(()), "{key}");
        assert_eq!(rule.check(&Value::Other), Err(RuleError::Invalid), "{key}");
    }
}
