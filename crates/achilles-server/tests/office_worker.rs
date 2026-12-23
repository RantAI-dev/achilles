#![cfg(target_os = "linux")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! CSV through the office child, out of a sheet and into one: the runner, the real binary and its
//! limits.

// The document writer of the sheet handler's tests.
#[path = "../../achilles-sheets/tests/support/mod.rs"]
mod support;

use std::time::{Duration, Instant};

use achilles_office::{ChildLimits, ImportPayload, OfficeError, OfficeWorker};
use achilles_sheet_files::{EXPORT_CSV, EXPORT_CSV_LIMITS, IMPORT_SHEET, IMPORT_SHEET_LIMITS};
use support::*;

const BIN: &str = env!("CARGO_BIN_EXE_achilles-server");

async fn child(
    task: &str,
    args: &[&str],
    input: Vec<u8>,
    limits: ChildLimits,
) -> Result<String, OfficeError> {
    OfficeWorker::with_program(BIN)
        .run((), task, args, input, limits)
        .await
        .map(|output| String::from_utf8(output).unwrap())
}

async fn export(state: Vec<u8>) -> Result<String, OfficeError> {
    child(EXPORT_CSV, &["s1"], state, EXPORT_CSV_LIMITS).await
}

/// The bytes the state route returns for a document of these sheets.
fn state(sheets: &[SheetSpec]) -> Vec<u8> {
    state_of(&loaded(&build(sheets, &[]).bytes))
}

/// A sheet `s1` of `rows` rows and 3 columns with these cells.
fn sheet(rows: usize, cells: &[(&str, &str)]) -> Vec<u8> {
    let spec = cells
        .iter()
        .fold(SheetSpec::new("s1", rows, 3), |spec, (at, content)| {
            spec.cell(at, text(content))
        });
    state(&[spec])
}

/// What every other test does after its child: an honest export still works.
async fn the_next_child_runs_as_usual() {
    let honest = sheet(2, &[("r1:c1", "a"), ("r2:c1", "=`r1,c1`&\"b\"")]);
    assert_eq!(export(honest).await, Ok("a\r\nab".to_owned()));
}

#[tokio::test]
async fn a_small_sheet_with_formulas_gives_the_exact_csv() {
    let first = SheetSpec::new("s1", 4, 5)
        .cell("r1:c1", text("Item"))
        .cell("r1:c2", text("Qty"))
        .cell("r1:c3", text("Total, net"))
        .cell("r2:c1", text("naïve \"x\""))
        .cell("r2:c2", float(1234.5))
        .cell("r2:c3", text("=`r2,c2`*2"))
        .cell("r3:c2", text("'=not a formula"))
        .cell("r3:c3", text("=SUM(`r2,c2:r2,c3`)+`s2!r1,c1`"));
    let mut first = first;
    first.row_props = vec![entry("r3", map(&[("hidden", AnySpec::Bool(true))]))];
    first.cell_styles = vec![entry("r2:c2", text("money"))];
    let second = SheetSpec::new("s2", 1, 1).cell("r1:c1", int(1));
    let styles = [("money", map(&[("numFmt", text("#,##0.00"))]))];
    let state = state_of(&loaded(&build(&[first, second], &styles).bytes));

    let csv = export(state.clone()).await;

    assert_eq!(
        csv.as_deref(),
        Ok("Item,Qty,\"Total, net\"\r\n\
            \"naïve \"\"x\"\"\",\"1,234.50\",2469\r\n\
            ,=not a formula,3704.5")
    );
    let other = child(EXPORT_CSV, &["s2"], state, EXPORT_CSV_LIMITS).await;
    assert_eq!(other.as_deref(), Ok("1"));
}

