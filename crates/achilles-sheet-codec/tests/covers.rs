#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! R6 and R9 on many small crowded sheets, against a reading that compares every rectangle with
//! every other: the fast one must not differ.

mod support;

use std::collections::{BTreeMap, BTreeSet};

use achilles_sheet_codec::{Area, CellContent, Pos};
use support::*;

const SIDE: u32 = 9;

struct Random(u64);

impl Random {
    fn below(&mut self, n: u32) -> u32 {
        // xorshift64
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % u64::from(n)) as u32
    }

    fn corner(&mut self) -> Pos {
        Pos::new(1 + self.below(SIDE), 1 + self.below(SIDE))
    }

    /// A rectangle from `first`, small more often than not.
    fn from(&mut self, first: Pos) -> Area {
        Area {
            top: first.row,
            left: first.col,
            bottom: (first.row + self.below(4)).min(SIDE),
            right: (first.col + self.below(4)).min(SIDE),
        }
    }
}

fn overlaps(a: &Area, b: &Area) -> bool {
    a.top <= b.bottom && b.top <= a.bottom && a.left <= b.right && b.left <= a.right
}

fn holds(area: &Area, at: Pos) -> bool {
    at.row >= area.top && at.row <= area.bottom && at.col >= area.left && at.col <= area.right
}

fn key(row: u32, col: u32) -> String {
    format!("r{row}:c{col}")
}

#[test]
fn merges_and_arrays_match_the_plain_reading() {
    let mut random = Random(0x2545_f491_4f6c_dd1d);
    let (mut merged, mut spread, mut alone) = (0, 0, 0);
    for round in 0..4_000 {
        let mut sheet = grid(SIDE as usize, SIDE as usize);
        let mut merges = BTreeMap::new();
        for _ in 0..random.below(8) {
            let first = random.corner();
            merges.insert(first, random.from(first));
        }
        let mut cells = BTreeMap::new();
        for _ in 0..random.below(14) {
            let at = random.corner();
            let area = (random.below(3) > 0).then(|| random.from(at));
            cells.insert(at, area);
        }
        for area in merges.values() {
            merge(
                &mut sheet,
                &key(area.top, area.left),
                &key(area.bottom, area.right),
            );
        }
        for (at, area) in &cells {
            match area {
                Some(area) => array(
                    &mut sheet,
                    &key(at.row, at.col),
                    &key(area.bottom, area.right),
                ),
                None => int(&mut sheet, &key(at.row, at.col), 1),
            }
        }

        let mut taken: Vec<Area> = Vec::new();
        for area in merges.values() {
            let one = area.top == area.bottom && area.left == area.right;
            if !one && taken.iter().all(|other| !overlaps(area, other)) {
                taken.push(*area);
            }
        }
        cells.retain(|at, _| {
            taken
                .iter()
                .all(|area| !holds(area, *at) || *at == Pos::new(area.top, area.left))
        });
        let grid_keys: BTreeSet<Pos> = cells.keys().copied().collect();
        let mut arrays: Vec<Area> = Vec::new();
        let mut ends = BTreeMap::new();
        for (at, area) in &cells {
            let Some(area) = area else { continue };
            let crowded = grid_keys
                .iter()
                .any(|other| other != at && holds(area, *other));
            let clash = taken
                .iter()
                .chain(&arrays)
                .any(|other| overlaps(area, other));
            let end = if crowded || clash {
                alone += 1;
                *at
            } else {
                arrays.push(*area);
                Pos::new(area.bottom, area.right)
            };
            ends.insert(*at, end);
        }

        let read = read_one(sheet);
        assert_eq!(read.merges, taken, "round {round}");
        assert_eq!(
            read.cells.keys().copied().collect::<BTreeSet<_>>(),
            grid_keys,
            "round {round}"
        );
        let found: BTreeMap<Pos, Pos> = read
            .cells
            .iter()
            .filter_map(|(at, cell)| match cell {
                CellContent::Array { to, .. } => Some((*at, *to)),
                _ => None,
            })
            .collect();
        assert_eq!(found, ends, "round {round}");
        merged += taken.len();
        spread += arrays.len();
    }
    // The rounds reach all three outcomes often.
    assert!(
        merged > 1_000 && spread > 1_000 && alone > 1_000,
        "{merged} {spread} {alone}"
    );
}
