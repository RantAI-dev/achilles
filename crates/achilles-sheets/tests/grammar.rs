#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1, handler behaviour 3): one refusal for each rule of the schema, each beside
//! the nearest accepted value. A refusal comes from `check_update`, leaves the document and the
//! room state as they were, and the next honest update passes. Written before the build; do not edit
//! to make a test pass.

mod support;

use achilles_crdt::HandlerViolation;
use support::*;

/// A rule as a table row: what it is, the value refused, the nearest value accepted.
type Row = (&'static str, AnySpec, AnySpec);

/// Runs each row: `write` puts a value into its slot.
fn table(rows: Vec<Row>, write: impl Fn(&Base, AnySpec) -> Draft) {
    let base = base();
    for (label, refused, accepted) in rows {
        base.refused(&write(&base, refused), S, label);
        base.accepted(&write(&base, accepted), label);
    }
}

fn root_key(root: &str, key: &str, value: AnySpec) -> Draft {
    let mut draft = Draft::new(CLIENT);
    draft.root_key(root, key, one(value));
    draft
}

fn sheet_key(base: &Base, key: &str, value: AnySpec) -> Draft {
    let mut draft = Draft::new(CLIENT);
    draft.key(base.sheet.map, key, one(value));
    draft
}

fn chars(n: usize) -> String {
    "a".repeat(n)
}

fn nested(depth: usize) -> String {
    format!("={}1{}", "(".repeat(depth), ")".repeat(depth))
}

#[test]
fn cell_content() {
    let formula = |f: &str, to: &str| array(f, to);
    table(
        vec![
            ("an empty string", text(""), text("a")),
            ("null", AnySpec::Null, AnySpec::Bool(false)),
            ("undefined", AnySpec::Undefined, int(0)),
            ("NaN", float(f64::NAN), float(1.5)),
            ("infinity", float(f64::INFINITY), float(f64::MAX)),
            (
                "-infinity",
                AnySpec::Float32(f32::NEG_INFINITY),
                AnySpec::Float32(-1.5),
            ),
            ("a bigint", AnySpec::BigInt(1), int(1)),
            ("a buffer", AnySpec::Buffer(vec![1]), text("x")),
            (
                "an array",
                AnySpec::Array(vec![int(1)]),
                AnySpec::Bool(true),
            ),
            ("an empty map", map(&[]), formula("=1", "r2:c2")),
            (
                "a formula without to",
                map(&[("f", text("=1"))]),
                text("=1"),
            ),
            (
                "to without a formula",
                map(&[("to", text("r2:c2"))]),
                formula("=1", "r2:c2"),
            ),
            (
                "a third key",
                map(&[("f", text("=1")), ("to", text("r2:c2")), ("x", int(1))]),
                formula("=1", "r2:c2"),
            ),
            (
                "an array formula without =",
                formula("1", "r2:c2"),
                formula("=", "r2:c2"),
            ),
            (
                "to without a column",
                formula("=1", "r2"),
                formula("=1", "r2:c2"),
            ),
            (
                "to of three ids",
                formula("=1", "r2:c2:r1"),
                formula("=1", "zz:yy"),
            ),
            (
                "to as a number",
                map(&[("f", text("=1")), ("to", int(1))]),
                formula("=1", "r2:c2"),
            ),
            ("a bad token", text("=`r1`"), text("=`r1,:r1,`")),
            ("an open token", text("=`r1,c1"), text("=`r1,c1`")),
            ("nesting of 65", text(&nested(65)), text(&nested(64))),
            ("a bracket too many", text("=(1))"), text("=((1)")),
            ("a brace too many", text("=1}"), text("=(}")),
            ("a NUL", text("=1\u{0}"), text("=1\t\n2")),
            ("a carriage return", text("=1\r"), text("=1\n")),
            (
                "a control character in a string",
                text("=\"\u{7f}\""),
                text("=\"(`\""),
            ),
            (
                "a bad array token",
                formula("=`r1`", "r2:c2"),
                formula("=`r1,c1`", "r2:c2"),
            ),
        ],
        |base, value| base.value(CELLS, entry("r3:c2", value)),
    );
}

#[test]
fn literal_text_may_hold_what_a_formula_may_not() {
    let base = base();
    for (label, value) in [
        ("a backtick", "`"),
        ("a bare quote prefix", "'"),
        ("brackets", "((((("),
        ("an unclosed string formula", "=\"abc"),
        ("an error constant", "=#N/A"),
    ] {
        base.accepted(&base.value(CELLS, entry("r3:c2", text(value))), label);
    }
}

#[test]
fn cell_keys_and_entry_shapes() {
    let pair = |key: &str| entry(key, int(1));
    table(
        vec![
            ("a key without a colon", pair("r1c1"), pair("r1:c1")),
            ("a key of three ids", pair("r1:c1:c2"), pair("r1:c2")),
            ("an empty row id", pair(":c1"), pair("r:c1")),
            ("an empty column id", pair("r1:"), pair("r1:c")),
            (
                "a 17-character id",
                pair(&format!("{}:c1", chars(17))),
                pair(&format!("{}:c1", chars(16))),
            ),
            ("a space in an id", pair("r 1:c1"), pair("r_-1:c1")),
            (
                "a number as the key",
                AnySpec::Array(vec![int(1), int(1)]),
                pair("r1:c1"),
            ),
            (
                "one element",
                AnySpec::Array(vec![text("r1:c1")]),
                pair("r1:c1"),
            ),
            (
                "three elements",
                AnySpec::Array(vec![text("r1:c1"), int(1), int(2)]),
                pair("r1:c1"),
            ),
            ("a string as the entry", text("r1:c1"), pair("r1:c1")),
            (
                "a map as the entry",
                map(&[("r1:c1", int(1))]),
                pair("r1:c1"),
            ),
        ],
        |base, value| base.value(CELLS, value),
    );
}

#[test]
fn cell_styles() {
    table(
        vec![
            ("a bad style id", text("st 1"), text("st1")),
            ("a number", int(1), text("unknown")),
            ("a style map in place of an id", map(&[]), text("st1")),
        ],
        |base, value| base.value(CELL_STYLES, entry("r1:c1", value)),
    );
    table(
        vec![("a bad key", text("r1"), text("r1:c1"))],
        |base, key| {
            let AnySpec::Text(key) = key else {
                panic!("a text")
            };
            base.value(CELL_STYLES, entry(&key, text("st1")))
        },
    );
}

#[test]
fn row_and_column_props() {
    for which in [ROW_PROPS, COL_PROPS] {
        table(
            vec![
                ("not a map", int(1), map(&[])),
                (
                    "an unknown key",
                    map(&[("width", int(1))]),
                    map(&[("size", int(1))]),
                ),
                (
                    "size 0",
                    map(&[("size", int(0))]),
                    map(&[("size", float(0.1))]),
                ),
                (
                    "size below 0",
                    map(&[("size", int(-1))]),
                    map(&[("size", int(1))]),
                ),
                (
                    "size 2500.5",
                    map(&[("size", float(2_500.5))]),
                    map(&[("size", int(2_500))]),
                ),
                (
                    "size as text",
                    map(&[("size", text("1"))]),
                    map(&[("size", int(1))]),
                ),
                (
                    "hidden false",
                    map(&[("hidden", AnySpec::Bool(false))]),
                    map(&[("hidden", AnySpec::Bool(true))]),
                ),
                (
                    "a bad style id",
                    map(&[("style", text("a b"))]),
                    map(&[("style", text("st1"))]),
                ),
                (
                    "a number as style",
                    map(&[("style", int(1))]),
                    map(&[("style", text("zz"))]),
                ),
            ],
            |base, value| base.value(which, entry("r1", value)),
        );
        table(
            vec![("a cell key", text("r1:c1"), text("r1"))],
            |base, key| {
                let AnySpec::Text(key) = key else {
                    panic!("a text")
                };
                base.value(which, entry(&key, map(&[])))
            },
        );
    }
}

#[test]
fn styles() {
    let flag = |key: &'static str| {
        (
            key,
            map(&[(key, AnySpec::Bool(false))]),
            map(&[(key, AnySpec::Bool(true))]),
        )
    };
    let edge = |entries: &[(&str, AnySpec)]| map(&[("border", map(&[("top", map(entries))]))]);
    let thin = || edge(&[("style", text("thin"))]);
    let field = |key: &str, value: AnySpec| map(&[(key, value)]);
    let mut rows: Vec<Row> = vec![
        ("not a map", text("bold"), map(&[])),
        (
            "an unknown key",
            field("blink", AnySpec::Bool(true)),
            map(&[]),
        ),
        (
            "numFmt empty",
            field("numFmt", text("")),
            field("numFmt", text("0")),
        ),
        (
            "numFmt as a number",
            field("numFmt", int(1)),
            field("numFmt", text("0.00")),
        ),
        ("size 0.5", field("size", float(0.5)), field("size", int(1))),
        (
            "size 409.5",
            field("size", float(409.5)),
            field("size", int(409)),
        ),
        (
            "size as text",
            field("size", text("12")),
            field("size", float(10.5)),
        ),
        (
            "font empty",
            field("font", text("")),
            field("font", text("A")),
        ),
        (
            "a colour that is not hex",
            field("color", text("#GGGGGG")),
            field("color", text("#abcdef")),
        ),
        (
            "a short colour",
            field("color", text("#fff")),
            field("color", text("#FFFFFF")),
        ),
        (
            "a colour without #",
            field("color", text("ffffff0")),
            field("color", text("#000000")),
        ),
        (
            "a named fill",
            field("fill", text("red")),
            field("fill", text("#ff0000")),
        ),
        (
            "align middle",
            field("align", text("middle")),
            field("align", text("center")),
        ),
        (
            "vAlign center",
            field("vAlign", text("center")),
            field("vAlign", text("middle")),
        ),
        (
            "border as a number",
            field("border", int(1)),
            field("border", map(&[])),
        ),
        (
            "an unknown border side",
            field("border", map(&[("inner", map(&[("style", text("thin"))]))])),
            thin(),
        ),
        (
            "a side that is not a map",
            field("border", map(&[("top", text("thin"))])),
            thin(),
        ),
        (
            "a side without style",
            edge(&[("color", text("#000000"))]),
            thin(),
        ),
        (
            "an unknown line style",
            edge(&[("style", text("hair"))]),
            edge(&[("style", text("dotted"))]),
        ),
        (
            "a named border colour",
            edge(&[("style", text("thin")), ("color", text("red"))]),
            edge(&[("style", text("double")), ("color", text("#112233"))]),
        ),
        (
            "an unknown side key",
            edge(&[("style", text("thin")), ("width", int(1))]),
            edge(&[("style", text("medium"))]),
        ),
    ];
    rows.extend(["bold", "italic", "underline", "strike", "wrap"].map(flag));
    table(rows, |_, value| root_key("styles", "st2", value));
}

