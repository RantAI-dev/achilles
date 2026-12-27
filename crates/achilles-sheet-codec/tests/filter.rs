#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The filter of a sheet: what a stored one resolves to (R10) and when a row passes. The shared
//! cases of `fixtures/filter-cases.json` run in the tests of achilles-sheets, which reads JSON.

mod support;

use std::collections::BTreeMap;

use achilles_sheet_codec::filter::{
    Condition, DateOp, Filter, Item, List, NumberOp, Source, StoredFilter, Test, TextOp,
    read_filter,
};
use achilles_sheet_codec::raw::RawSheet;
use achilles_sheet_codec::rules::RuleError;
use achilles_sheet_codec::{Area, Sheet};
use support::*;

/// A stored filter from `top` over the columns `left` to `right`, to the last row.
fn stored(top: &str, left: &str, right: &str) -> StoredFilter {
    StoredFilter {
        top: top.to_owned(),
        left: left.to_owned(),
        right: right.to_owned(),
        bottom: None,
        cols: BTreeMap::new(),
    }
}

fn to(mut filter: StoredFilter, bottom: &str) -> StoredFilter {
    filter.bottom = Some(bottom.to_owned());
    filter
}

fn hiding(text: &str) -> Condition {
    Condition {
        list: Some(List::Hide(vec![text.to_owned()])),
        test: None,
    }
}

/// A sheet of 6 rows and 5 columns with these ids deleted.
fn sheet(filter: StoredFilter, rows: &[&str], cols: &[&str]) -> Sheet {
    let owned = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect();
    read_one(RawSheet {
        deleted_rows: owned(rows),
        deleted_cols: owned(cols),
        filter: Some(filter),
        ..grid(6, 5)
    })
}

fn area(filter: StoredFilter, rows: &[&str], cols: &[&str]) -> Option<(u32, u32, u32, u32)> {
    let found: Option<Filter> = sheet(filter, rows, cols).filter;
    found.map(|filter| {
        let Area {
            top,
            left,
            bottom,
            right,
        } = filter.area;
        (top, left, bottom, right)
    })
}

#[test]
fn a_sheet_without_a_filter_reads_as_none() {
    assert_eq!(read_one(grid(3, 3)).filter, None);
}

#[test]
fn without_a_last_row_it_runs_to_the_last_live_row() {
    let filter = stored("r2", "c2", "c4");
    assert_eq!(area(filter.clone(), &[], &[]), Some((2, 2, 6, 4)));
    assert_eq!(area(filter, &["r6", "r5"], &[]), Some((2, 2, 4, 4)));
}

#[test]
fn a_header_row_that_is_not_live_drops_the_filter() {
    assert_eq!(area(stored("r2", "c1", "c2"), &["r2"], &[]), None);
    assert_eq!(area(stored("r9", "c1", "c2"), &[], &[]), None);
}

#[test]
fn the_last_row_moves_back_to_a_live_one_and_never_before_the_header() {
    let filter = to(stored("r2", "c1", "c2"), "r5");
    assert_eq!(area(filter.clone(), &[], &[]), Some((2, 1, 5, 2)));
    assert_eq!(area(filter.clone(), &["r5", "r4"], &[]), Some((2, 1, 3, 2)));
    // The header row alone is a filter.
    let header = Some((2, 1, 2, 2));
    assert_eq!(area(filter, &["r5", "r4", "r3"], &[]), header);
    assert_eq!(area(to(stored("r2", "c1", "c2"), "r2"), &[], &[]), header);
    assert_eq!(area(to(stored("r3", "c1", "c2"), "r2"), &[], &[]), None);
    assert_eq!(area(to(stored("r2", "c1", "c2"), "r9"), &[], &[]), None);
}

#[test]
fn the_columns_shrink_to_live_ones_and_drop_the_filter_when_they_cross() {
    let filter = stored("r1", "c2", "c4");
    assert_eq!(area(filter.clone(), &[], &["c2"]), Some((1, 2, 6, 3)));
    assert_eq!(area(filter.clone(), &[], &["c4"]), Some((1, 2, 6, 3)));
    assert_eq!(area(filter, &[], &["c2", "c3", "c4"]), None);
    // As in a range of a formula, the ends come in either order.
    assert_eq!(area(stored("r1", "c4", "c2"), &[], &[]), Some((1, 2, 6, 4)));
    assert_eq!(area(stored("r1", "c9", "c2"), &[], &[]), None);
    assert_eq!(area(stored("r1", "c2", "c9"), &[], &[]), None);
}

#[test]
fn a_condition_sits_at_its_column_and_is_left_out_beside_the_filter() {
    let mut filter = stored("r1", "c2", "c4");
    for col in ["c1", "c2", "c3", "c4", "c5", "c9"] {
        filter.cols.insert(col.to_owned(), hiding(col));
    }
    let found = sheet(filter, &[], &["c1", "c3"]).filter.unwrap();
    // c1 is deleted, so c2 is the first live column of the sheet.
    assert_eq!((found.area.left, found.area.right), (1, 2));
    assert_eq!(
        found.cols,
        BTreeMap::from([(1, hiding("c2")), (2, hiding("c4"))])
    );
}

// ---- Matching

fn passes(condition: &Condition, text: &str, number: Option<f64>) -> bool {
    condition.matcher().passes(text, number)
}

fn when(test: Test) -> Condition {
    Condition {
        list: None,
        test: Some(test),
    }
}

