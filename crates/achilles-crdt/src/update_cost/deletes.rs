//! The joins inside the delete ranges of an update.

use super::{Count, UpdateTooCostly};
use crate::places::NominalPlace;
use crate::wire::Wid;

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// Whether the apply leaves the block at `id` in a deleted parent: yrs collects it.
    pub(super) fn collected(&self, id: Wid) -> bool {
        match self.places.nominal_at(id) {
            Some(NominalPlace::Child { parent, .. }) => {
                self.update.delete_contains(parent.client, parent.clock)
                    || self.client(parent.client).is_some_and(|held| {
                        held.wholly_deleted(parent.clock, parent.clock.saturating_add(1))
                    })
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
        let update = self.update;
        for entry in &update.delete_set {
            let held = self.client(entry.client);
            for range in entry.ranges.iter().filter(|range| !range.is_empty()) {
                if held.is_some_and(|held| held.wholly_deleted(range.start, range.end)) {
                    continue;
                }
                self.staged
                    .deleted
                    .push((entry.client, range.start, range.end));
                let Some(held) = held else {
                    continue;
                };
                let end = range.end.min(held.end);
                if range.start >= end {
                    continue;
                }
                let starts = held.starts.range(range.start..end).rev();
                // The range may start inside a block.
                let partial = (!held.starts.contains_key(&range.start)).then_some(range.start);
                let blocks = starts
                    .map(|(&clock, &follows)| (clock, follows))
                    .chain(partial.map(|clock| (clock, true)));
                // The blocks of the range passed so far, and those of them that are left.
                let (mut inside, mut left, mut removals) = (0_u64, 0_u64, 0_u64);
                // The block to the right: whether it is collected, and whether it follows.
                let (mut right, mut joined) = (None, false);
                for (clock, follows) in blocks {
                    inside += 1;
                    let collected = self.collected(Wid::new(entry.client, clock));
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
                let outside = self.list(entry.client).saturating_sub(inside);
                self.spend(0, removals.saturating_mul(outside))?;
                // Those in it, and the one before and after it.
                let joinable = usize::try_from(inside + 2).unwrap_or(usize::MAX);
                self.staged.joinable = self.staged.joinable.saturating_add(joinable);
            }
        }
        Ok(())
    }
}
