//! The merges and array formulas of one sheet (reading rules R6 and R9).

use std::collections::BTreeMap;
use std::ops::Bound;

use crate::axis::AxisIndex;
use crate::boxes::{Band, Columns};
use crate::ids::split_key;
use crate::limits::{MAX_ARRAY_CELLS, MAX_MERGED_CELLS, MAX_WORKBOOK_ARRAY_CELLS};
use crate::raw::RawCell;
use crate::{Area, CellContent, Pos};

/// The rectangle from the live cell `first` to the stored key `to`, whose row and column move back
/// to the last live ones; `None` when `to` is unknown or ends before `first`.
fn area_to(first: Pos, to: &str, rows: &AxisIndex<'_>, cols: &AxisIndex<'_>) -> Option<Area> {
    let (row, col) = split_key(to)?;
    let bottom = rows.number_at_or_before(row)?;
    let right = cols.number_at_or_before(col)?;
    (bottom >= first.row && right >= first.col).then_some(Area {
        top: first.row,
        left: first.col,
        bottom,
        right,
    })
}

fn size(area: &Area) -> u64 {
    u64::from(area.bottom - area.top + 1) * u64::from(area.right - area.left + 1)
}

/// The merges that stand, in the order of first row, then first column.
pub(crate) fn merges(
    stored: &BTreeMap<String, String>,
    rows: &AxisIndex<'_>,
    cols: &AxisIndex<'_>,
) -> Vec<Area> {
    let candidates: BTreeMap<Pos, Area> = stored
        .iter()
        .filter_map(|(first, last)| {
            let (row, col) = split_key(first)?;
            let first = Pos::new(rows.number(row)?, cols.number(col)?);
            let area = area_to(first, last, rows, cols)?;
            (size(&area) > 1).then_some((first, area))
        })
        .collect();
    let mut band = Band::default();
    let mut covered = 0;
    let mut taken = Vec::new();
    for area in candidates.into_values() {
        if covered + size(&area) > MAX_MERGED_CELLS || band.hits(area.top, area.left, area.right) {
            continue;
        }
        covered += size(&area);
        band.insert(area);
        taken.push(area);
    }
    taken
}

/// Meets merges from the top down.
struct Rising<'a> {
    rest: &'a [Area],
    band: Band,
}

impl<'a> Rising<'a> {
    fn new(merges: &'a [Area]) -> Self {
        Self {
            rest: merges,
            band: Band::default(),
        }
    }

    /// Takes in the merges that start at or above `row`.
    fn reach(&mut self, row: u32) {
        while let Some((area, rest)) = self.rest.split_first() {
            if area.top > row {
                break;
            }
            // They share no cell, so this only drops the ones that ended.
            self.band.hits(area.top, area.left, area.right);
            self.band.insert(*area);
            self.rest = rest;
        }
    }
}

/// Takes out the cells under a merge other than its first.
pub(crate) fn drop_covered<T>(cells: &mut BTreeMap<Pos, T>, merges: &[Area]) {
    let mut rising = Rising::new(merges);
    cells.retain(|at, _| {
        rising.reach(at.row);
        rising
            .band
            .holding(at.row, at.col)
            .is_none_or(|area| (area.top, area.left) == (at.row, at.col))
    });
}

/// The content of the grid, with each array formula at its full area or at its anchor only.
/// `used` counts the array cells of the workbook so far.
pub(crate) fn cells(
    stored: BTreeMap<Pos, RawCell>,
    merges: &[Area],
    rows: &AxisIndex<'_>,
    cols: &AxisIndex<'_>,
    used: &mut u64,
) -> BTreeMap<Pos, CellContent> {
    let ends = arrays(&stored, merges, rows, cols, used);
    stored
        .into_iter()
        .map(|(at, cell)| {
            let content = match cell {
                RawCell::Number(number) => CellContent::Number(number),
                RawCell::Bool(flag) => CellContent::Bool(flag),
                RawCell::Text(text) if text.starts_with('=') => {
                    CellContent::Formula { formula: text }
                }
                RawCell::Text(mut text) => {
                    if text.starts_with('\'') {
                        text.remove(0);
                    }
                    CellContent::Text(text)
                }
                RawCell::Array { formula, .. } => CellContent::Array {
                    formula,
                    to: ends.get(&at).copied().unwrap_or(at),
                },
            };
            (at, content)
        })
        .collect()
}

/// The far corner of every array that takes its area, by anchor.
fn arrays(
    stored: &BTreeMap<Pos, RawCell>,
    merges: &[Area],
    rows: &AxisIndex<'_>,
    cols: &AxisIndex<'_>,
    used: &mut u64,
) -> BTreeMap<Pos, Pos> {
    // In row-major order, those small enough to be taken at all.
    let wanted: Vec<Area> = stored
        .iter()
        .filter_map(|(at, cell)| match cell {
            RawCell::Array { to, .. } => area_to(*at, to, rows, cols),
            _ => None,
        })
        .filter(|area| size(area) <= MAX_ARRAY_CELLS)
        .collect();
    let mut ends = BTreeMap::new();
    if wanted.is_empty() {
        return ends;
    }
    let crowded = crowded(&wanted, stored, merges, cols.live());
    let mut merged = Rising::new(merges);
    let mut taken = Band::default();
    for (area, crowded) in wanted.iter().zip(crowded) {
        merged.reach(area.top);
        if crowded
            || *used + size(area) > MAX_WORKBOOK_ARRAY_CELLS
            || merged.band.hits(area.top, area.left, area.right)
            || taken.hits(area.top, area.left, area.right)
        {
            continue;
        }
        *used += size(area);
        taken.insert(*area);
        ends.insert(
            Pos::new(area.top, area.left),
            Pos::new(area.bottom, area.right),
        );
    }
    ends
}

/// Whether each area holds another cell with an entry, or a merge that starts below its first row.
/// Read from the bottom up, so that what is under a row is all that the columns hold at it.
fn crowded(
    wanted: &[Area],
    stored: &BTreeMap<Pos, RawCell>,
    merges: &[Area],
    width: u32,
) -> Vec<bool> {
    let mut below = Columns::new(width);
    let mut cells = stored.keys().rev().peekable();
    let mut starts = merges.iter().rev().peekable();
    let mut crowded: Vec<bool> = wanted
        .iter()
        .rev()
        .map(|area| {
            while let Some(at) = cells.next_if(|at| at.row > area.top) {
                below.put(at.col, at.col, at.row);
            }
            while let Some(merge) = starts.next_if(|merge| merge.top > area.top) {
                below.put(merge.left, merge.right, merge.top);
            }
            let anchor = Pos::new(area.top, area.left);
            let beside = stored
                .range((Bound::Excluded(anchor), Bound::Unbounded))
                .next()
                .is_some_and(|(at, _)| at.row == area.top && at.col <= area.right);
            beside || below.top(area.left, area.right) <= area.bottom
        })
        .collect();
    crowded.reverse();
    crowded
}
