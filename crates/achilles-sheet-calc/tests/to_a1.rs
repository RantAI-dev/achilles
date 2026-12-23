#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance: a stored formula as A1 text. Written before the build; do not edit to make a test
//! pass.

mod support;

use achilles_sheet_calc::{to_a1, to_stable};
use achilles_sheet_codec::Workbook;
use support::{NO_SHEET, book, raw_book, raw_sheet};

fn shown(workbook: &Workbook, stored: &str, on: usize) -> String {
    to_a1(stored, &workbook.resolver(), on)
}

/// Each pair is what is stored and what shows.
fn table(on: usize, cases: &[(&str, &str)]) {
    let workbook = book();
    for (stored, a1) in cases {
        assert_eq!(shown(&workbook, stored, on), *a1, "{stored} on sheet {on}");
    }
}

#[test]
fn every_shape_of_token_has_its_a1_form() {
    table(
        0,
        &[
            ("=1+1", "=1+1"),
            ("=`r1,c1`", "=A1"),
            ("=`$r1,$c1`+`r2,$c2`+`$r3,c3`", "=$A$1+$B2+C$3"),
            ("=SUM(`r1,c1:r3,c2`)", "=SUM(A1:B3)"),
            ("=SUM(`,c2:,c3`)", "=SUM(B:C)"),
            ("=SUM(`,$c2:,c3`)", "=SUM($B:C)"),
            ("=SUM(`r2,:r3,`)", "=SUM(2:3)"),
            ("=SUM(`$r2,:r3,`)", "=SUM($2:3)"),
            ("=SUM(`r1,c1`#)", "=SUM(A1#)"),
            ("=\"`r1,c1`\"&`r1,c1`", "=\"`r1,c1`\"&A1"),
            ("=\"é😀\"&`r1,c1`", "=\"é😀\"&A1"),
        ],
    );
}

#[test]
fn a_sheet_shows_by_its_name_quoted_where_it_must_be() {
    table(
        0,
        &[
            ("=`s1!r1,c1`", "=Sheet1!A1"),
            ("=`s2!x2,y2`", "='Q1 Data'!B2"),
            ("=SUM(`s2!x1,y1:x2,y2`)", "=SUM('Q1 Data'!A1:B2)"),
            ("=SUM(`s2!,y1:,y1`)", "=SUM('Q1 Data'!A:A)"),
            ("=`s3!p2,q1`", "='O''Brien!'!A2"),
            ("=`s4!g1,h1`", "=Gone!A1"),
            ("=`s5!e1,f1`", "='Été 😀'!A1"),
        ],
    );
    table(1, &[("=`x1,y1`", "=A1"), ("=`s1!r1,c1`", "=Sheet1!A1")]);
    table(
        NO_SHEET,
        &[("=`s1!$r1,$c1`", "=Sheet1!$A$1"), ("=`r1,c1`", "=#REF!")],
    );
}

#[test]
fn a_reference_to_nothing_shows_as_broken() {
    table(
        0,
        &[
            ("=#REF!", "=#REF!"),
            ("=`s9!r1,c1`", "=#REF!"),
            ("=SUM(`s9!,c1:,c1`)", "=SUM(#REF!)"),
            ("=`zz,c1`", "=#REF!"),
            ("=`x1,y1`", "=#REF!"),
            ("=SUM(`r1,c1:zz,c1`)", "=SUM(#REF!)"),
            ("=`r1,c1`+`zz,c1`", "=A1+#REF!"),
            ("=`s4!g2,h1`", "=#REF!"),
        ],
    );
}

