#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    reason = "tests"
)]
//! Acceptance (W4-6 PR 1): what a reference token points at (reading rule R5). Written before the
//! build; do not edit to make a test pass.

use achilles_sheet_codec::formula::tokens;
use achilles_sheet_codec::limits::{MAX_REF_COL, MAX_REF_ROW};
use achilles_sheet_codec::{Area, Axis, Pos, Resolved, Sheet, Workbook};

/// `~id` is a deleted one.
fn axis(ids: &str) -> Vec<Axis> {
    ids.split_whitespace()
        .map(|id| Axis {
            id: id.trim_start_matches('~').to_owned(),
            live: !id.starts_with('~'),
        })
        .collect()
}

fn sheet(id: &str, rows: &str, cols: &str) -> Sheet {
    Sheet {
        id: id.to_owned(),
        name: id.to_owned(),
        rows: axis(rows),
        cols: axis(cols),
        ..Sheet::default()
    }
}

/// On `s1` the live rows are r1, r3 and r4: numbers 1 to 3.
fn workbook() -> Workbook {
    Workbook {
        sheets: vec![
            sheet("s1", "r1 ~r2 r3 r4 ~r5", "c1 c2 c3"),
            sheet("s2", "r1 r2 r3", "c1 ~c2 c3 c4"),
            sheet("s3", "", ""),
        ],
        ..Workbook::default()
    }
}

fn resolve(on: usize, body: &str) -> Resolved {
    let found = tokens(&format!("=`{body}`")).unwrap();
    workbook().resolve(on, found.first().unwrap())
}

fn cell(sheet: usize, row: u32, col: u32) -> Resolved {
    Resolved::Cell {
        sheet,
        at: Pos::new(row, col),
    }
}

fn area(sheet: usize, top: u32, left: u32, bottom: u32, right: u32) -> Resolved {
    Resolved::Area {
        sheet,
        area: Area {
            top,
            left,
            bottom,
            right,
        },
    }
}

fn table(on: usize, cases: &[(&str, Resolved)]) {
    for (body, expected) in cases {
        assert_eq!(resolve(on, body), *expected, "{body} on sheet {on}");
    }
}

#[test]
fn a_cell_is_the_live_number_of_its_ids() {
    table(
        0,
        &[
            ("r1,c1", cell(0, 1, 1)),
            ("$r3,$c2", cell(0, 2, 2)),
            ("r4,c3", cell(0, 3, 3)),
            ("r2,c1", Resolved::Ref),
            ("r5,c1", Resolved::Ref),
            ("r9,c1", Resolved::Ref),
            ("r1,c9", Resolved::Ref),
        ],
    );
    table(1, &[("r1,c3", cell(1, 1, 2)), ("r1,c2", Resolved::Ref)]);
}

#[test]
fn a_position_counts_live_ids_and_goes_on_past_the_list() {
    table(
        0,
        &[
            ("#1,#1", cell(0, 1, 1)),
            ("#2,c1", cell(0, 2, 1)),
            ("#3,c1", cell(0, 3, 1)),
            ("#4,c1", cell(0, 4, 1)),
            ("#100,#50", cell(0, 100, 50)),
            ("#1048576,#16384", cell(0, 1_048_576, 16_384)),
        ],
    );
    table(2, &[("#3,#3", cell(2, 3, 3)), ("r1,c1", Resolved::Ref)]);
}

#[test]
fn the_ends_of_a_range_move_inwards_past_deleted_ids() {
    table(
        0,
        &[
            ("r1,c1:r4,c3", area(0, 1, 1, 3, 3)),
            ("r4,c3:r1,c1", area(0, 1, 1, 3, 3)),
            ("r1,c3:r4,c1", area(0, 1, 1, 3, 3)),
            ("r2,c1:r4,c1", area(0, 2, 1, 3, 1)),
            ("r1,c1:r2,c1", area(0, 1, 1, 1, 1)),
            ("r2,c1:r2,c1", Resolved::Ref),
            ("r5,c1:r5,c1", Resolved::Ref),
            ("r1,c1:r5,c1", area(0, 1, 1, 3, 1)),
            ("r5,c1:#8,c1", area(0, 4, 1, 8, 1)),
            ("#4,c1:#6,c1", area(0, 4, 1, 6, 1)),
            ("#2,c1:r2,c1", area(0, 2, 1, 2, 1)),
            ("r4,#1:#1,c3", area(0, 1, 1, 3, 3)),
            ("r1,c1:r9,c1", Resolved::Ref),
            ("r9,c1:r4,c1", Resolved::Ref),
            ("r1,c1:r4,c9", Resolved::Ref),
        ],
    );
}

#[test]
fn whole_columns_and_rows_span_the_other_axis() {
    table(
        0,
        &[
            (",c1:,c3", area(0, 1, 1, MAX_REF_ROW, 3)),
            (",c3:,c2", area(0, 1, 2, MAX_REF_ROW, 3)),
            ("r3,:r4,", area(0, 2, 1, 3, MAX_REF_COL)),
            ("$r4,:$r1,", area(0, 1, 1, 3, MAX_REF_COL)),
            ("r2,:r2,", Resolved::Ref),
            (",c9:,c9", Resolved::Ref),
        ],
    );
    table(
        1,
        &[
            (",c2:,c2", Resolved::Ref),
            (",c2:,c4", area(1, 1, 2, MAX_REF_ROW, 3)),
        ],
    );
}

#[test]
fn a_token_without_a_sheet_is_on_the_formulas_own_sheet() {
    table(
        0,
        &[("s2!r1,c1", cell(1, 1, 1)), ("s9!r1,c1", Resolved::Ref)],
    );
    table(1, &[("s1!r3,c1", cell(0, 2, 1)), ("r3,c1", cell(1, 3, 1))]);
    // A workbook-wide name has no sheet of its own.
    for past in [3, 99, usize::MAX] {
        table(
            past,
            &[("r1,c1", Resolved::Ref), ("s1!r1,c1", cell(0, 1, 1))],
        );
    }
}