#[test]
fn style_ids_and_their_entry() {
    let base = base();
    base.refused(
        &root_key("styles", "st 2", map(&[])),
        S,
        "a space in a style id",
    );
    base.accepted(&root_key("styles", "st_2-A", map(&[])), "a style id");
    base.refused(
        &root_key("styles", &chars(17), map(&[])),
        S,
        "17 characters",
    );
    base.accepted(&root_key("styles", &chars(16), map(&[])), "16 characters");
}

#[test]
fn defined_names() {
    let base = base();
    for (refused, accepted) in [
        ("1abc", "_abc"),
        (".a", "a.b_1"),
        ("a b", "\\back"),
        ("a-b", "Ünits"),
        ("", "a"),
        ("s 1/abc", "s1/abc"),
        ("s1/1abc", "zz/abc"),
        ("s1/", "s1/_"),
        ("s1/a/b", "s1/ab"),
    ] {
        base.refused(&root_key("names", refused, text("=1")), S, refused);
        base.accepted(&root_key("names", accepted, text("=1")), accepted);
    }
    table(
        vec![
            ("a number", int(1), text("=1")),
            ("a value without =", text("1"), text("=1")),
            ("a bad token", text("=`r1`"), text("=`s1!r1,c1`")),
            ("an array formula", array("=1", "r1:c1"), text("=SUM(1)")),
        ],
        |_, value| root_key("names", "tax", value),
    );
}

