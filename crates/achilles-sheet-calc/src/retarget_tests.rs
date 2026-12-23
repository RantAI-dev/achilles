//! [`retarget`]: a typed formula follows its cells into a new structure.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]

use achilles_sheet_codec::Workbook;
use achilles_sheet_codec::raw::{RawSheet, RawWorkbook};

use crate::{readable_formula, retarget};

/// A sheet of these ids. A `~id` is a deleted one.
fn sheet(name: &str, rows: &str, cols: &str) -> RawSheet {
    let split = |ids: &str| {
        let all: Vec<String> = ids
            .split(' ')
            .map(|id| id.trim_start_matches('~').to_owned())
            .collect();
        let deleted = ids
            .split(' ')
            .filter_map(|id| id.strip_prefix('~').map(str::to_owned))
            .collect();
        (all, deleted)
    };
    let ((rows, deleted_rows), (cols, deleted_cols)) = (split(rows), split(cols));
    RawSheet {
        name: Some(name.to_owned()),
        rows,
        cols,
        deleted_rows,
        deleted_cols,
        ..RawSheet::default()
    }
}

fn book(sheets: Vec<(&str, RawSheet)>) -> Workbook {
    RawWorkbook {
        order: sheets.iter().map(|(id, _)| (*id).to_owned()).collect(),
        sheets: sheets
            .into_iter()
            .map(|(id, sheet)| (id.to_owned(), sheet))
            .collect(),
        ..RawWorkbook::default()
    }
    .assemble()
}

const ROWS: &str = "r1 r2 r3 r4";
const COLS: &str = "c1 c2 c3";

fn before() -> Workbook {
    book(vec![
        ("s1", sheet("Sheet1", ROWS, COLS)),
        ("s2", sheet("Data", ROWS, COLS)),
    ])
}

/// `text` typed on `s1`, from [`before`] to `after`.
fn moved(text: &str, after: &Workbook) -> String {
    retarget(text, 0, "s1", &before(), after).0
}

#[test]
fn a_reference_follows_an_insert() {
    let after = book(vec![
        ("s1", sheet("Sheet1", "r0 r1 r2 r3 r4", "c0 c1 c2 c3")),
        ("s2", sheet("Data", ROWS, COLS)),
    ]);
    assert_eq!(moved("=A1+$B$2+C$3", &after), "=B2+$C$3+D$4");
    assert_eq!(
        moved("=SUM(A1:B2)+SUM(A:A)+SUM(2:3)", &after),
        "=SUM(B2:C3)+SUM(B:B)+SUM(3:4)"
    );
    // Another sheet did not change.
    assert_eq!(moved("=Data!A1", &after), "=Data!A1");
}

#[test]
fn a_reference_that_did_not_move_stays_as_typed() {
    for text in [
        "=a1 + 'sheet1'!b2",
        "= sum( a1 : b2 )",
        "=data!$a$1&\"A1\"",
        "=Z99+Nowhere!A1",
    ] {
        assert_eq!(moved(text, &before()), text);
    }
}

#[test]
fn a_reference_takes_the_new_name_of_its_sheet() {
    let after = book(vec![
        ("s1", sheet("Sheet1", ROWS, COLS)),
        ("s2", sheet("Q1 plan", ROWS, COLS)),
    ]);
    assert_eq!(moved("=data!A1+A1", &after), "='Q1 plan'!A1+A1");
}

#[test]
fn a_reference_whose_cells_are_gone_is_an_error() {
    let after = book(vec![("s1", sheet("Sheet1", "r1 ~r2 r3 r4", "c1 ~c2 c3"))]);
    assert_eq!(moved("=A2+B1+Data!A1", &after), "=#REF!+#REF!+#REF!");
    // A range keeps what is left of it.
    assert_eq!(moved("=SUM(A1:C3)", &after), "=SUM(A1:B2)");
    assert_eq!(moved("=SUM(A2:A2)", &after), "=SUM(#REF!)");
}

