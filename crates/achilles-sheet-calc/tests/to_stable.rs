#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Acceptance: a formula as typed becomes the stored form. Written before the build; do not edit to
//! make a test pass.

mod support;

use achilles_sheet_calc::{StableError, to_stable};
use achilles_sheet_codec::formula::{FormulaError, check};
use support::{NO_SHEET, book};

/// Each pair is what is typed and what is stored.
fn table(on: usize, cases: &[(&str, &str)]) {
    let workbook = book();
    for (typed, stored) in cases {
        let got = to_stable(typed, &workbook, on);
        assert_eq!(got.as_deref(), Ok(*stored), "{typed} on sheet {on}");
        assert_eq!(check(stored), Ok(()), "{stored}");
    }
}

#[test]
fn cells_and_ranges_keep_their_absolute_marks() {
    table(
        0,
        &[
            ("=1+1", "=1+1"),
            ("=A1", "=`r1,c1`"),
            ("=a1+b2", "=`r1,c1`+`r2,c2`"),
            ("=$A$1+$B2+C$3", "=`$r1,$c1`+`r2,$c2`+`$r3,c3`"),
            ("=SUM(A1:B3)*2", "=SUM(`r1,c1:r3,c2`)*2"),
            ("=SUM($A$1:B$3)", "=SUM(`$r1,$c1:$r3,c2`)"),
            ("=SUM(A1#)", "=SUM(`r1,c1`#)"),
            ("=@A1:A3", "=@`r1,c1:r3,c1`"),
        ],
    );
}

#[test]
fn whole_columns_and_rows_stay_whole() {
    table(
        0,
        &[
            ("=SUM(B:C)", "=SUM(`,c2:,c3`)"),
            ("=SUM($B:C)", "=SUM(`,$c2:,c3`)"),
            ("=SUM(2:3)", "=SUM(`r2,:r3,`)"),
            ("=SUM($2:3)", "=SUM(`$r2,:r3,`)"),
        ],
    );
}

#[test]
fn a_sheet_is_named_by_its_id() {
    table(
        0,
        &[
            ("=Sheet1!A1", "=`s1!r1,c1`"),
            ("=sHEET1!A1", "=`s1!r1,c1`"),
            ("='Sheet1'!A1", "=`s1!r1,c1`"),
            ("='Q1 Data'!B2", "=`s2!x2,y2`"),
            ("='q1 data'!$B$2", "=`s2!$x2,$y2`"),
            ("=SUM('Q1 Data'!A1:B2)", "=SUM(`s2!x1,y1:x2,y2`)"),
            ("=SUM('Q1 Data'!A:A)", "=SUM(`s2!,y1:,y1`)"),
            ("=SUM('Q1 Data'!1:2)", "=SUM(`s2!x1,:x2,`)"),
            ("='O''Brien!'!A2", "=`s3!p2,q1`"),
            ("='Été 😀'!A1", "=`s5!e1,f1`"),
        ],
    );
    table(1, &[("=A1", "=`x1,y1`"), ("=Sheet1!A1", "=`s1!r1,c1`")]);
}

#[test]
fn text_outside_references_is_kept_byte_for_byte() {
    table(
        0,
        &[
            ("= A1 +\n\tB1", "= `r1,c1` +\n\t`r1,c2`"),
            ("=SUM( A1 , B2 )", "=SUM( `r1,c1` , `r2,c2` )"),
            ("=\"é😀\"&A1", "=\"é😀\"&`r1,c1`"),
            ("=\"A1\"&B1", "=\"A1\"&`r1,c2`"),
            ("=\"'Q1 Data'!B2 `x`\"", "=\"'Q1 Data'!B2 `x`\""),
            ("=\"say \"\"A1\"\"\"&B1", "=\"say \"\"A1\"\"\"&`r1,c2`"),
            ("=\"`\"", "=\"`\""),
            (
                "=LOG10(B1)+ATAN2(A1,B1)",
                "=LOG10(`r1,c2`)+ATAN2(`r1,c1`,`r1,c2`)",
            ),
            ("=IF(TRUE,A1,#N/A)", "=IF(TRUE,`r1,c1`,#N/A)"),
            ("={1,2;3,4}", "={1,2;3,4}"),
            ("=SUM(A1", "=SUM(`r1,c1`"),
        ],
    );
}