/// Behaviour 6 names a long "text or formula" `TextTooLong`; the plan does not say which code a
/// long sheet name, defined name, number format, font or setting gets, so either passes.
#[test]
fn lengths_of_names_formats_and_settings() {
    let base = base();
    let cases: Vec<(&str, Draft, Draft)> = vec![
        (
            "a sheet name of 32 units",
            sheet_key(&base, "name", text(&chars(32))),
            sheet_key(&base, "name", text(&chars(31))),
        ),
        (
            "a sheet name of 16 emoji",
            sheet_key(&base, "name", text(&"😀".repeat(16))),
            sheet_key(&base, "name", text(&format!("{}a", "😀".repeat(15)))),
        ),
        (
            "a defined name of 256",
            root_key("names", &chars(256), text("=1")),
            root_key("names", &chars(255), text("=1")),
        ),
        (
            "a number format of 256",
            root_key("styles", "st2", map(&[("numFmt", text(&chars(256)))])),
            root_key("styles", "st2", map(&[("numFmt", text(&chars(255)))])),
        ),
        (
            "a font of 65",
            root_key("styles", "st2", map(&[("font", text(&chars(65)))])),
            root_key("styles", "st2", map(&[("font", text(&chars(64)))])),
        ),
        (
            "a locale of 65",
            root_key("settings", "locale", text(&chars(65))),
            root_key("settings", "locale", text(&chars(64))),
        ),
    ];
    for (label, refused, accepted) in cases {
        let violation = base.room().run(&refused.bytes()).unwrap_err();
        assert!(
            matches!(
                violation,
                HandlerViolation::Structural | HandlerViolation::TextTooLong
            ),
            "{label}: {violation:?}"
        );
        base.accepted(&accepted, label);
    }
}

