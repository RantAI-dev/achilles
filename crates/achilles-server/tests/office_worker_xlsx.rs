#![cfg(target_os = "linux")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! XLSX files made to hurt, through the office child: the runner, the real binary and its limits.

// The builders of the reader's own tests.
#[path = "../../achilles-sheet-files/tests/support/hostile.rs"]
mod hostile;
#[path = "../../achilles-sheet-files/tests/support/package.rs"]
mod package;

use std::time::{Duration, Instant};

use achilles_office::{ImportPayload, OfficeError, OfficeWorker};
use achilles_sheet_files::{IMPORT_SHEET, IMPORT_SHEET_LIMITS};

async fn import(file: Vec<u8>) -> Result<ImportPayload, OfficeError> {
    let answer = OfficeWorker::with_program(env!("CARGO_BIN_EXE_achilles-server"))
        .run((), IMPORT_SHEET, &["xlsx"], file, IMPORT_SHEET_LIMITS)
        .await?;
    ImportPayload::decode(answer)
}

#[tokio::test]
async fn every_hostile_workbook_ends_by_itself_and_the_next_one_reads() {
    for (number, (file, expected)) in hostile::EVERY.into_iter().enumerate() {
        let file = file();
        let started = Instant::now();
        let answer = import(file).await;
        let took = started.elapsed();
        assert!(took < Duration::from_secs(30), "file {number}: {took:?}");
        assert_eq!(answer.err(), expected, "file {number}");

        let next = import(hostile::one().zip()).await;
        assert!(next.is_ok(), "after file {number}: {next:?}");
    }
}
