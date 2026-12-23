//! The copies and moves of the splits one update makes in yrs. A delete range cuts the live block it
//! starts in and the one it ends in, and a new block cuts where its origins point. Each cut copies
//! that block, which lies in one batch, and moves the tail of its client's block list.

use std::collections::BTreeMap;

use achilles_crdt::{NominalPlace, PlaceIndex, Wid, WireUpdate};

use crate::room_state::Slot;
use crate::schema::Node;
use crate::test_support::count_steps;
use crate::walk_cost::is_new;

/// Block list entries that move in the time one item is copied.
const MOVES_PER_COPY: u64 = 16;

/// One block cut in two: the batch or new block it lies in and that one's length, if any.
type Cut = Option<(Wid, u64)>;

#[derive(Clone, Copy, PartialEq)]
enum By {
    Delete,
    Origin,
}

pub(crate) struct Splits<'a> {
    pub(crate) index: &'a PlaceIndex,
    pub(crate) nodes: &'a BTreeMap<Wid, Slot>,
    pub(crate) update: &'a WireUpdate,
}

impl Splits<'_> {
    /// The items copied, plus the list entries moved at `list` entries a cut. `stored` is the whole
    /// document, once it has been read, so that what it has deleted costs what it should.
    pub(crate) fn cost(&self, list: u64, stored: Option<&WireUpdate>) -> u64 {
        let (mut copied, mut cuts) = (0_u64, 0_u64);
        let mut add = |cut: Option<Cut>| {
            if let Some(cut) = cut {
                cuts += 1;
                copied = copied.saturating_add(cut.map_or(0, |(_, len)| len));
            }
        };
        for client in &self.update.delete_set {
            for range in client.ranges.iter().filter(|range| !range.is_empty()) {
                let first = self.cut(client.client, range.start, By::Delete, stored);
                let mut last = self.cut(client.client, range.end, By::Delete, stored);
                // Both ends in one batch copy it about once.
                if let (Some(Some((one, _))), Some(Some((other, len)))) = (first, &mut last)
                    && one == *other
                {
                    *len = 0;
                }
                add(first);
                add(last);
            }
        }
        for block in self.update.iter_blocks() {
            if !is_new(self.index, block) {
                continue;
            }
            let Some(item) = block.item() else {
                continue;
            };
            // A left origin cuts after its id, a right origin before it.
            if let Some(left) = item.origin {
                let after = left.clock.saturating_add(1);
                add(self.cut(left.client, after, By::Origin, stored));
            }
            if let Some(right) = item.right_origin {
                add(self.cut(right.client, right.clock, By::Origin, stored));
            }
        }
        copied.saturating_add(cuts.saturating_mul(list) / MOVES_PER_COPY)
    }

    /// The cut between `clock - 1` and `clock`, or `None` when they surely lie in two blocks
    /// already or are gone.
    fn cut(&self, client: u64, clock: u32, by: By, stored: Option<&WireUpdate>) -> Option<Cut> {
        count_steps(1);
        let before = Wid::new(client, clock.checked_sub(1)?);
        let known = self.index.known_clock(client);
        if clock > known {
            let block = self.update.block_at(before)?;
            let inside = clock < block.end_clock();
            return inside.then(|| Some((block.id, u64::from(block.len))));
        }
        // One block holds one place, and an unseen clock has none.
        let place = self.index.nominal_at(before)?;
        let after = Wid::new(client, clock);
        if self.index.nominal_at(after).as_ref() != Some(&place) {
            return None;
        }
        if let Some(stored) = stored {
            let gone = stored.delete_contains(before.client, before.clock);
            if gone != stored.delete_contains(after.client, after.clock) {
                return None;
            }
            // A deleted block holds no items. An origin still cuts it, a delete does not.
            if gone {
                return (by == By::Origin).then_some(None);
            }
        }
        let NominalPlace::Child { parent, .. } = place else {
            return Some(None);
        };
        Some(
            self.nodes
                .get(&parent)
                .filter(|slot| matches!(slot.node, Node::Batch { .. }))
                .map(|slot| (parent, u64::from(slot.len))),
        )
    }
}

#[cfg(test)]
mod tests;