#[test]
fn settings() {
    let base = base();
    base.refused(
        &root_key("settings", "theme", text("dark")),
        S,
        "an unknown setting",
    );
    base.accepted(
        &root_key("settings", "timeZone", text("Etc/GMT+7")),
        "a time zone",
    );
    table(
        vec![
            ("empty", text(""), text("en")),
            ("a space", text("en US"), text("en_US")),
            ("a number", int(1), text("de-DE")),
        ],
        |_, value| root_key("settings", "locale", value),
    );
}

#[test]
fn sheet_keys_and_their_values() {
    let base = base();
    base.refused(
        &sheet_key(&base, "owner", text("me")),
        S,
        "an unknown sheet key",
    );
    for bad in [
        "[", "]", ":", "*", "?", "/", "\\", "`", "\u{1}", "\n", "\u{85}",
    ] {
        base.refused(&sheet_key(&base, "name", text(&format!("a{bad}b"))), S, bad);
    }
    base.accepted(
        &sheet_key(&base, "name", text("a-b (1) 'x' & é!")),
        "punctuation",
    );
    let keyed: [(&str, Vec<Row>); 5] = [
        (
            "name",
            vec![
                ("empty", text(""), text("a")),
                ("a leading apostrophe", text("'a"), text("a'b")),
                ("a trailing apostrophe", text("a'"), text("a'b")),
                ("a number", int(1), text("1")),
                ("null", AnySpec::Null, text("a")),
            ],
        ),
        (
            "state",
            vec![
                ("very hidden", text("veryHidden"), text("hidden")),
                ("a flag", AnySpec::Bool(true), text("visible")),
            ],
        ),
        (
            "color",
            vec![
                ("five digits", text("#12345"), text("#123456")),
                ("a number", int(1), text("#aAbBcC")),
            ],
        ),
        (
            "frozenRows",
            vec![
                ("below 0", int(-1), int(0)),
                ("1001", int(1_001), int(1_000)),
                ("a fraction", float(1.5), int(1)),
                ("text", text("1"), int(1)),
            ],
        ),
        (
            "frozenCols",
            vec![
                ("below 0", int(-1), int(0)),
                ("1001", int(1_001), int(1_000)),
            ],
        ),
    ];
    for (key, rows) in keyed {
        table(rows, |base, value| sheet_key(base, key, value));
    }
}

