#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1, handler behaviour 11): the reading rules R1 to R4 and R6 to R9, each as a
//! table of stored documents and what `project` makes of them. R5 on references is in the codec's
//! `resolve.rs`. Written before the build; do not edit to make a test pass.

mod support;

use achilles_sheet_codec::{Area, CellContent, Pos, Sheet};
use support::*;

/// The projection of a document with this one sheet.
fn sheet_of(spec: SheetSpec) -> Sheet {
    sheet_with(spec, &[])
}

fn sheet_with(spec: SheetSpec, styles: &[(&str, AnySpec)]) -> Sheet {
    let mut workbook = workbook_of(&build(&[spec], styles).bytes);
    workbook.sheets.remove(0)
}

fn bold() -> [(&'static str, AnySpec); 1] {
    [("st1", map(&[("bold", AnySpec::Bool(true))]))]
}

fn positions(sheet: &Sheet) -> Vec<(u32, u32)> {
    sheet.cells.keys().map(|at| (at.row, at.col)).collect()
}

fn number(sheet: &Sheet, row: u32, col: u32) -> Option<f64> {
    match sheet.cells.get(&Pos::new(row, col)) {
        Some(CellContent::Number(value)) => Some(*value),
        _ => None,
    }
}

fn axis(ids: &[achilles_sheet_codec::Axis]) -> Vec<String> {
    ids.iter()
        .map(|axis| format!("{}{}", if axis.live { "" } else { "~" }, axis.id))
        .collect()
}

#[test]
fn a_repeated_id_reads_once_and_the_last_entry_of_a_key_wins() {
    let mut spec = SheetSpec::new("s1", 0, 1);
    spec.rows = ["r1", "r2", "r1", "r3", "r2"].map(String::from).to_vec();
    // Two entries per batch: the winning entry of r1:c1 is in a later batch than the first.
    spec.batch = 2;
    let spec = spec
        .cell("r1:c1", int(1))
        .cell("r2:c1", int(2))
        .cell("r1:c1", int(3))
        .cell("r3:c1", int(4));
    let sheet = sheet_of(spec);
    assert_eq!(axis(&sheet.rows), ["r1", "r2", "r3"]);
    assert_eq!(number(&sheet, 1, 1), Some(3.0));
    assert_eq!(number(&sheet, 2, 1), Some(2.0));
    assert_eq!(number(&sheet, 3, 1), Some(4.0));

    let one = SheetSpec::new("s1", 1, 1);
    let mut built = build(&[one, SheetSpec::new("s2", 1, 1)], &[]);
    let mut draft = Draft::new(CLIENT);
    draft.append(&mut built.order, any(vec![text("s1"), text("s2")]));
    let mut room = Room::load(&built.bytes);
    room.run(&draft.bytes()).unwrap();
    let ids: Vec<String> = room.project().sheets.into_iter().map(|s| s.id).collect();
    assert_eq!(ids, ["s1", "s2"]);
}

#[test]
fn the_tabs_are_the_sheets_that_have_both_an_id_and_a_map() {
    let mut unnamed = SheetSpec::new("s1", 1, 1);
    unnamed.name = None;
    let mut draft = Draft::new(SERVER);
    let mut order = List::root("order");
    draft.append(&mut order, any(vec![text("zz"), text("s1")]));
    add_sheet(&mut draft, &unnamed);
    add_sheet(&mut draft, &SheetSpec::new("s2", 1, 1));
    let workbook = workbook_of(&draft.bytes());
    assert_eq!(workbook.sheets.len(), 1, "no map for zz, no tab for s2");
    assert_eq!(workbook.sheets[0].id, "s1");
    assert_eq!(workbook.sheets[0].name, "Sheet");
}

#[test]
fn only_live_rows_and_columns_are_numbered() {
    let mut spec = SheetSpec::new("s1", 4, 3)
        .delete_rows(&["r2", "zz"])
        .delete_cols(&["c1"])
        .cell("r1:c1", int(11))
        .cell("r2:c2", int(22))
        .cell("r3:c2", int(32))
        .cell("r4:c3", int(43))
        .cell("zz:c2", int(1))
        .cell("r1:zz", int(1))
        .merge("r2:c2", "r3:c3");
    spec.cell_styles = vec![entry("r2:c2", text("st1")), entry("r3:c2", text("st1"))];
    spec.row_props = vec![
        entry("r2", map(&[("size", int(30))])),
        entry(
            "r3",
            map(&[("size", int(40)), ("hidden", AnySpec::Bool(true))]),
        ),
        entry("zz", map(&[("size", int(50))])),
    ];
    spec.col_props = vec![
        entry("c1", map(&[("size", int(60))])),
        entry("c3", map(&[("style", text("st1"))])),
    ];
    let sheet = sheet_with(spec, &bold());
    assert_eq!(axis(&sheet.rows), ["r1", "~r2", "r3", "r4"]);
    assert_eq!(axis(&sheet.cols), ["~c1", "c2", "c3"]);
    assert_eq!(positions(&sheet), [(2, 1), (3, 2)]);
    assert_eq!(
        sheet.cell_styles.keys().copied().collect::<Vec<_>>(),
        [Pos::new(2, 1)]
    );
    assert_eq!(sheet.row_props.keys().collect::<Vec<_>>(), ["r3"]);
    assert_eq!(sheet.row_props["r3"].size, Some(40.0));
    assert!(sheet.row_props["r3"].hidden);
    assert_eq!(sheet.col_props.keys().collect::<Vec<_>>(), ["c3"]);
    assert_eq!(sheet.merges, Vec::new(), "its first corner is deleted");
}

/// A case of the merge table: its name, the stored merges and the merges read.
type Merges = (&'static str, Vec<(&'static str, &'static str)>, Vec<Area>);

fn area(top: u32, left: u32, bottom: u32, right: u32) -> Area {
    Area {
        top,
        left,
        bottom,
        right,
    }
}

#[test]
fn merges_shrink_drop_and_give_way() {
    // Rows r1 to r6 and columns c1 to c4; r5 is deleted.
    let cases: Vec<Merges> = vec![
        ("plain", vec![("r1:c1", "r2:c2")], vec![area(1, 1, 2, 2)]),
        ("first corner deleted", vec![("r5:c1", "r6:c2")], vec![]),
        ("first corner unknown", vec![("zz:c1", "r6:c2")], vec![]),
        (
            "last corner deleted",
            vec![("r3:c3", "r5:c4")],
            vec![area(3, 3, 4, 4)],
        ),
        ("last corner unknown", vec![("r3:c3", "zz:c4")], vec![]),
        ("last before first", vec![("r4:c1", "r3:c2")], vec![]),
        ("last left of first", vec![("r1:c3", "r2:c2")], vec![]),
        ("one cell", vec![("r1:c1", "r1:c1")], vec![]),
        ("shrunk to one cell", vec![("r4:c1", "r5:c1")], vec![]),
        (
            "overlap: the earlier row wins",
            vec![("r2:c1", "r3:c2"), ("r1:c2", "r2:c3")],
            vec![area(1, 2, 2, 3)],
        ),
        (
            "overlap: then the earlier column wins",
            vec![("r1:c2", "r2:c3"), ("r1:c1", "r2:c2")],
            vec![area(1, 1, 2, 2)],
        ),
        (
            "a dropped merge takes no room",
            vec![("r1:c1", "r2:c2"), ("r2:c2", "r3:c3"), ("r3:c3", "r4:c4")],
            vec![area(1, 1, 2, 2), area(3, 3, 4, 4)],
        ),
        (
            "listed by row, then column",
            vec![("r3:c1", "r3:c2"), ("r1:c3", "r1:c4"), ("r1:c1", "r1:c2")],
            vec![area(1, 1, 1, 2), area(1, 3, 1, 4), area(3, 1, 3, 2)],
        ),
    ];
    for (label, merges, expected) in cases {
        let mut spec = SheetSpec::new("s1", 6, 4).delete_rows(&["r5"]);
        for (first, last) in merges {
            spec = spec.merge(first, last);
        }
        assert_eq!(sheet_of(spec).merges, expected, "{label}");
    }
}

#[test]
fn a_covered_cell_is_not_in_the_grid_but_keeps_its_style() {
    let mut spec = SheetSpec::new("s1", 2, 2)
        .cell("r1:c1", int(1))
        .cell("r1:c2", int(2))
        .cell("r2:c2", int(4))
        .merge("r1:c1", "r2:c2");
    spec.cell_styles = vec![entry("r1:c2", text("st1"))];
    let sheet = sheet_with(spec, &bold());
    assert_eq!(positions(&sheet), [(1, 1)]);
    assert!(sheet.cell_styles.contains_key(&Pos::new(1, 2)));
}

#[test]
fn merges_cover_at_most_a_million_cells_of_a_sheet() {
    let spec = SheetSpec::new("s1", 1_001, 1_001)
        .merge("r1:c1", "r1000:c999")
        .merge("r1:c1000", "r1000:c1001")
        .merge("r1001:c1", "r1001:c1000");
    assert_eq!(
        sheet_of(spec).merges,
        [area(1, 1, 1_000, 999), area(1_001, 1, 1_001, 1_000)],
        "999,000, then 2,000 is too many, then 1,000 reaches the limit"
    );
}

#[test]
fn a_style_id_that_is_not_in_the_table_is_no_style() {
    let mut spec = SheetSpec::new("s1", 3, 1);
    spec.cell_styles = vec![entry("r1:c1", text("st1")), entry("r2:c1", text("zz"))];
    spec.row_props = vec![
        entry("r1", map(&[("style", text("zz"))])),
        entry("r2", map(&[("size", int(30)), ("style", text("zz"))])),
        entry("r3", map(&[])),
    ];
    let sheet = sheet_with(spec, &bold());
    assert_eq!(
        sheet.cell_styles.keys().copied().collect::<Vec<_>>(),
        [Pos::new(1, 1)]
    );
    assert_eq!(
        sheet.row_props.keys().collect::<Vec<_>>(),
        ["r2"],
        "empty props are left out"
    );
    assert_eq!(sheet.row_props["r2"].style, None);
}

#[test]
fn sheet_names_are_made_unique_in_tab_order() {
    let long = "abcdefghij".repeat(4)[..31].to_owned();
    let cut = format!("{} (2)", &long[..27]);
    // 29 letters and one emoji of two units: the suffix takes the whole emoji.
    let smile = format!("{}😀", "a".repeat(29));
    let smile_cut = format!("{} (2)", "a".repeat(27));
    let surrogate = format!("{}😀b", "a".repeat(26));
    let surrogate_cut = format!("{} (2)", "a".repeat(26));
    let cases: Vec<(Vec<&str>, Vec<&str>)> = vec![
        (vec!["Data", "data"], vec!["Data", "data (2)"]),
        (
            vec!["Data", "Data (2)", "data"],
            vec!["Data", "Data (2)", "data (3)"],
        ),
        (vec!["A", "A", "A"], vec!["A", "A (2)", "A (3)"]),
        (vec!["É", "é"], vec!["É", "é (2)"]),
        (vec!["A", "B"], vec!["A", "B"]),
        (vec![&long, &long], vec![&long, &cut]),
        (vec![&smile, &smile], vec![&smile, &smile_cut]),
        (
            vec![&surrogate, &surrogate],
            vec![&surrogate, &surrogate_cut],
        ),
    ];
    for (stored, expected) in cases {
        let sheets: Vec<SheetSpec> = stored
            .iter()
            .enumerate()
            .map(|(i, name)| SheetSpec::new(&format!("s{i}"), 1, 1).named(name))
            .collect();
        let bytes = build(&sheets, &[]).bytes;
        let room = Room::load(&bytes);
        let before = room.snapshot();
        let names: Vec<String> = room.project().sheets.into_iter().map(|s| s.name).collect();
        assert_eq!(names, expected, "{stored:?}");
        assert_eq!(room.snapshot(), before, "{stored:?}: the stored names stay");
    }
}

/// The `to` of the array formula anchored at `anchor`.
fn to(sheet: &Sheet, row: u32, col: u32) -> (u32, u32) {
    match sheet.cells.get(&Pos::new(row, col)) {
        Some(CellContent::Array { to, .. }) => (to.row, to.col),
        other => panic!("no array formula at {row}:{col}: {other:?}"),
    }
}

#[test]
fn an_array_formula_shrinks_or_is_its_anchor_only() {
    // Rows r1 to r6 and columns c1 to c4; r5 is deleted. The array is anchored at r2:c2.
    let base = || SheetSpec::new("s1", 6, 4).delete_rows(&["r5"]);
    let cases: Vec<(&str, SheetSpec, (u32, u32))> = vec![
        ("plain", base().cell("r2:c2", array("=1", "r3:c3")), (3, 3)),
        (
            "its end is deleted",
            base().cell("r2:c2", array("=1", "r5:c3")),
            (4, 3),
        ),
        (
            "its end is unknown",
            base().cell("r2:c2", array("=1", "zz:c3")),
            (2, 2),
        ),
        (
            "above the anchor",
            base().cell("r2:c2", array("=1", "r1:c3")),
            (2, 2),
        ),
        (
            "left of the anchor",
            base().cell("r2:c2", array("=1", "r3:c1")),
            (2, 2),
        ),
        (
            "another cell in its area",
            base()
                .cell("r2:c2", array("=1", "r3:c3"))
                .cell("r3:c3", int(1)),
            (2, 2),
        ),
        (
            "a cell beside its area",
            base()
                .cell("r2:c2", array("=1", "r3:c3"))
                .cell("r4:c3", int(1)),
            (3, 3),
        ),
        (
            "a merge in its area",
            base()
                .cell("r2:c2", array("=1", "r3:c3"))
                .merge("r3:c3", "r4:c4"),
            (2, 2),
        ),
    ];
    for (label, spec, expected) in cases {
        assert_eq!(to(&sheet_of(spec), 2, 2), expected, "{label}");
    }
}

#[test]
fn arrays_are_taken_in_row_major_order() {
    let spec = SheetSpec::new("s1", 3, 3)
        .cell("r2:c1", array("=2", "r3:c2"))
        .cell("r1:c2", array("=1", "r2:c3"));
    let sheet = sheet_of(spec);
    assert_eq!(to(&sheet, 1, 2), (2, 3), "first in row-major order");
    assert_eq!(to(&sheet, 2, 1), (2, 1), "it overlaps the one taken");
}

#[test]
fn an_array_covers_at_most_ten_thousand_cells() {
    let at = |last: &str| {
        let spec = SheetSpec::new("s1", 1, 10_001).cell("r1:c1", array("=1", last));
        to(&sheet_of(spec), 1, 1)
    };
    assert_eq!(at("r1:c10000"), (1, 10_000));
    assert_eq!(at("r1:c10001"), (1, 1));
}

#[test]
fn the_arrays_of_a_workbook_cover_at_most_250_000_cells() {
    // Sheet s1 has 24 arrays of 100 by 100, s2 the 25th, which reaches the limit, and a 26th.
    let block = |spec: SheetSpec, i: usize| {
        let row = i * 100 + 1;
        spec.cell(
            &format!("r{row}:c1"),
            array("=1", &format!("r{}:c100", row + 99)),
        )
    };
    let first = (0..24).fold(SheetSpec::new("s1", 2_400, 100), block);
    let second = (0..1)
        .fold(SheetSpec::new("s2", 101, 100), block)
        .cell("r101:c1", array("=1", "r101:c2"));
    let workbook = workbook_of(&build(&[first, second], &[]).bytes);
    assert_eq!(to(&workbook.sheets[0], 2_301, 1), (2_400, 100));
    assert_eq!(to(&workbook.sheets[1], 1, 1), (100, 100), "250,000 exactly");
    assert_eq!(
        to(&workbook.sheets[1], 101, 1),
        (101, 1),
        "one more is too many"
    );
}
