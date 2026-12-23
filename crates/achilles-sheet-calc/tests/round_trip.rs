#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance: every formula of the shared cases goes to A1 and back. Written before the build; do
//! not edit to make a test pass.

mod support;

use achilles_sheet_calc::{to_a1, to_stable};
use achilles_sheet_codec::formula::{At, Coord, Reference, Token, tokens};
use achilles_sheet_codec::{CellContent, Workbook};

/// Whether every end of the token is a live id of its sheet.
fn names_live_ids(workbook: &Workbook, on: usize, token: &Token) -> bool {
    let sheet = match &token.sheet {
        Some(id) => workbook.sheets.iter().find(|sheet| sheet.id == *id),
        None => workbook.sheets.get(on),
    };
    let Some(sheet) = sheet else {
        return false;
    };
    let (rows, cols): (Vec<&Coord>, Vec<&Coord>) = match &token.reference {
        Reference::Cell(one) => (vec![&one.row], vec![&one.col]),
        Reference::Range(a, b) => (vec![&a.row, &b.row], vec![&a.col, &b.col]),
        Reference::Columns(a, b) => (Vec::new(), vec![a, b]),
        Reference::Rows(a, b) => (vec![a, b], Vec::new()),
    };
    let live = |coords: Vec<&Coord>, axis: &[achilles_sheet_codec::Axis]| {
        coords.iter().all(|coord| match &coord.at {
            At::Id(id) => axis.iter().any(|one| one.live && one.id == *id),
            At::Index(_) => false,
        })
    };
    live(rows, &sheet.rows) && live(cols, &sheet.cols)
}

/// The formulas of a workbook, each with the index of its sheet.
fn formulas(workbook: &Workbook) -> Vec<(usize, &str)> {
    let cells = workbook.sheets.iter().enumerate().flat_map(|(on, sheet)| {
        sheet.cells.values().filter_map(move |cell| match cell {
            CellContent::Formula { formula } | CellContent::Array { formula, .. } => {
                Some((on, formula.as_str()))
            }
            _ => None,
        })
    });
    let names = workbook.names.iter().map(|name| {
        let on = workbook
            .sheets
            .iter()
            .position(|sheet| Some(&sheet.id) == name.sheet.as_ref())
            .unwrap_or(workbook.sheets.len());
        (on, name.formula.as_str())
    });
    cells.chain(names).collect()
}

#[test]
fn a_formula_shows_the_same_after_it_is_typed_again() {
    for case in support::cases() {
        let workbook = &case.workbook;
        let resolver = workbook.resolver();
        for (on, stored) in formulas(workbook) {
            let a1 = to_a1(stored, &resolver, on);
            let again = to_stable(&a1, workbook, on)
                .unwrap_or_else(|e| panic!("{}: {stored} shows {a1}: {e}", case.name));
            assert_eq!(to_a1(&again, &resolver, on), a1, "{}: {stored}", case.name);
            // Where every reference still points at what it named, the ids come back too.
            let whole = !a1.contains("#REF!")
                && tokens(stored)
                    .unwrap()
                    .iter()
                    .all(|token| names_live_ids(workbook, on, token));
            if whole {
                assert_eq!(again, stored, "{}: shown as {a1}", case.name);
            }
        }
    }
}
