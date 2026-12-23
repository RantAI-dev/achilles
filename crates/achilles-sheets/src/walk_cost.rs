//! The blocks yrs may walk to find the place of each new block: those of the same list, or of the
//! same key of a map, deleted ones too.

use std::collections::HashMap;
use std::sync::Arc;

use achilles_crdt::{NominalPlace, PlaceIndex, Resolution, Wid, WireBlock, WireUpdate};

use crate::test_support::count_steps;

/// Copied items that one walked block costs.
const COPIES_PER_STEP: u64 = 20;

/// A list, or one key of a map: the parent's id or the root's name, then the key.
type Place = (Result<Wid, Arc<str>>, Option<Arc<str>>);

/// Whether the document does not hold this block yet.
pub(crate) fn is_new(index: &PlaceIndex, block: &WireBlock) -> bool {
    block.end_clock() > index.known_clock(block.id.client)
}

#[derive(Default)]
struct Count {
    new: u64,
    stored: u64,
}

/// The places an update adds blocks to.
pub(crate) struct Places(HashMap<Place, Count>);

impl Places {
    /// `resolution` holds the place of each block of `update`, in the same order.
    pub(crate) fn of(index: &PlaceIndex, update: &WireUpdate, resolution: &Resolution) -> Self {
        let mut places: HashMap<Place, Count> = HashMap::new();
        for (block, resolved) in update.iter_blocks().zip(resolution.blocks()) {
            if is_new(index, block)
                && let Some(place) = place(&resolved.nominal)
            {
                places.entry(place).or_default().new += 1;
            }
        }
        Self(places)
    }

    /// The cost if every place held `list` blocks, which is as many as any can.
    pub(crate) fn most(&self, list: u64) -> u64 {
        let new: u64 = self.0.values().map(|count| count.new).sum();
        new.saturating_mul(list).saturating_mul(COPIES_PER_STEP)
    }

    /// Each new block may walk every block of its place, the update's own included.
    pub(crate) fn cost(mut self, index: &PlaceIndex, stored: &WireUpdate) -> u64 {
        for block in stored.iter_blocks() {
            count_steps(1);
            if let Some(place) = index.nominal_at(block.id).as_ref().and_then(place)
                && let Some(count) = self.0.get_mut(&place)
            {
                count.stored += 1;
            }
        }
        self.0.values().fold(0, |sum: u64, count| {
            let held = count.stored.saturating_add(count.new);
            let walked = count.new.saturating_mul(held);
            sum.saturating_add(walked.saturating_mul(COPIES_PER_STEP))
        })
    }
}

fn place(nominal: &NominalPlace) -> Option<Place> {
    match nominal {
        NominalPlace::Root { name, key } => Some((Err(name.clone()), key.clone())),
        NominalPlace::Child { parent, key } => Some((Ok(*parent), key.clone())),
        NominalPlace::Collected => None,
    }
}
