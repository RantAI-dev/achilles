//! What a room knows about the blocks of its document, so that the cost of an update is counted
//! from the update alone.

use std::collections::{BTreeMap, HashMap};
use std::hash::{BuildHasher, RandomState};

use crate::places::{NominalPlace, Resolution};
use crate::wire::{Wid, WireBlock, WireUpdate};

/// The blocks of one client.
#[derive(Debug, Clone, Default)]
pub(super) struct ClientBlocks {
    /// The first clock of each block, and whether it was written right after the clock before it.
    /// yrs may have joined such a block to the one before.
    pub(super) starts: BTreeMap<u32, bool>,
    /// The deleted clock ranges, start to end, none touching another.
    pub(super) deleted: BTreeMap<u32, u32>,
    /// The first clock the document does not hold.
    pub(super) end: u32,
}

impl ClientBlocks {
    pub(super) fn wholly_deleted(&self, start: u32, end: u32) -> bool {
        let held = self.deleted.range(..=start).next_back();
        held.is_some_and(|(_, &until)| until >= end)
    }

    fn delete(&mut self, mut start: u32, mut end: u32) {
        if let Some((&first, &until)) = self.deleted.range(..=start).next_back()
            && until >= start
        {
            start = first;
            end = end.max(until);
        }
        while let Some((&next, &until)) = self.deleted.range(start..=end).next() {
            end = end.max(until);
            self.deleted.remove(&next);
        }
        self.deleted.insert(start, end);
    }
}

/// The blocks of a document. It may count blocks that yrs has since joined or collected, never
/// too few: a block or a cut is added with the update that makes it, and only a new build drops
/// one.
#[derive(Debug, Clone, Default)]
pub struct BlockIndex {
    hasher: RandomState,
    pub(super) clients: HashMap<u64, ClientBlocks>,
    /// The blocks of each list and map key, deleted ones too, by the hash of the place. Two places
    /// on one number only raise the count.
    pub(super) places: HashMap<u64, u32>,
    drift: usize,
}

/// What one checked update adds to the index, committed after its apply.
#[derive(Debug, Default)]
pub struct StagedBlocks {
    pub(super) starts: Vec<(u64, u32, bool)>,
    pub(super) ends: Vec<(u64, u32)>,
    pub(super) places: Vec<u64>,
    pub(super) deleted: Vec<(u64, u32, u32)>,
    /// How many blocks yrs may join away in this apply.
    pub(super) joinable: usize,
    #[cfg(test)]
    pub(super) cost: u64,
}

/// Whether yrs could join this block to the one before it in its client's list.
pub(super) fn follows(block: &WireBlock) -> bool {
    let Some(item) = block.item() else {
        return true;
    };
    let before = block.id.clock.checked_sub(1);
    before.is_some() && item.origin == before.map(|clock| Wid::new(block.id.client, clock))
}

impl BlockIndex {
    /// The index of a document, from the whole of it as one update and the places of its blocks.
    pub fn build(document: &WireUpdate, resolution: &Resolution) -> Self {
        let mut index = Self::default();
        for (block, resolved) in document.iter_blocks().zip(resolution.blocks()) {
            let client = index.clients.entry(block.id.client).or_default();
            client.starts.insert(block.id.clock, follows(block));
            client.end = client.end.max(block.end_clock());
            if let Some(place) = index.place_key(&resolved.nominal) {
                *index.places.entry(place).or_default() += 1;
            }
        }
        for entry in &document.delete_set {
            let client = index.clients.entry(entry.client).or_default();
            for range in entry.ranges.iter().filter(|range| !range.is_empty()) {
                client.delete(range.start, range.end);
            }
        }
        index
    }

    pub(super) fn place_key(&self, place: &NominalPlace) -> Option<u64> {
        match place {
            NominalPlace::Root { name, key } => {
                Some(
                    self.hasher
                        .hash_one((0_u8, name.as_ref(), 0_u32, key.as_deref())),
                )
            }
            NominalPlace::Child { parent, key } => {
                Some(
                    self.hasher
                        .hash_one((parent.client, "", parent.clock, key.as_deref())),
                )
            }
            NominalPlace::Collected => None,
        }
    }

    /// Makes each client's block list `blocks` longer, so that a test can count an update as in a
    /// document that large without building one.
    #[cfg(feature = "test-support")]
    pub fn lengthen_lists(&mut self, blocks: u32) {
        for client in self.clients.values_mut() {
            let past = client.end.saturating_add(1);
            let more = (0..blocks).map(|at| (past.saturating_add(at), false));
            client.starts.extend(more);
        }
    }

    /// Brings the index up to the document after the apply of the update that staged this.
    pub fn commit(&mut self, staged: StagedBlocks) {
        for (client, clock, follows) in staged.starts {
            let starts = &mut self.clients.entry(client).or_default().starts;
            if starts.insert(clock, follows).is_none() {
                self.drift = self.drift.saturating_add(1);
            }
        }
        for (client, end) in staged.ends {
            let held = &mut self.clients.entry(client).or_default().end;
            *held = (*held).max(end);
        }
        for place in staged.places {
            let count = self.places.entry(place).or_default();
            *count = count.saturating_add(1);
        }
        for (client, start, end) in staged.deleted {
            self.clients.entry(client).or_default().delete(start, end);
        }
        self.drift = self.drift.saturating_add(staged.joinable);
    }

    /// How far above the document's blocks a count of this index may be: the blocks added since
    /// it was built and those yrs may have joined since. A new build takes it back to 0.
    pub fn drift(&self) -> usize {
        self.drift
    }
}