#[tokio::test]
async fn what_is_no_sheet_of_the_document_is_invalid() {
    let honest = sheet(1, &[("r1:c1", "a")]);
    let unknown = child(EXPORT_CSV, &["s9"], honest, EXPORT_CSV_LIMITS).await;
    assert_eq!(unknown, Err(OfficeError::Invalid));
    assert_eq!(
        export(b"no document".to_vec()).await,
        Err(OfficeError::Invalid)
    );
    assert_eq!(export(Vec::new()).await, Err(OfficeError::Invalid));
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn an_unknown_task_is_an_internal_error() {
    let unknown = child("export-nothing", &["s1"], Vec::new(), EXPORT_CSV_LIMITS).await;

    assert_eq!(unknown.unwrap_err().code(), "internal");
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn cells_that_double_a_text_end_at_the_memory_limit() {
    let mut spec = SheetSpec::new("s1", 40, 1).cell("r1:c1", text(&"x".repeat(1_000)));
    for row in 2..=40 {
        let above = row - 1;
        let doubled = format!("=`r{above},c1`&`r{above},c1`");
        spec = spec.cell(&format!("r{row}:c1"), text(&doubled));
    }
    let begun = Instant::now();

    let result = export(state(&[spec])).await;

    assert_eq!(result, Err(OfficeError::PayloadTooLarge));
    assert!(
        begun.elapsed() < EXPORT_CSV_LIMITS.wall,
        "not the time limit"
    );
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn a_document_that_leaves_the_calculation_no_room_is_too_large() {
    // Enough text that, once read, the stack of the calculation no longer fits a child without heap.
    const ROWS: usize = 1_500;
    let long = "x".repeat(32_000);
    let spec = (1..=ROWS).fold(SheetSpec::new("s1", ROWS, 1), |spec, row| {
        spec.cell(&format!("r{row}:c1"), text(&long))
    });
    let limits = ChildLimits {
        heap_bytes: 0,
        ..EXPORT_CSV_LIMITS
    };

    let result = child(EXPORT_CSV, &["s1"], state(&[spec]), limits).await;

    assert_eq!(result, Err(OfficeError::PayloadTooLarge));
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn a_long_sum_ends_at_the_time_limit() {
    let sum = "=SUMPRODUCT((`#1,#1:#100000,#1`=`#1,#3:#100000,#3`)*1)";
    let mut spec = SheetSpec::new("s1", 100, 3);
    for row in 1..=100 {
        spec = spec.cell(&format!("r{row}:c2"), text(sum));
    }
    let limits = ChildLimits {
        wall: Duration::from_secs(1),
        ..EXPORT_CSV_LIMITS
    };
    let begun = Instant::now();

    let result = child(EXPORT_CSV, &["s1"], state(&[spec]), limits).await;

    assert_eq!(result, Err(OfficeError::PayloadTooLarge));
    assert!(begun.elapsed() >= limits.wall, "not the memory limit");
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn an_array_of_whole_rows_is_refused_as_too_large() {
    let negated = sheet(3, &[("r2:c2", "=-`#1,:#1048576,`")]);

    assert_eq!(export(negated).await, Err(OfficeError::PayloadTooLarge));
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn a_column_compared_with_a_row_is_refused_as_too_large() {
    let crossed = sheet(3, &[("r2:c2", "=`,#1:,#1`>`#1,:#1,`")]);

    assert_eq!(export(crossed).await, Err(OfficeError::PayloadTooLarge));
    the_next_child_runs_as_usual().await;
}

#[tokio::test]
async fn the_deepest_brackets_still_calculate() {
    for open in ["(", "SUM("] {
        let formula = format!("={}7{}", open.repeat(64), ")".repeat(64));

        let csv = export(sheet(1, &[("r1:c1", &formula)])).await;

        assert_eq!(csv.as_deref(), Ok("7"), "{open}");
    }
}

#[tokio::test]
async fn a_long_chain_of_cells_still_calculates() {
    const LENGTH: usize = 20_000;
    // Each cell reads the one below, so the first one asked for needs all of them.
    let mut spec = SheetSpec::new("s1", LENGTH, 1).cell(&format!("r{LENGTH}:c1"), int(1));
    for row in 1..LENGTH {
        let below = row + 1;
        spec = spec.cell(&format!("r{row}:c1"), text(&format!("=`r{below},c1`+1")));
    }

    let csv = export(state(&[spec])).await.unwrap();

    assert_eq!(csv.split("\r\n").next(), Some("20000"));
    assert_eq!(csv.split("\r\n").count(), LENGTH);
}

async fn import(file: &[u8]) -> Result<ImportPayload, OfficeError> {
    let answer = OfficeWorker::with_program(BIN)
        .run(
            (),
            IMPORT_SHEET,
            &["csv"],
            file.to_vec(),
            IMPORT_SHEET_LIMITS,
        )
        .await?;
    ImportPayload::decode(answer)
}

#[tokio::test]
async fn a_csv_file_becomes_the_first_update_of_a_sheet() {
    let answer = import(b"Nama,Saldo\r\nRina Wijaya,1250.5\r\n")
        .await
        .unwrap();

    assert_eq!(answer.dropped, []);
    let workbook = workbook_of(&answer.payload);
    assert_eq!(workbook.sheets[0].name, "Sheet1");
    assert_eq!(workbook.sheets[0].cells.len(), 4);
    // What the document holds goes out again as it came in.
    let state = state_of(&loaded(&answer.payload));
    let id = workbook.sheets[0].id.clone();
    let out = child(EXPORT_CSV, &[&id], state, EXPORT_CSV_LIMITS).await;
    assert_eq!(out.as_deref(), Ok("Nama,Saldo\r\nRina Wijaya,1250.5"));
}

#[tokio::test]
async fn a_file_that_is_no_text_is_refused_by_the_child() {
    let binary = import(b"\0\x01\x02 not a table").await;
    assert_eq!(binary.unwrap_err(), OfficeError::UnsupportedMediaType);
    let large = import(&vec![b'a'; 10 * 1024 * 1024 + 1]).await;
    assert_eq!(large.unwrap_err(), OfficeError::PayloadTooLarge);
    the_next_child_runs_as_usual().await;
}
