//! The joins inside the ranges an update deletes.

use std::ops::Range;

use super::index::Left;
use super::{COPIES_PER_STEP, Count, UpdateTooCostly};
use crate::places::NominalPlace;
use crate::wire::Wid;

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// Whether the apply leaves the block at `id` in a deleted parent: yrs collects it.
    pub(super) fn collected(&self, id: Wid) -> bool {
        match self.places.nominal_at(id) {
            Some(NominalPlace::Child { parent, .. }) => {
                self.reach.contains(parent) || self.blocks.deleted(parent)
            }
            Some(NominalPlace::Collected) => true,
            _ => false,
        }
    }

    /// The joins inside each delete range, in the order yrs makes them: from the right end to the
    /// left, so each moves only what is still to its right. A run of collected blocks is one
    /// removal. Two other neighbours are one if the right one was written right after the left
    /// one, and yrs joins no others. An item beside a collected block is none. A range that is
    /// deleted already costs nothing.
    pub(super) fn deletes(&mut self) -> Result<(), UpdateTooCostly> {
        // A copy, because `collected` asks the ranges themselves while the joins are counted.
        for (client, ranges) in self.reach.ranges.clone() {
            for range in &ranges {
                self.delete_range(client, range)?;
            }
        }
        self.stale()
    }

    fn delete_range(&mut self, client: u64, range: &Range<u32>) -> Result<(), UpdateTooCostly> {
        self.staged.deleted.push((client, range.start, range.end));
        let Some(held) = self.client(client) else {
            return Ok(());
        };
        let end = range.end.min(held.end);
        if range.start >= end {
            return Ok(());
        }
        let starts = held.starts.range(range.start..end).rev();
        // The range may start inside a block.
        let partial = (!held.starts.contains_key(&range.start)).then_some(range.start);
        let blocks = starts
            .map(|(&clock, start)| (clock, start.left.follows()))
            .chain(partial.map(|clock| (clock, true)));
        // The blocks of the range passed so far, and those of them that are left.
        let (mut inside, mut left, mut removals) = (0_u64, 0_u64, 0_u64);
        // The block to the right: whether it is collected, and whether it follows.
        let (mut right, mut joined) = (None, false);
        for (clock, follows) in blocks {
            inside += 1;
            let collected = self.collected(Wid::new(client, clock));
            if collected && matches!(right, Some((true, _))) {
                if !joined {
                    joined = true;
                    removals += 1;
                    self.spend(0, left.saturating_sub(1))?;
                }
                continue;
            }
            if !collected && right == Some((false, true)) {
                removals += 1;
                self.spend(0, left)?;
            }
            (right, joined) = (Some((collected, follows)), false);
            left += 1;
        }
        // Each removal also moves the blocks of the client outside the range.
        let outside = self.list(client).saturating_sub(inside);
        self.spend(0, removals.saturating_mul(outside))?;
        // Those in it, and the one before and after it.
        let joinable = usize::try_from(inside + 2).unwrap_or(usize::MAX);
        self.staged.joinable = self.staged.joinable.saturating_add(joinable);
        Ok(())
    }

    /// Blocks deleted before in a type this update deletes are collected now, each where it
    /// lies. Only the entry a key still shows is joined, one removal; what lies beside a delete
    /// range is paid with the range's ends.
    fn stale(&mut self) -> Result<(), UpdateTooCostly> {
        for at in 0..self.reach.stale.len() {
            let Some(&block) = self.reach.stale.get(at) else {
                break;
            };
            self.spend(COPIES_PER_STEP, 0)?;
            let last = self.blocks.block_end(block).saturating_sub(1);
            let last = Left::After(Wid::new(block.client, last));
            // An entry nothing was written after is the one its key shows.
            if self.blocks.keys.contains(&block) && self.blocks.followers(last) == 0 {
                self.spend(0, self.list(block.client))?;
                self.staged.joinable = self.staged.joinable.saturating_add(1);
            }
        }
        Ok(())
    }
}
