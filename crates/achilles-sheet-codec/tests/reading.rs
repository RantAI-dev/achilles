#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The assembly of a workbook from stored parts: reading rules R1 to R4 and R6 to R9, with the
//! cases the yrs side is held to.

mod support;

use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Area, Axis, CellContent, Pos, Sheet};
use support::*;

fn positions(sheet: &Sheet) -> Vec<(u32, u32)> {
    sheet.cells.keys().map(|at| (at.row, at.col)).collect()
}

fn number(sheet: &Sheet, row: u32, col: u32) -> Option<f64> {
    match sheet.cells.get(&Pos::new(row, col)) {
        Some(CellContent::Number(value)) => Some(*value),
        _ => None,
    }
}

fn axis(ids: &[Axis]) -> Vec<String> {
    ids.iter()
        .map(|axis| format!("{}{}", if axis.live { "" } else { "~" }, axis.id))
        .collect()
}

fn area(top: u32, left: u32, bottom: u32, right: u32) -> Area {
    Area {
        top,
        left,
        bottom,
        right,
    }
}

fn text(sheet: &mut RawSheet, key: &str, value: &str) {
    sheet
        .cells
        .push((key.to_owned(), RawCell::Text(value.to_owned())));
}

#[test]
fn a_repeated_id_reads_once_and_the_last_entry_of_a_key_wins() {
    let mut sheet = grid(0, 1);
    sheet.rows = ["r1", "r2", "r1", "r3", "r2"].map(String::from).to_vec();
    for (key, value) in [("r1:c1", 1), ("r2:c1", 2), ("r1:c1", 3), ("r3:c1", 4)] {
        int(&mut sheet, key, value);
    }
    let sheet = read_one(sheet);
    assert_eq!(axis(&sheet.rows), ["r1", "r2", "r3"]);
    assert_eq!(number(&sheet, 1, 1), Some(3.0));
    assert_eq!(number(&sheet, 2, 1), Some(2.0));
    assert_eq!(number(&sheet, 3, 1), Some(4.0));

    let mut twice = book(vec![grid(1, 1), grid(1, 1)]);
    twice.order.extend(["s1".to_owned(), "s2".to_owned()]);
    let ids: Vec<String> = twice.assemble().sheets.into_iter().map(|s| s.id).collect();
    assert_eq!(ids, ["s1", "s2"]);
}

#[test]
fn the_tabs_are_the_sheets_that_have_both_an_id_and_a_map() {
    let mut parts = book(vec![grid(1, 1), grid(1, 1)]);
    parts.order = vec!["zz".to_owned(), "s1".to_owned()];
    parts.names = [
        ("b", "=2"),
        ("s2/gone", "=3"),
        ("s1/here", "=4"),
        ("A", "=1"),
    ]
    .map(|(key, formula)| (key.to_owned(), formula.to_owned()))
    .into();
    let workbook = parts.assemble();
    assert_eq!(workbook.sheets.len(), 1, "no map for zz, no tab for s2");
    assert_eq!(workbook.sheets[0].id, "s1");
    assert_eq!(workbook.sheets[0].name, "Sheet");
    let names: Vec<(Option<&str>, &str)> = workbook
        .names
        .iter()
        .map(|name| (name.sheet.as_deref(), name.name.as_str()))
        .collect();
    assert_eq!(names, [(None, "A"), (None, "b"), (Some("s1"), "here")]);
}

#[test]
fn only_live_rows_and_columns_are_numbered() {
    let mut sheet = grid(4, 3);
    sheet.deleted_rows = vec!["r2".into(), "zz".into()];
    sheet.deleted_cols = vec!["c1".into()];
    for (key, value) in [
        ("r1:c1", 11),
        ("r2:c2", 22),
        ("r3:c2", 32),
        ("r4:c3", 43),
        ("zz:c2", 1),
        ("r1:zz", 1),
    ] {
        int(&mut sheet, key, value);
    }
    merge(&mut sheet, "r2:c2", "r3:c3");
    sheet.cell_styles = vec![
        ("r2:c2".into(), "st1".into()),
        ("r3:c2".into(), "st1".into()),
    ];
    let mut hidden = size(40.0);
    hidden.hidden = true;
    sheet.row_props = vec![
        ("r2".into(), size(30.0)),
        ("r3".into(), hidden.clone()),
        ("zz".into(), size(50.0)),
    ];
    sheet.col_props = vec![("c1".into(), size(60.0)), ("c3".into(), styled("st1"))];
    let sheet = read_one(sheet);
    assert_eq!(axis(&sheet.rows), ["r1", "~r2", "r3", "r4"]);
    assert_eq!(axis(&sheet.cols), ["~c1", "c2", "c3"]);
    assert_eq!(positions(&sheet), [(2, 1), (3, 2)]);
    assert_eq!(
        sheet.cell_styles.keys().copied().collect::<Vec<_>>(),
        [Pos::new(2, 1)]
    );
    assert_eq!(sheet.row_props.keys().collect::<Vec<_>>(), ["r3"]);
    assert_eq!(sheet.row_props["r3"], hidden);
    assert_eq!(sheet.col_props.keys().collect::<Vec<_>>(), ["c3"]);
    assert_eq!(sheet.merges, Vec::new(), "its first corner is deleted");
}

