#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Stored parts built to make the reading slow. The bound is far above what one pass takes, so it
//! only fails when a rule starts comparing everything with everything.

mod support;

use std::time::{Duration, Instant};

use achilles_sheet_codec::formula::tokens;
use achilles_sheet_codec::raw::{RawSheet, RawWorkbook};
use achilles_sheet_codec::{CellContent, Pos, Workbook};
use support::*;

const BOUND: Duration = Duration::from_secs(20);

fn timed(label: &str, parts: RawWorkbook) -> Workbook {
    let start = Instant::now();
    let workbook = parts.assemble();
    let took = start.elapsed();
    println!("{label}: {took:?}");
    assert!(took < BOUND, "{label}: {took:?}");
    workbook
}

#[test]
fn a_quarter_million_arrays_that_claim_the_rest_of_the_sheet() {
    let mut sheet = grid(1_000, 250);
    for row in 1..=1_000 {
        for col in 1..=250 {
            array(&mut sheet, &format!("r{row}:c{col}"), "r1000:c250");
        }
    }
    let workbook = timed("250,000 arrays", book(vec![sheet]));
    assert_eq!(workbook.sheets[0].cells.len(), 250_000);
}

#[test]
fn arrays_of_ten_thousand_cells_whose_only_neighbour_is_at_the_far_corner() {
    // Anchors down a falling diagonal, so no anchor is in another's area, each with one cell at
    // its far corner.
    let n = 8_000;
    let mut sheet = grid(n + 100, n + 100);
    for i in 1..=n {
        let (row, col) = (i, n + 1 - i);
        array(
            &mut sheet,
            &format!("r{row}:c{col}"),
            &format!("r{}:c{}", row + 99, col + 99),
        );
        int(&mut sheet, &format!("r{}:c{}", row + 99, col + 99), 1);
    }
    timed("8,000 far blockers", book(vec![sheet]));
}

#[test]
fn ten_thousand_merges_that_claim_a_huge_area() {
    let mut sheet = grid(200_000, 16_384);
    for i in 1..=10_000 {
        merge(&mut sheet, &format!("r{i}:c{i}"), "r200000:c16384");
    }
    for i in 1..=10_000 {
        int(&mut sheet, &format!("r{i}:c{i}"), 1);
    }
    let workbook = timed("10,000 huge merges", book(vec![sheet]));
    assert!(workbook.sheets[0].merges.is_empty());
}

#[test]
fn ten_thousand_small_merges_over_a_quarter_million_cells() {
    let mut sheet = grid(1_000, 250);
    for row in (1..1_000).step_by(2) {
        for col in (1..=40).step_by(2) {
            merge(
                &mut sheet,
                &format!("r{row}:c{col}"),
                &format!("r{}:c{}", row + 1, col + 1),
            );
        }
    }
    for row in 1..=1_000 {
        for col in 1..=250 {
            int(&mut sheet, &format!("r{row}:c{col}"), 1);
        }
    }
    let workbook = timed("10,000 merges", book(vec![sheet]));
    assert_eq!(workbook.sheets[0].merges.len(), 10_000);
    assert_eq!(workbook.sheets[0].cells.len(), 220_000);
}

#[test]
fn two_hundred_sheets_of_one_name() {
    let sheet = RawSheet {
        name: Some("a".repeat(31)),
        ..RawSheet::default()
    };
    let workbook = timed("200 names", book(vec![sheet; 200]));
    assert_eq!(
        workbook.sheets[199].name,
        format!("{} (200)", "a".repeat(25))
    );
}

#[test]
fn an_axis_of_200_000_rows_with_every_id_twice() {
    let mut sheet = grid(200_000, 1);
    let ids = sheet.rows.clone();
    sheet.rows.extend(ids);
    int(&mut sheet, "r200000:c1", 1);
    let workbook = timed("400,000 ids", book(vec![sheet]));
    assert_eq!(workbook.sheets[0].rows.len(), 200_000);
    assert!(matches!(
        workbook.sheets[0].cells.get(&Pos::new(200_000, 1)),
        Some(CellContent::Number(_))
    ));

    // Many formulas on that axis, through one index.
    let formula = "=`r1,c1:r200000,c1`".to_owned();
    let token = tokens(&formula).unwrap().remove(0);
    let start = Instant::now();
    let resolver = workbook.resolver();
    let first = resolver.resolve(0, &token);
    assert!((0..100_000).all(|_| resolver.resolve(0, &token) == first));
    let took = start.elapsed();
    println!("100,000 references: {took:?}");
    assert!(took < BOUND);
}