#[test]
fn axis_ids_and_the_tab_order() {
    for which in [ROWS, COLS, DELETED_ROWS, DELETED_COLS] {
        table(
            vec![
                ("a bad id", text("r 1"), text("r_1")),
                ("an empty id", text(""), text("r")),
                ("17 characters", text(&chars(17)), text(&chars(16))),
                ("a number", int(1), text("1")),
                ("an entry", entry("r1", int(1)), text("r9")),
                ("a cell key", text("r1:c1"), text("r9")),
            ],
            |base, value| base.value(which, value),
        );
    }
    table(
        vec![
            ("a bad sheet id", text("s 9"), text("s9")),
            ("17 characters", text(&chars(17)), text(&chars(16))),
            ("a number", int(9), text("9")),
        ],
        |base, value| {
            let mut draft = Draft::new(CLIENT);
            draft.append(&mut base.order.clone(), one(value));
            draft
        },
    );
}

#[test]
fn merges() {
    let base = base();
    let write = |key: &str, value: AnySpec| {
        let mut draft = Draft::new(CLIENT);
        draft.key(base.sheet.merges, key, one(value));
        draft
    };
    for (label, key, value) in [
        ("a key of one id", "r1", text("r2:c2")),
        ("a bad key", "r1:c 1", text("r2:c2")),
        ("a value of one id", "r1:c1", text("r2")),
        ("a number", "r1:c1", int(1)),
        ("a map", "r1:c1", map(&[])),
    ] {
        base.refused(&write(key, value), S, label);
    }
    base.accepted(&write("r1:c1", text("r2:c2")), "a merge");
    base.accepted(&write("r1:c1", text("r1:c1")), "a merge of one cell");
}

#[test]
fn only_the_five_roots_and_their_places() {
    let base = base();
    let draft = |build: &dyn Fn(&mut Draft)| {
        let mut draft = Draft::new(CLIENT);
        build(&mut draft);
        draft
    };
    base.refused(
        &draft(&|d| {
            d.root("extra", one(int(1)));
        }),
        S,
        "an undeclared root",
    );
    base.refused(
        &draft(&|d| {
            d.root_key("extra", "k", one(int(1)));
        }),
        S,
        "an undeclared map",
    );
    base.refused(
        &draft(&|d| {
            d.root_key("order", "k", one(text("s9")));
        }),
        S,
        "a key in order",
    );
    base.refused(
        &draft(&|d| {
            d.root("settings", one(text("en")));
        }),
        S,
        "no key in settings",
    );
    base.refused(
        &draft(&|d| {
            d.root("styles", one(map(&[])));
        }),
        S,
        "no key in styles",
    );
    base.refused(
        &draft(&|d| {
            d.root("names", one(text("=1")));
        }),
        S,
        "no key in names",
    );
    base.refused(
        &draft(&|d| {
            d.child(base.sheet.map, one(text("x")));
        }),
        S,
        "no key in a sheet",
    );
    base.refused(
        &draft(&|d| {
            d.child(base.sheet.merges, one(text("r1:c1")));
        }),
        S,
        "no key in merges",
    );
    let batch = base.sheet.batches[CELLS].parent.unwrap();
    base.refused(
        &draft(&|d| {
            d.key(batch, "k", one(entry("r3:c2", int(1))));
        }),
        S,
        "a key in a batch",
    );
    base.refused(
        &draft(&|d| {
            d.key(base.sheet.nested[CELLS], "k", ARRAY_TYPE);
        }),
        S,
        "a key in a list",
    );
}