#[test]
fn deleted_rows_and_columns_move_what_shows() {
    table(
        3,
        &[
            ("=`g1,h1`", "=A1"),
            ("=`g3,h3`", "=B2"),
            ("=`g2,h1`", "=#REF!"),
            ("=`g1,h2`", "=#REF!"),
            ("=SUM(`g1,h1:g4,h1`)", "=SUM(A1:A3)"),
            ("=SUM(`g1,h1:g2,h1`)", "=SUM(A1:A1)"),
            ("=SUM(`g2,h1:g4,h1`)", "=SUM(A2:A3)"),
            ("=SUM(`g2,h1:g2,h1`)", "=SUM(#REF!)"),
            ("=SUM(`g1,h1:g1,h2`)", "=SUM(A1:A1)"),
            ("=SUM(`,h1:,h2`)", "=SUM(A:A)"),
            ("=SUM(`,h2:,h2`)", "=SUM(#REF!)"),
            ("=SUM(`g1,:g2,`)", "=SUM(1:1)"),
            ("=SUM(`g2,:g2,`)", "=SUM(#REF!)"),
            ("=`#2,h1`", "=A2"),
            ("=`#9,#9`", "=I9"),
        ],
    );
}

#[test]
fn an_absolute_mark_follows_its_row_when_the_ends_change_places() {
    let workbook = raw_book(vec![raw_sheet("Sheet1", "r3 r2 r1", "c1")]).assemble();
    assert_eq!(shown(&workbook, "=SUM(`$r1,c1:r3,c1`)", 0), "=SUM(A1:A$3)");
}

#[test]
fn a_reference_outside_a_token_never_shows_as_that_cell() {
    let workbook = book();
    for (stored, bare) in [
        ("=A1", "A1"),
        ("=A1+1", "A1"),
        ("=IFERROR(A1,7)", "A1"),
        ("=$D$4", "$D$4"),
        ("=SUM(B2:C3)", "B2"),
        ("=SUM(C:C)", "C:C"),
        ("=Sheet1!B2", "B2"),
        ("='Q1 Data'!B2", "B2"),
        ("=`r1,c1`+B2", "B2"),
    ] {
        let a1 = shown(&workbook, stored, 0);
        assert!(a1.contains("#REF!"), "{stored} shows {a1}");
        assert!(!a1.contains(bare), "{stored} shows {a1}");
    }
    for unchanged in ["=\"A1\"", "=Rates+1", "=TRUE", "=LOG10(10)"] {
        assert_eq!(shown(&workbook, unchanged, 0), unchanged);
    }
}

#[test]
fn what_was_typed_shows_again() {
    let workbook = book();
    for typed in [
        "=A1",
        "=$A$1+$B2+C$3",
        "=SUM(A1:B3)*2",
        "=SUM(B:C)+SUM($2:3)",
        "=Sheet1!A1",
        "='Q1 Data'!B2+SUM('Q1 Data'!A:A)",
        "='O''Brien!'!A2",
        "='Été 😀'!A1",
        "= A1 +\n\tB1",
        "=E1+A9+SUM(F:F)+XFD1048576",
        "=SUM(A1#)",
        "=A1&\"Nope!A1\"",
    ] {
        let stored = to_stable(typed, &workbook, 0).unwrap();
        assert_eq!(shown(&workbook, &stored, 0), typed, "stored as {stored}");
    }
    // IronCalc's spelling.
    for (typed, spelled) in [("=a1+b$2", "=A1+B$2"), ("='sheet1'!a1:B2", "=Sheet1!A1:B2")] {
        let stored = to_stable(typed, &workbook, 0).unwrap();
        assert_eq!(shown(&workbook, &stored, 0), spelled, "stored as {stored}");
    }
}

#[test]
fn an_inserted_row_or_column_moves_what_shows_and_not_what_is_stored() {
    let read = |rows, cols| raw_book(vec![raw_sheet("Sheet1", rows, cols)]).assemble();
    let stored = "=SUM(`r1,c1:r3,c1`)+`r3,c1`";
    let before = read("r1 r2 r3", "c1 c2");
    assert_eq!(shown(&before, stored, 0), "=SUM(A1:A3)+A3");

    let after = read("r1 n1 r2 r3", "n2 c1 c2");
    assert_eq!(shown(&after, stored, 0), "=SUM(B1:B4)+B4");
    assert_eq!(
        to_stable("=SUM(B1:B4)+B4", &after, 0).as_deref(),
        Ok(stored)
    );

    let below = read("r1 r2 r3 n1", "c1 c2");
    assert_eq!(shown(&below, stored, 0), "=SUM(A1:A3)+A3");
}
