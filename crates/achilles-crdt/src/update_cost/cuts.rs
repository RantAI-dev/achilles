//! The splits of an update.

use std::collections::HashMap;

use super::{Count, New, UpdateTooCostly};
use crate::wire::{Wid, WireBlock};

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// The splits of the update: at both ends of each delete range, and where an origin of a new
    /// block points between two clocks. Each place is split once. An end of a delete range that
    /// splits nothing may join the blocks on its two sides instead.
    pub(super) fn cuts(&mut self, new: &[New<'_>]) -> Result<(), UpdateTooCostly> {
        // The point, how often it is paid, and whether a delete range ends there.
        let mut cuts: HashMap<(u64, u32), (u64, bool)> = HashMap::new();
        for entry in &self.update.delete_set {
            let held = self.client(entry.client);
            for range in entry.ranges.iter().filter(|range| !range.is_empty()) {
                if held.is_some_and(|held| held.wholly_deleted(range.start, range.end)) {
                    continue;
                }
                cuts.insert((entry.client, range.start), (1, true));
                cuts.insert((entry.client, range.end), (1, true));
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
        let places: HashMap<Wid, u64> = new
            .iter()
            .filter_map(|new| Some((new.block.id, new.place?)))
            .collect();
        for ((client, clock), (times, delete)) in cuts {
            self.cut(client, clock, times, delete, &places)?;
        }
        Ok(())
    }

    /// The split between `clock - 1` and `clock`, unless a block surely starts there already.
    fn cut(
        &mut self,
        client: u64,
        clock: u32,
        times: u64,
        delete: bool,
        places: &HashMap<Wid, u64>,
    ) -> Result<(), UpdateTooCostly> {
        let Some(before) = clock.checked_sub(1) else {
            return Ok(());
        };
        let before = Wid::new(client, before);
        let list = self.list(client);
        let (copied, place) = if clock < self.end(client) {
            let held = self.client(client);
            let start = held.and_then(|held| held.starts.get(&clock));
            // Collected blocks join whatever they were written after.
            if start == Some(&false) {
                return self.spend(0, if delete { list } else { 0 });
            }
            let place = start.is_none().then(|| {
                let nominal = self.places.nominal_at(before);
                nominal.and_then(|nominal| self.blocks.place_key(&nominal))
            });
            if start.is_none() {
                self.staged.starts.push((client, clock, true));
            }
            ((self.copied)(before), place.flatten())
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
            self.staged.starts.push((client, clock, true));
            (u64::from(block.len), places.get(&block.id).copied())
        };
        if let Some(place) = place {
            self.added.entry(place).or_default().cuts += 1;
            self.staged.places.push(place);
        }
        self.spend(copied.saturating_mul(times), list.saturating_mul(times))
    }
}
