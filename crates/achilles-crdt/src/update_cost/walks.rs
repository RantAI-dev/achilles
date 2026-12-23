//! What it costs yrs to find the place of each new block.

use std::collections::{HashMap, HashSet};

use super::{COPIES_PER_STEP, Count, New, UpdateTooCostly};
use crate::wire::Wid;

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// What it costs to find the place of each new block. yrs walks only blocks written after
    /// the left origin, so a block after one that only it follows walks one.
    pub(super) fn walks(&mut self, new: &[New<'_>]) -> Result<(), UpdateTooCostly> {
        let mut after: HashMap<Wid, u64> = HashMap::new();
        for new in new {
            if let Some(origin) = new.origin {
                *after.entry(origin).or_default() += 1;
            }
        }
        let mut overwritten = HashSet::new();
        for new in new {
            let (Some(_), Some(place)) = (new.block.item(), new.place) else {
                continue;
            };
            let stored = u64::from(self.blocks.places.get(&place).copied().unwrap_or_default());
            let added = self.added.get(&place);
            let added = added.map_or(0, |added| added.new.saturating_add(added.cuts));
            // One step only when no other block of the update names the same left origin, and no
            // block goes on past it: yrs cuts such a block, and the rest follows the origin too.
            let alone = new.origin.is_some_and(|origin| {
                origin.clock >= self.end(origin.client)
                    && after.get(&origin) == Some(&1)
                    && self
                        .update
                        .block_at(origin)
                        .is_some_and(|block| block.end_clock() == origin.clock.saturating_add(1))
            });
            let fresh = new
                .origin
                .is_some_and(|origin| origin.clock >= self.end(origin.client));
            let mut steps = if alone {
                1
            } else if fresh {
                added
            } else {
                stored.saturating_add(added)
            };
            // Without a left origin a map entry is reached from the end of its key's chain.
            if new.keyed && new.origin.is_none() {
                steps = steps.saturating_mul(2);
            }
            self.spend(steps.saturating_mul(COPIES_PER_STEP), 0)?;
            if new.keyed {
                // The entry it replaces may join both its neighbours.
                self.staged.joinable = self.staged.joinable.saturating_add(2);
                // yrs deletes the entry the key shows, whatever the new one names as its origin.
                // A writer that saw it lists it, and the delete ranges then pay for it.
                let unlisted = self
                    .blocks
                    .live(place)
                    .filter(|live| !self.update.delete_contains(live.client, live.clock));
                if let Some(live) = unlisted
                    && overwritten.insert(place)
                {
                    self.spend(0, self.list(live.client).saturating_mul(2))?;
                }
            }
        }
        Ok(())
    }
}