#[test]
fn one_matcher_takes_many_cells() {
    let condition = Condition {
        list: Some(List::Show(vec!["Paid".to_owned(), "PAYE".to_owned()])),
        test: Some(Test::Text(TextOp::StartsWith, "PA".to_owned())),
    };
    let matcher = condition.matcher();
    for (text, expected) in [("Paid", true), ("PAYE", true), ("paid", false), ("", false)] {
        assert_eq!(matcher.passes(text, None), expected, "{text}");
    }
}

#[test]
fn numbers_and_days_compare_the_number_and_not_the_text() {
    let between = when(Test::Between {
        negated: false,
        value: 10.0,
        to: -10.0,
    });
    assert!(passes(&between, "(5)", Some(-5.0)));
    assert!(!passes(&between, "5", None));
    assert!(passes(&when(Test::Number(NumberOp::Ne, 1.0)), "x", None));
    assert!(passes(&when(Test::Date(DateOp::Is, 7)), "", Some(7.9)));
    assert!(!passes(&when(Test::Date(DateOp::After, 7)), "", Some(7.9)));
}

#[test]
fn the_cut_of_a_cell_text_keeps_whole_characters() {
    let head = "a".repeat(254);
    let condition = when(Test::Text(TextOp::Is, head.clone()));
    assert!(passes(&condition, &format!("{head}\u{1F600}"), None));
    assert!(!passes(&condition, &format!("{head}b"), None));
}

// ---- Reading

/// Heads and keys in the order a reader asks for them. Asking past the last one fails the test.
struct Script(std::vec::IntoIter<Result<Item<'static>, &'static str>>);

impl Source<'static> for Script {
    fn item(&mut self) -> Option<Item<'static>> {
        Some(self.0.next().expect("read past the script").unwrap())
    }

    fn key(&mut self) -> Option<&'static str> {
        Some(self.0.next().expect("read past the script").unwrap_err())
    }
}

#[test]
fn a_count_past_its_limit_is_refused_before_anything_in_it_is_read() {
    let cols = [Ok(Item::Map(1)), Err("cols")];
    let column = [Ok(Item::Map(1)), Err("c1")];
    let cases: [(&str, Vec<Result<Item<'static>, &'static str>>); 6] = [
        ("the filter", vec![Ok(Item::Map(u64::MAX))]),
        ("cols", [&cols[..], &[Ok(Item::Map(257))]].concat()),
        (
            "a condition",
            [&cols[..], &column, &[Ok(Item::Map(3))]].concat(),
        ),
        (
            "a list",
            [
                &cols[..],
                &column,
                &[Ok(Item::Map(1)), Err("hide"), Ok(Item::List(5_001))],
            ]
            .concat(),
        ),
        (
            "a huge list",
            [
                &cols[..],
                &column,
                &[Ok(Item::Map(1)), Err("show"), Ok(Item::List(u64::MAX))],
            ]
            .concat(),
        ),
        (
            "an operand that is a list",
            [
                &cols[..],
                &column,
                &[
                    Ok(Item::Map(1)),
                    Err("if"),
                    Ok(Item::Map(2)),
                    Err("value"),
                    Ok(Item::List(u64::MAX)),
                ],
            ]
            .concat(),
        ),
    ];
    for (case, script) in cases {
        let found = read_filter(&mut Script(script.into_iter()));
        assert_eq!(found, Err(RuleError::Invalid), "{case}");
    }
}

// ---- Property

/// SplitMix64, so that a failing run can be run again.
struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        (z ^ (z >> 31)) % n.max(1)
    }

    /// An id of an axis of `len`, or one it does not have.
    fn id(&mut self, prefix: &str, len: u64) -> String {
        format!("{prefix}{}", self.below(len + 2))
    }
}

#[test]
fn any_filter_over_any_axes_has_live_ends_inside_the_grid() {
    let (mut kept, mut dropped) = (0, 0);
    for seed in 0..20_000 {
        let mut rng = Rng(seed);
        let (rows, cols) = (rng.below(12), rng.below(12));
        let mut raw = grid(rows as usize, cols as usize);
        // An id twice in a list reads once.
        if rows > 0 && rng.below(4) == 0 {
            let again = rng.id("r", rows);
            raw.rows.push(again);
        }
        for _ in 0..rng.below(8) {
            let id = rng.id("r", rows);
            raw.deleted_rows.push(id);
            let id = rng.id("c", cols);
            raw.deleted_cols.push(id);
        }
        let mut filter = stored(&rng.id("r", rows), &rng.id("c", cols), &rng.id("c", cols));
        if rng.below(2) == 0 {
            filter.bottom = Some(rng.id("r", rows));
        }
        for _ in 0..rng.below(6) {
            filter.cols.insert(rng.id("c", cols), hiding("x"));
        }
        raw.filter = Some(filter);

        let sheet = read_one(raw);

        let live = |axis: &[achilles_sheet_codec::Axis]| {
            u32::try_from(axis.iter().filter(|id| id.live).count()).unwrap()
        };
        let Some(found) = sheet.filter else {
            dropped += 1;
            continue;
        };
        kept += 1;
        let Area {
            top,
            left,
            bottom,
            right,
        } = found.area;
        assert!(1 <= top && top <= bottom, "seed {seed}");
        assert!(bottom <= live(&sheet.rows), "seed {seed}");
        assert!(1 <= left && left <= right, "seed {seed}");
        assert!(right <= live(&sheet.cols), "seed {seed}");
        assert!(
            found.cols.keys().all(|col| (left..=right).contains(col)),
            "seed {seed}"
        );
    }
    assert!(kept > 1_000 && dropped > 1_000, "{kept} {dropped}");
}