/// A case of the merge table: its name, the stored merges and the merges read.
type Merges = (&'static str, Vec<(&'static str, &'static str)>, Vec<Area>);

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
        let mut sheet = grid(6, 4);
        sheet.deleted_rows = vec!["r5".into()];
        for (first, last) in merges {
            merge(&mut sheet, first, last);
        }
        assert_eq!(read_one(sheet).merges, expected, "{label}");
    }
}

#[test]
fn a_covered_cell_is_not_in_the_grid_but_keeps_its_style() {
    let mut sheet = grid(2, 2);
    for (key, value) in [("r1:c1", 1), ("r1:c2", 2), ("r2:c2", 4)] {
        int(&mut sheet, key, value);
    }
    merge(&mut sheet, "r1:c1", "r2:c2");
    sheet.cell_styles = vec![("r1:c2".into(), "st1".into())];
    let sheet = read_one(sheet);
    assert_eq!(positions(&sheet), [(1, 1)]);
    assert!(sheet.cell_styles.contains_key(&Pos::new(1, 2)));
}

#[test]
fn merges_cover_at_most_a_million_cells_of_a_sheet() {
    let mut sheet = grid(1_001, 1_001);
    merge(&mut sheet, "r1:c1", "r1000:c999");
    merge(&mut sheet, "r1:c1000", "r1000:c1001");
    merge(&mut sheet, "r1001:c1", "r1001:c1000");
    assert_eq!(
        read_one(sheet).merges,
        [area(1, 1, 1_000, 999), area(1_001, 1, 1_001, 1_000)],
        "999,000, then 2,000 is too many, then 1,000 reaches the limit"
    );
}

#[test]
fn a_style_id_that_is_not_in_the_table_is_no_style() {
    let mut sheet = grid(3, 1);
    sheet.cell_styles = vec![
        ("r1:c1".into(), "st1".into()),
        ("r2:c1".into(), "st1".into()),
        ("r2:c1".into(), "zz".into()),
    ];
    let mut both = size(30.0);
    both.style = Some("zz".into());
    sheet.row_props = vec![
        ("r1".into(), styled("zz")),
        ("r2".into(), both),
        ("r3".into(), Default::default()),
    ];
    let sheet = read_one(sheet);
    assert_eq!(
        sheet.cell_styles.keys().copied().collect::<Vec<_>>(),
        [Pos::new(1, 1)]
    );
    assert_eq!(
        sheet.row_props.keys().collect::<Vec<_>>(),
        ["r2"],
        "empty props are left out"
    );
    assert_eq!(sheet.row_props["r2"], size(30.0));
}

#[test]
fn a_string_is_a_formula_or_literal_text() {
    let mut sheet = grid(1, 4);
    text(&mut sheet, "r1:c1", "=1+1");
    text(&mut sheet, "r1:c2", "'=1");
    text(&mut sheet, "r1:c3", "''x'");
    text(&mut sheet, "r1:c4", "'");
    let cells: Vec<CellContent> = read_one(sheet).cells.into_values().collect();
    assert_eq!(
        cells,
        [
            CellContent::Formula {
                formula: "=1+1".into()
            },
            CellContent::Text("=1".into()),
            CellContent::Text("'x'".into()),
            CellContent::Text(String::new()),
        ]
    );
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
        (
            vec!["A", "a", "A", "a (3)"],
            vec!["A", "a (2)", "A (3)", "a (3) (2)"],
        ),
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
        let sheets = stored
            .iter()
            .map(|name| RawSheet {
                name: Some((*name).to_owned()),
                ..RawSheet::default()
            })
            .collect();
        let names: Vec<String> = read(sheets).sheets.into_iter().map(|s| s.name).collect();
        assert_eq!(names, expected, "{stored:?}");
    }
}

/// The `to` of the array formula anchored at a cell.
fn to(sheet: &Sheet, row: u32, col: u32) -> (u32, u32) {
    match sheet.cells.get(&Pos::new(row, col)) {
        Some(CellContent::Array { to, .. }) => (to.row, to.col),
        other => panic!("no array formula at {row}:{col}: {other:?}"),
    }
}

