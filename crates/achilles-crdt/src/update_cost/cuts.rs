//! The splits of an update.

use std::collections::HashMap;

use super::index::{Start, parent_of};
use super::{Count, New, UpdateTooCostly};
use crate::places::NominalPlace;
use crate::wire::{Wid, WireBlock};

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// The splits of the update: at both ends of each delete range, and where an origin of a new
    /// block points between two clocks. Each place is split once. An end of a delete range that
    /// splits nothing may join the blocks on its two sides instead.
    pub(super) fn cuts(&mut self, new: &[New<'_>]) -> Result<(), UpdateTooCostly> {
        // The point, how often it is paid, and whether a delete range ends there.
        let mut cuts: HashMap<(u64, u32), (u64, bool)> = HashMap::new();
        for (&client, ranges) in &self.reach.ranges {
            for range in ranges {
                cuts.insert((client, range.start), (1, true));
                cuts.insert((client, range.end), (1, true));
            }
        }
        for new in new {
            let Some(item) = new.block.item() else {
                continue;
            };
            // With both origins side by side the block lands between the two pieces. Otherwise it
            // may land elsewhere, and yrs joins the pieces again at the end: a second copy.
            let beside = matches!(
                (new.origin, item.right_origin),
                (Some(left), Some(right))
                    if left.client == right.client && left.clock.checked_add(1) == Some(right.clock)
            );
            let times = if beside { 1 } else { 2 };
            // A left origin cuts after its id, a right origin before it.
            let left = new
                .origin
                .map(|left| (left.client, left.clock.saturating_add(1)));
            let right = item.right_origin.map(|right| (right.client, right.clock));
            for point in [left, right].into_iter().flatten() {
                let held = cuts.entry(point).or_insert((times, false));
                held.0 = held.0.max(times);
            }
        }
        let places: HashMap<Wid, (Option<u64>, Option<Wid>)> = new
            .iter()
            .map(|new| (new.block.id, (new.place, new.parent)))
            .collect();
        for ((client, clock), (times, delete)) in cuts {
            self.cut(client, clock, times, delete, &places)?;
        }
        Ok(())
    }

    /// Whether the stored block at `id` is collected already, before this apply.
    fn gone(&self, id: Wid) -> bool {
        match self.places.nominal_at(id) {
            Some(NominalPlace::Child { parent, .. }) => self.blocks.deleted(parent),
            Some(NominalPlace::Collected) => true,
            _ => false,
        }
    }

    /// The split between `clock - 1` and `clock`, unless a block surely starts there already.
    fn cut(
        &mut self,
        client: u64,
        clock: u32,
        times: u64,
        delete: bool,
        places: &HashMap<Wid, (Option<u64>, Option<Wid>)>,
    ) -> Result<(), UpdateTooCostly> {
        let Some(before) = clock.checked_sub(1) else {
            return Ok(());
        };
        let before = Wid::new(client, before);
        let list = self.list(client);
        let (copied, place) = if clock < self.end(client) {
            let held = self.client(client);
            let start = held.and_then(|held| held.starts.get(&clock));
            // Collected blocks join whatever they were written after. But yrs never joins one that
            // is collected or deleted to one that is not.
            let apart = |start: &Start| {
                let at = Wid::new(client, clock);
                !start.left.follows()
                    || self.blocks.deleted(before) != self.blocks.deleted(at)
                    || self.gone(before) != self.gone(at)
            };
            if start.is_some_and(apart) {
                return self.spend(0, if delete { list } else { 0 });
            }
            let mut place = None;
            if start.is_none() {
                let nominal = self.places.nominal_at(before);
                place = nominal.as_ref().and_then(|at| self.blocks.place_key(at));
                let parent = nominal.as_ref().and_then(parent_of);
                let at = Wid::new(client, clock);
                self.staged.cut_starts.push((at, parent));
            }
            ((self.copied)(before), place)
        } else {
            // Inside a block of this update. Where the stored clocks end there is a block's start
            // already, also for a block sent again with more on it.
            let block = self.update.block_at(Wid::new(client, clock));
            let inside = |block: &&WireBlock| {
                clock > self.end(client)
                    && block.id.clock < clock
                    && self.update.block_at(before) == Some(*block)
            };
            let Some(block) = block.filter(inside) else {
                return Ok(());
            };
            let (place, parent) = places.get(&block.id).copied().unwrap_or_default();
            self.staged
                .cut_starts
                .push((Wid::new(client, clock), parent));
            (u64::from(block.len), place)
        };
        if let Some(place) = place {
            self.added.entry(place).or_default().cuts += 1;
            self.staged.places.push(place);
        }
        self.spend(copied.saturating_mul(times), list.saturating_mul(times))
    }
}
