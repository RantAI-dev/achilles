//! [`evaluate_here`]: the same values on the calling thread, within a bound of its own.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]

use std::thread;

use achilles_sheet_codec::raw::{RawCell, RawSheet, RawWorkbook};
use achilles_sheet_codec::{Pos, Workbook};

use crate::{HERE_MAX_NESTING, Value, Values, evaluate, evaluate_here};

/// One sheet `s1` of `rows` by `cols`, ids `r1..` and `c1..`, with these formulas.
fn book(rows: u32, cols: u32, cells: &[(u32, u32, String)]) -> Workbook {
    let ids = |prefix: &str, count| (1..=count).map(|n| format!("{prefix}{n}")).collect();
    let sheet = RawSheet {
        name: Some("Sheet1".to_owned()),
        rows: ids("r", rows),
        cols: ids("c", cols),
        cells: cells
            .iter()
            .map(|(row, col, text)| (format!("r{row}:c{col}"), RawCell::Text(text.clone())))
            .collect(),
        ..RawSheet::default()
    };
    RawWorkbook {
        order: vec!["s1".to_owned()],
        sheets: [("s1".to_owned(), sheet)].into(),
        ..RawWorkbook::default()
    }
    .assemble()
}

/// The frames of a debug build are far larger than those of the browser's build, which the bound
/// is measured in.
fn here(workbook: &Workbook, careful: bool) -> Values {
    thread::scope(|scope| {
        thread::Builder::new()
            .stack_size(64 << 20)
            .spawn_scoped(scope, || evaluate_here(workbook, careful).unwrap())
            .unwrap()
            .join()
            .unwrap()
    })
}

fn value(values: &Values, row: u32, col: u32) -> Value {
    values.sheets[0].cells[&Pos::new(row, col)].value.clone()
}

fn error(code: &str) -> Value {
    Value::Error {
        error: code.to_owned(),
    }
}

fn nested(operators: usize) -> Vec<String> {
    vec![
        format!("={}1", "1+".repeat(operators)),
        format!("={}1", "-".repeat(operators)),
        format!("=1{}", "%".repeat(operators)),
        format!("={}1", "1&".repeat(operators)),
        format!("={}1", "1=".repeat(operators)),
        format!("=SUM(1,{}1)", "1+".repeat(operators - 1)),
        format!(
            "=ABS({}ABS({}1))",
            "1+".repeat(operators / 2),
            "1+".repeat(operators - operators / 2 - 2)
        ),
    ]
}

#[test]
fn it_gives_the_values_of_evaluate() {
    let workbook = book(
        3,
        3,
        &[
            (1, 1, "7".to_owned()),
            (1, 2, "=`r1,c1`*6".to_owned()),
            (2, 1, "=SUM(`r1,c1:r1,c2`)".to_owned()),
            (2, 2, "=1/0".to_owned()),
            (3, 1, "=SEQUENCE(1,3)".to_owned()),
        ],
    );
    assert_eq!(here(&workbook, false), evaluate(&workbook).unwrap());
}

#[test]
fn careful_refuses_the_functions_known_to_panic() {
    let workbook = book(
        1,
        2,
        &[
            (1, 1, "=DATE(2026,1,1)".to_owned()),
            (1, 2, "=1+1".to_owned()),
        ],
    );
    let careful = here(&workbook, true);
    assert_eq!(value(&careful, 1, 1), error("#NUM!"));
    assert_eq!(value(&careful, 1, 2), Value::Number(2.0));
    assert!(matches!(
        value(&here(&workbook, false), 1, 1),
        Value::Number(_)
    ));
}

#[test]
fn a_formula_up_to_the_nesting_bound_is_calculated() {
    for formula in nested(HERE_MAX_NESTING) {
        let workbook = book(1, 2, &[(1, 1, formula.clone())]);
        let found = value(&here(&workbook, false), 1, 1);
        assert!(found != error("#NAME?"), "{}: {found:?}", &formula[..12]);
    }
}

#[test]
fn a_formula_past_the_nesting_bound_is_an_error_in_its_cell_only() {
    for formula in nested(HERE_MAX_NESTING + 1) {
        let workbook = book(1, 2, &[(1, 1, formula.clone()), (1, 2, "=2*3".to_owned())]);
        let values = here(&workbook, false);
        assert_eq!(value(&values, 1, 1), error("#NAME?"), "{}", &formula[..12]);
        assert_eq!(value(&values, 1, 2), Value::Number(6.0));
    }
}

#[test]
fn a_wide_formula_is_not_a_nested_one() {
    let arguments = vec!["1+1"; 1_500].join(",");
    let workbook = book(1, 1, &[(1, 1, format!("=SUM({arguments})"))]);
    assert_eq!(value(&here(&workbook, false), 1, 1), Value::Number(3_000.0));
}

#[test]
fn a_long_chain_between_cells_is_calculated_on_the_calling_thread() {
    // Each cell reads the one below it, so the first one calculated reaches to the end.
    let rows = 3_000;
    let cells: Vec<_> = (1..=rows)
        .map(|row| match row {
            n if n == rows => (n, 1, "1".to_owned()),
            n => (n, 1, format!("=`r{},c1`+1", n + 1)),
        })
        .collect();
    let workbook = book(rows, 1, &cells);
    assert_eq!(value(&here(&workbook, false), 1, 1), Value::Number(3_000.0));
}

#[test]
fn evaluate_keeps_the_longest_formulas() {
    let workbook = book(1, 1, &[(1, 1, format!("={}1", "1+".repeat(4_095)))]);
    assert_eq!(
        value(&evaluate(&workbook).unwrap(), 1, 1),
        Value::Number(4_096.0)
    );
}

#[test]
fn a_weighted_sum_is_as_deep_as_the_sum() {
    let terms = vec!["`r1,c1`*`r1,c2`"; HERE_MAX_NESTING].join("+");
    let workbook = book(
        2,
        2,
        &[
            (1, 1, "=2".to_owned()),
            (1, 2, "=3".to_owned()),
            (2, 1, format!("={terms}")),
        ],
    );
    let sum = f64::from(u32::try_from(HERE_MAX_NESTING).unwrap()) * 6.0;
    assert_eq!(value(&here(&workbook, false), 2, 1), Value::Number(sum));
}