#[test]
fn an_array_formula_shrinks_or_is_its_anchor_only() {
    // Rows r1 to r6 and columns c1 to c4; r5 is deleted. The array is anchored at r2:c2.
    let read = |last: &str, more: &dyn Fn(&mut RawSheet)| {
        let mut sheet = grid(6, 4);
        sheet.deleted_rows = vec!["r5".into()];
        array(&mut sheet, "r2:c2", last);
        more(&mut sheet);
        to(&read_one(sheet), 2, 2)
    };
    let nothing = |_: &mut RawSheet| {};
    assert_eq!(read("r3:c3", &nothing), (3, 3));
    assert_eq!(read("r5:c3", &nothing), (4, 3), "its end is deleted");
    assert_eq!(read("zz:c3", &nothing), (2, 2), "its end is unknown");
    assert_eq!(read("r1:c3", &nothing), (2, 2), "above the anchor");
    assert_eq!(read("r3:c1", &nothing), (2, 2), "left of the anchor");
    assert_eq!(read("r3:c3", &|s| int(s, "r3:c3", 1)), (2, 2), "crowded");
    assert_eq!(read("r3:c3", &|s| int(s, "r2:c3", 1)), (2, 2), "beside it");
    assert_eq!(read("r3:c3", &|s| int(s, "r4:c3", 1)), (3, 3), "outside");
    assert_eq!(read("r3:c3", &|s| merge(s, "r3:c3", "r4:c4")), (2, 2));
    assert_eq!(read("r3:c3", &|s| merge(s, "r1:c3", "r2:c4")), (2, 2));
    assert_eq!(read("r3:c3", &|s| merge(s, "r1:c4", "r4:c4")), (3, 3));
}

#[test]
fn arrays_are_taken_in_row_major_order() {
    let mut sheet = grid(3, 3);
    array(&mut sheet, "r2:c1", "r3:c2");
    array(&mut sheet, "r1:c2", "r2:c3");
    let sheet = read_one(sheet);
    assert_eq!(to(&sheet, 1, 2), (2, 3), "first in row-major order");
    assert_eq!(to(&sheet, 2, 1), (2, 1), "it overlaps the one taken");
}

#[test]
fn an_array_covers_at_most_ten_thousand_cells() {
    let at = |last: &str| {
        let mut sheet = grid(1, 10_001);
        array(&mut sheet, "r1:c1", last);
        to(&read_one(sheet), 1, 1)
    };
    assert_eq!(at("r1:c10000"), (1, 10_000));
    assert_eq!(at("r1:c10001"), (1, 1));
}

#[test]
fn the_arrays_of_a_workbook_cover_at_most_250_000_cells() {
    // Sheet s1 has 24 arrays of 100 by 100, s2 the 25th, which reaches the limit, and a 26th.
    let blocks = |rows: usize, count: usize| {
        let mut sheet = grid(rows, 100);
        for i in 0..count {
            let row = i * 100 + 1;
            array(
                &mut sheet,
                &format!("r{row}:c1"),
                &format!("r{}:c100", row + 99),
            );
        }
        sheet
    };
    let mut second = blocks(101, 1);
    array(&mut second, "r101:c1", "r101:c2");
    let workbook = read(vec![blocks(2_400, 24), second]);
    assert_eq!(to(&workbook.sheets[0], 2_301, 1), (2_400, 100));
    assert_eq!(to(&workbook.sheets[1], 1, 1), (100, 100), "250,000 exactly");
    assert_eq!(
        to(&workbook.sheets[1], 101, 1),
        (101, 1),
        "one more is too many"
    );
}

#[test]
fn an_array_of_one_cell_counts_and_one_cut_back_to_its_anchor_does_not() {
    // 249,998 cells are taken before row 101, which holds the array in question.
    let last_of = |end: &str| {
        let mut first = grid(2_400, 100);
        for row in (1..2_400).step_by(100) {
            array(
                &mut first,
                &format!("r{row}:c1"),
                &format!("r{}:c100", row + 99),
            );
        }
        let mut second = grid(102, 100);
        array(&mut second, "r1:c1", "r99:c100");
        array(&mut second, "r100:c1", "r100:c98");
        array(&mut second, "r101:c1", end);
        int(&mut second, "r101:c3", 1);
        array(&mut second, "r102:c1", "r102:c2");
        to(&read(vec![first, second]).sheets[1], 102, 1)
    };
    assert_eq!(last_of("r101:c1"), (102, 1), "one cell counts");
    assert_eq!(last_of("r101:c3"), (102, 2), "a blocked array does not");
}

#[test]
fn an_empty_workbook_reads_as_nothing() {
    let workbook = RawWorkbook::default().assemble();
    assert!(workbook.sheets.is_empty() && workbook.names.is_empty());
}