#[test]
fn a_name_that_looks_like_a_reference_is_one() {
    table(
        0,
        &[
            // TAX is column 13570.
            ("=TAX2026+1", "=`#2026,#13570`+1"),
            // XFE is past the last column, so none of these is a reference.
            ("=XFE1+A1B+Rate_A1+rate", "=XFE1+A1B+Rate_A1+rate"),
            ("=LOG10(1)", "=LOG10(1)"),
        ],
    );
}

#[test]
fn a_sheet_that_does_not_exist_is_a_broken_reference() {
    table(
        0,
        &[
            ("=#REF!", "=#REF!"),
            ("=#REF!+A1", "=#REF!+`r1,c1`"),
            ("=Nope!A1", "=#REF!"),
            ("=SUM('No Sheet'!A1:B2)+A1", "=SUM(#REF!)+`r1,c1`"),
            ("=SUM(Nope!A:A)", "=SUM(#REF!)"),
            ("=Nope!A1&Sheet1!A1", "=#REF!&`s1!r1,c1`"),
        ],
    );
}

#[test]
fn past_the_axis_a_position_is_fixed() {
    table(
        0,
        &[
            ("=E1", "=`r1,#5`"),
            ("=AA1", "=`r1,#27`"),
            ("=A6", "=`#6,c1`"),
            ("=$A$9", "=`$#9,$c1`"),
            ("=SUM(A2:A9)", "=SUM(`r2,c1:#9,c1`)"),
            ("=SUM(F:F)", "=SUM(`,#6:,#6`)"),
            ("=SUM(7:9)", "=SUM(`#7,:#9,`)"),
            ("=A1048576", "=`#1048576,c1`"),
            ("=XFD1", "=`r1,#16384`"),
        ],
    );
}

#[test]
fn a_position_counts_the_live_rows_and_columns() {
    table(
        3,
        &[
            ("=A2", "=`g3,h1`"),
            ("=B1", "=`g1,h3`"),
            ("=SUM(A1:B3)", "=SUM(`g1,h1:g4,h3`)"),
            ("=SUM(A:B)", "=SUM(`,h1:,h3`)"),
            ("=A4", "=`#4,h1`"),
        ],
    );
}

#[test]
fn a_workbook_wide_name_has_no_sheet_of_its_own() {
    for on in [NO_SHEET, usize::MAX] {
        table(
            on,
            &[
                ("=Sheet1!$A$1", "=`s1!$r1,$c1`"),
                ("=A1", "=#REF!"),
                ("=SUM(A1:B2)+1", "=SUM(#REF!)+1"),
                ("=0.11", "=0.11"),
            ],
        );
    }
}

#[test]
fn a_formula_the_lexer_cannot_read_stays_as_typed() {
    table(
        0,
        &[
            ("=1+\"abc", "=1+\"abc"),
            ("=A1+\"abc", "=A1+\"abc"),
            ("=A1+'abc", "=A1+'abc"),
        ],
    );
}

#[test]
fn what_has_no_stored_form_is_refused() {
    let workbook = book();
    let refused = |typed: &str| to_stable(typed, &workbook, 0).unwrap_err();
    // Typed text must not bring its own tokens.
    for typed in ["=`r1,c1`", "=1+`", "=A1`", "=\"a\"&`s2!x1,y1`"] {
        assert_eq!(refused(typed), StableError::Backtick, "{typed}");
    }
    let deep = format!("={}A1{}", "(".repeat(65), ")".repeat(65));
    // 3,600 characters as typed, 9,600 as stored.
    let long = format!("={}", vec!["A1"; 1_200].join("+"));
    // Far over any limit: it is refused without a walk that grows with its square.
    let huge = format!("={}", "#".repeat(1_000_000));
    for (typed, why) in [
        ("", FormulaError::NotAFormula),
        ("A1", FormulaError::NotAFormula),
        ("=A1+\u{1}", FormulaError::ControlCharacter),
        ("=A1)", FormulaError::Unbalanced),
        (deep.as_str(), FormulaError::TooDeep),
        (long.as_str(), FormulaError::TooLong),
        (huge.as_str(), FormulaError::TooLong),
    ] {
        assert_eq!(refused(typed), StableError::Formula(why), "{typed:.40}");
    }
}
