#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! What the engine answers today where a shared case is known to differ, so that a change of it
//! shows. The cases themselves compare only which cells hold a value there.

mod support;

use achilles_sheet_calc::evaluate;

/// Each such case, with the sheet, the cell and the text of every value.
const TODAY: [(&str, &[&str]); 9] = [
    ("TEXTJOIN leaves empty texts out", &["s1 1:1 a, , b"]),
    ("the day before March 1900", &["s1 1:1 2", "s1 2:1 61"]),
    (
        "an array area longer than its result is filled with #N/A",
        &[
            "s1 1:1 1",
            "s1 1:2 2",
            "s1 2:1 2",
            "s1 2:2 4",
            "s1 3:2 #VALUE!",
        ],
    ),
    ("a name whose row is gone", &["s1 1:1 1", "s1 1:2 #NAME?"]),
    ("a name of a constant", &["s1 1:1 100", "s1 1:2 #NAME?"]),
    (
        "ranges that do not meet",
        &["s1 1:1 1", "s1 1:3 #NAME?", "s1 2:2 2"],
    ),
    (
        "a circular reference",
        &[
            "s1 1:1 #CIRC!",
            "s1 1:2 #CIRC!",
            "s1 1:3 5",
            "s1 2:1 #CIRC!",
        ],
    ),
    (
        "a half rounds away from zero in a format",
        &["s1 1:1 2", "s1 2:1 1,234"],
    ),
    ("an Indonesian locale", &["s1 1:1 1,234.50"]),
];

#[test]
fn the_engine_answers_the_known_cases_as_it_did() {
    let got: Vec<(String, Vec<String>)> = support::cases()
        .into_iter()
        .filter(|case| case.known.is_some())
        .map(|case| {
            let values = evaluate(&case.workbook).unwrap();
            let texts = values.sheets.iter().flat_map(|sheet| {
                sheet
                    .cells
                    .iter()
                    .map(|(at, cell)| format!("{} {}:{} {}", sheet.id, at.row, at.col, cell.text))
            });
            (case.name, texts.collect())
        })
        .collect();
    let want = TODAY.map(|(name, texts)| {
        let texts = texts.iter().map(|text| (*text).to_owned()).collect();
        (name.to_owned(), texts)
    });
    assert_eq!(got, want);
}
