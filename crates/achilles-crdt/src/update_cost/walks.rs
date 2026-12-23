//! What it costs yrs to find the place of each new block.
//!
//! To place a block, yrs walks right from its left origin over blocks with that origin and over
//! their descendants. Where no other block has the origin, or all others lie right of the new
//! block's right origin, the walk ends at once.

use std::collections::{HashMap, HashSet};

use super::index::Left;
use super::{COPIES_PER_STEP, Count, New, UpdateTooCostly};
use crate::wire::Wid;

/// The new blocks by their origins, and the chains of right origins read so far.
#[derive(Default)]
struct Walks {
    /// How many new blocks share an origin.
    followers: HashMap<Left, u64>,
    /// The origin and right origin of each new block, by its first new clock.
    blocks: HashMap<Wid, (Left, Option<Wid>)>,
    /// The blocks a chain of right origins holds from a block on. `None` while it is being read.
    chains: HashMap<Wid, Option<u64>>,
}

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// What it costs to find the place of each new block.
    pub(super) fn walks(&mut self, new: &[New<'_>]) -> Result<(), UpdateTooCostly> {
        let mut walks = Walks::default();
        for new in new {
            if let (Some(left), Some(_)) = (new.shared(), new.place) {
                *walks.followers.entry(left).or_default() += 1;
                walks.blocks.insert(new.id(), (left, new.right()));
            }
        }
        let mut overwritten = HashSet::new();
        for new in new {
            let (Some(_), Some(place)) = (new.block.item(), new.place) else {
                continue;
            };
            let steps = self.steps(&mut walks, new, place)?;
            self.spend(steps.saturating_mul(COPIES_PER_STEP), 0)?;
            #[cfg(test)]
            self.staged.walks.push((new.id(), steps));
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

    /// The blocks yrs may look at to place `new`.
    fn steps(
        &mut self,
        walks: &mut Walks,
        new: &New<'_>,
        place: u64,
    ) -> Result<u64, UpdateTooCostly> {
        let stored = u64::from(self.blocks.places.get(&place).copied().unwrap_or_default());
        let added = self.added.get(&place);
        let added = added.map_or(0, |added| added.new.saturating_add(added.cuts));
        let all = stored.saturating_add(added);
        // Without a left origin a map entry is reached from the start of its key's chain.
        if new.keyed && new.origin.is_none() {
            return Ok(all.saturating_mul(2));
        }
        let Some(left) = new.shared() else {
            return Ok(all);
        };
        let listed = walks.followers.get(&left).copied().unwrap_or_default();
        // The rest of a new block the origin lies in.
        let inside = matches!(left, Left::After(id) if self.goes_on(id));
        let new_others = (listed + u64::from(inside)).saturating_sub(1);
        let others = new_others + self.blocks.followers(left);
        if others == 0 {
            return Ok(1);
        }
        if let Some(right) = new.right()
            // The chain of a stored block holds stored blocks only.
            && (new_others == 0 || right.clock >= self.end(right.client))
            && self.chain(walks, left, right)? == others
        {
            return Ok(1);
        }
        let fresh = new
            .origin
            .is_some_and(|origin| origin.clock >= self.end(origin.client));
        Ok(if fresh { added } else { all })
    }

    /// Whether a new block of the update holds `id` and the clock after it.
    fn goes_on(&self, id: Wid) -> bool {
        id.clock >= self.end(id.client)
            && self.update.block_at(id).is_some_and(|block| {
                block.item().is_some() && id.clock.saturating_add(1) < block.end_clock()
            })
    }

    /// How many blocks the chain of right origins holds from `start` on, for as long as each has
    /// the origin `left`: all of them lie right of the block that names `start`. Each step past
    /// `start` to a block not read before is paid.
    fn chain(&mut self, walks: &mut Walks, left: Left, start: Wid) -> Result<u64, UpdateTooCostly> {
        let mut path = Vec::new();
        let mut next = Some(start);
        let mut length = 0;
        while let Some(id) = next {
            if self.origin_of(walks, id) != Some(left) {
                break;
            }
            match walks.chains.get(&id) {
                Some(&Some(rest)) => {
                    length = rest;
                    break;
                }
                // Right origins that run in a circle, which yrs never takes in.
                Some(&None) => return Ok(0),
                None => {}
            }
            walks.chains.insert(id, None);
            if !path.is_empty() {
                self.spend(COPIES_PER_STEP, 0)?;
            }
            path.push(id);
            next = self.right_of(id);
        }
        for id in path.into_iter().rev() {
            length += 1;
            walks.chains.insert(id, Some(length));
        }
        Ok(length)
    }

    fn origin_of(&self, walks: &Walks, id: Wid) -> Option<Left> {
        if id.clock < self.end(id.client) {
            return self.blocks.origin_at(id);
        }
        let block = self.update.block_at(id)?;
        if id.clock == block.id.clock {
            walks.blocks.get(&id).map(|&(left, _)| left)
        } else {
            Left::Prev.shared(id)
        }
    }

    fn right_of(&self, id: Wid) -> Option<Wid> {
        if id.clock < self.end(id.client) {
            return self.blocks.right_at(id);
        }
        self.update.block_at(id)?.item()?.right_origin
    }
}