#[test]
fn a_signed_formula_has_no_equals_sign_yet() {
    let after = book(vec![("s1", sheet("Sheet1", "r0 r1 r2 r3 r4", COLS))]);
    assert_eq!(moved("+A1-B$2", &after), "+A2-B$3");
    assert_eq!(moved("-SUM(A1:B2)", &after), "-SUM(A2:B3)");
}

#[test]
fn text_the_lexer_does_not_read_stays() {
    let after = book(vec![("s1", sheet("Sheet1", "r0 r1 r2 r3 r4", COLS))]);
    for text in ["'=A1", "", "=Table[A1]+A1"] {
        assert_eq!(moved(text, &after), text);
    }
}

#[test]
fn an_unfinished_formula_keeps_what_cannot_be_read() {
    let after = book(vec![("s1", sheet("Sheet1", "r0 r1 r2 r3 r4", COLS))]);
    assert_eq!(moved("=SUM(A1,", &after), "=SUM(A2,");
    assert_eq!(moved("=A1+\"B1", &after), "=A2+\"B1");
    assert_eq!(moved("=A1+'She", &after), "=A2+'She");
    assert_eq!(moved("=A1+A", &after), "=A2+A");
}

#[test]
fn every_cut_of_a_formula_is_taken() {
    let after = book(vec![
        ("s1", sheet("Sheet1", "r0 r1 r2 r3 r4", "c0 c1 c2 c3")),
        ("s2", sheet("Été 😀", ROWS, COLS)),
    ]);
    let full = "=SUM($A$1:B2,Data!C3, 'Sheet1'!A:B)&\"é 😀 A1\"+1:2+#REF!+tax*1.5e+3";
    for end in full.char_indices().map(|(at, _)| at).chain([full.len()]) {
        let cut = &full[..end];
        for caret in cut.char_indices().map(|(at, _)| at).chain([cut.len()]) {
            let (text, to) = retarget(cut, caret, "s1", &before(), &after);
            assert!(text.is_char_boundary(to), "{cut:?} {caret}: {text:?} {to}");
        }
    }
    assert_eq!(
        moved(full, &after),
        "=SUM($B$2:C3,'Été 😀'!C3, Sheet1!B:C)&\"é 😀 A1\"+2:3+#REF!+tax*1.5e+3"
    );
}

#[test]
fn the_caret_stays_with_its_text() {
    let after = book(vec![("s1", sheet("Sheet1", "r1 r2 r3 r4", "c0 c1 c2 c3"))]);
    let mut rows: Vec<String> = (0..12).map(|n| format!("x{n}")).collect();
    rows.extend(ROWS.split(' ').map(str::to_owned));
    let far = book(vec![("s1", sheet("Sheet1", &rows.join(" "), COLS))]);
    // `=A1+A1` becomes `=A13+A13`: the caret before, inside, after a reference and at the end.
    let at = |caret| retarget("=A1+A1", caret, "s1", &before(), &far);
    for (caret, want) in [(0, 0), (1, 1), (2, 4), (3, 4), (4, 5), (5, 8), (6, 8)] {
        assert_eq!(at(caret), ("=A13+A13".to_owned(), want), "{caret}");
    }
    // In a reference that stays, the caret stays.
    assert_eq!(retarget("=AA9+A1", 2, "s1", &before(), &after).1, 2);
    // Past the end is the end.
    assert_eq!(at(99).1, 8);
}

#[test]
fn an_open_string_or_name_is_not_read() {
    for formula in ["=A1+\"open", "=A1+'open", "=A1 ~ 2", "=Table[A1]"] {
        assert!(!readable_formula(formula), "{formula}");
    }
    for formula in ["=A1+\"shut\"", "=SUM(A1,", "=1+", "='Data'!A1", "=#REF!"] {
        assert!(readable_formula(formula), "{formula}");
    }
}