#[test]
fn each_place_takes_only_its_kind_of_content() {
    let base = base();
    let kinds: Vec<(&str, ContentSpec)> = vec![
        ("an array type", ARRAY_TYPE),
        ("a map type", MAP_TYPE),
        ("a text type", ContentSpec::TypeOther(2)),
        ("an XML element", ContentSpec::TypeXmlElement("p".into())),
        ("an XML fragment", ContentSpec::TypeOther(4)),
        ("an XML text", ContentSpec::TypeXmlText),
        ("text", ContentSpec::Text("a".into())),
        (
            "a format",
            ContentSpec::Format {
                key: "bold".into(),
                value_json: "true".into(),
            },
        ),
    ];
    for (label, content) in kinds {
        // In a batch of entries.
        let mut draft = Draft::new(CLIENT);
        base.push(&mut draft, CELLS, content.clone());
        base.refused(&draft, S, label);
        // In the tab order.
        let mut draft = Draft::new(CLIENT);
        draft.append(&mut base.order.clone(), content.clone());
        base.refused(&draft, S, label);
        // As a value under a key.
        let mut draft = Draft::new(CLIENT);
        draft.root_key("styles", "st2", content.clone());
        base.refused(&draft, S, label);
        let mut draft = Draft::new(CLIENT);
        draft.key(base.sheet.map, "name", content);
        base.refused(&draft, S, label);
    }
    // Where a list holds batches, a value is not one, and neither is a map.
    for (label, content) in [
        ("a value", one(entry("r3:c2", int(1)))),
        ("a map", MAP_TYPE),
    ] {
        let mut draft = Draft::new(CLIENT);
        draft.append(&mut base.sheet.lists[CELLS].clone(), content);
        base.refused(&draft, S, label);
    }
}

#[test]
fn only_the_two_axes_hold_batches_inside_batches() {
    let base = base();
    for (which, list) in NESTED.into_iter().take(8).enumerate() {
        let mut draft = Draft::new(CLIENT);
        let inner = base.push(&mut draft, which, ARRAY_TYPE);
        if which == ROWS || which == COLS {
            draft.child(inner, one(text("n1")));
            base.accepted(&draft, list);
        } else {
            base.refused(&draft, S, list);
        }
    }
}

#[test]
fn a_new_sheet_has_the_nine_types_of_their_kinds() {
    let base = base();
    for (wrong, name) in NESTED.into_iter().enumerate() {
        let mut draft = Draft::new(CLIENT);
        let sheet = draft.root_key("sheets", "s9", MAP_TYPE);
        for (i, key) in NESTED.into_iter().enumerate() {
            let map = (key == "merges") != (i == wrong);
            draft.key(sheet, key, if map { MAP_TYPE } else { ARRAY_TYPE });
        }
        base.refused(&draft, S, name);
    }
    // A sheet is a map, and nothing else is one.
    for (label, content) in [("an array", ARRAY_TYPE), ("a value", one(map(&[])))] {
        let mut draft = Draft::new(CLIENT);
        draft.root_key("sheets", "s9", content);
        base.refused(&draft, S, label);
    }
    let mut draft = Draft::new(CLIENT);
    add_sheet(&mut draft, &SheetSpec::new("s 9", 1, 1));
    base.refused(&draft, S, "a bad sheet id");
    let mut draft = Draft::new(CLIENT);
    add_sheet(&mut draft, &SheetSpec::new("s9", 1, 1));
    base.accepted(&draft, "a new sheet");
}

#[test]
fn a_map_entry_of_several_values_passes_only_when_all_are_deleted() {
    let base = base();
    let two = || {
        let mut draft = Draft::new(CLIENT);
        draft.root_key("styles", "st2", any(vec![map(&[]), map(&[])]));
        draft
    };
    base.refused(&two(), S, "two live values");
    let mut half = two();
    half.delete((CLIENT, 0), 1);
    base.refused(&half, S, "one of two deleted");
    let mut gone = two();
    gone.delete((CLIENT, 0), 2);
    base.accepted(&gone, "both deleted");
}
