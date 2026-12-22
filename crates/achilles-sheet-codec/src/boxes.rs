//! Rectangles of a sheet, for the merge and array rules. Both structures answer one question per
//! rectangle in a few steps, so the cost does not grow with how many rectangles there already are.

use std::collections::BTreeMap;

use crate::Area;

/// Rectangles that share no cell, met from the top down: those that may still reach the row being
/// read, by their first column.
#[derive(Debug, Default)]
pub(crate) struct Band(BTreeMap<u32, Area>);

impl Band {
    /// Whether a held rectangle that reaches row `top` has a column in `left..=right`. Those that
    /// ended above it and have one are dropped, so what stays never shares a column.
    pub(crate) fn hits(&mut self, top: u32, left: u32, right: u32) -> bool {
        while let Some((&first, held)) = self.0.range(..=right).next_back() {
            if held.right < left {
                return false;
            }
            if held.bottom >= top {
                return true;
            }
            self.0.remove(&first);
        }
        false
    }

    /// Holds a rectangle that [`Band::hits`] just found no overlap for.
    pub(crate) fn insert(&mut self, area: Area) {
        self.0.insert(area.left, area);
    }

    /// The held rectangle that covers a cell.
    pub(crate) fn holding(&self, row: u32, col: u32) -> Option<Area> {
        let (_, held) = self.0.range(..=col).next_back()?;
        (held.right >= col && held.bottom >= row).then_some(*held)
    }
}

/// The topmost row of what was put on each column (a segment tree of minima). The columns count
/// from 1.
#[derive(Debug)]
pub(crate) struct Columns {
    leaves: usize,
    /// What was put on the whole span of a node.
    own: Vec<u32>,
    /// The least row anywhere under a node.
    best: Vec<u32>,
}

impl Columns {
    pub(crate) fn new(columns: u32) -> Self {
        let leaves = (columns as usize).max(1).next_power_of_two();
        Self {
            leaves,
            own: vec![u32::MAX; 2 * leaves],
            best: vec![u32::MAX; 2 * leaves],
        }
    }

    pub(crate) fn put(&mut self, left: u32, right: u32, row: u32) {
        let (mut low, mut high) = self.span(left, right);
        for mut node in [low, high.saturating_sub(1)] {
            while node > 0 {
                lower(&mut self.best, node, row);
                node /= 2;
            }
        }
        while low < high {
            if low % 2 == 1 {
                lower(&mut self.own, low, row);
                lower(&mut self.best, low, row);
                low += 1;
            }
            if high % 2 == 1 {
                high -= 1;
                lower(&mut self.own, high, row);
                lower(&mut self.best, high, row);
            }
            low /= 2;
            high /= 2;
        }
    }

    /// The least row put on any of the columns `left..=right`, `u32::MAX` when none.
    pub(crate) fn top(&self, left: u32, right: u32) -> u32 {
        let (mut low, mut high) = self.span(left, right);
        let read = |values: &[u32], node: usize| values.get(node).copied().unwrap_or(u32::MAX);
        let mut top = u32::MAX;
        for mut node in [low, high.saturating_sub(1)] {
            while node > 0 {
                top = top.min(read(&self.own, node));
                node /= 2;
            }
        }
        while low < high {
            if low % 2 == 1 {
                top = top.min(read(&self.best, low));
                low += 1;
            }
            if high % 2 == 1 {
                high -= 1;
                top = top.min(read(&self.best, high));
            }
            low /= 2;
            high /= 2;
        }
        top
    }

    /// The half-open range of leaf nodes of the columns.
    fn span(&self, left: u32, right: u32) -> (usize, usize) {
        let end = (right as usize).min(self.leaves);
        let start = (left as usize).saturating_sub(1).min(end);
        (self.leaves + start, self.leaves + end)
    }
}

fn lower(values: &mut [u32], node: usize, row: u32) {
    if let Some(value) = values.get_mut(node) {
        *value = (*value).min(row);
    }
}
