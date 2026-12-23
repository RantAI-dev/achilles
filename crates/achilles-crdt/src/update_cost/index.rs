//! What a room knows about the blocks of its document, so that the cost of an update is counted
//! from the update alone.

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{BuildHasher, RandomState};

use yrs::{Doc, IdSet, ReadTxn, StateVector, Transact};

use crate::handler::HandlerViolation;
use crate::places::{NominalPlace, Resolution, resolve_build};
use crate::wire::{Wid, WireBlock, WireUpdate};

/// An index this far above its document is built again before an update is refused.
const DRIFT_RECOUNT: usize = 1_000;

/// What a block's left origin says about where it sits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Left {
    /// Written right after the clock before it. yrs may have joined it to that block.
    Prev,
    After(Wid),
    /// No left origin: written at the start of this place.
    Front(u64),
    /// A collected block, which yrs joins to any collected neighbour.
    Collected,
    /// No left origin and no place.
    Nowhere,
}

impl Left {
    pub(super) fn of(block: &WireBlock, place: Option<u64>) -> Self {
        let Some(item) = block.item() else {
            return Self::Collected;
        };
        match item.origin {
            Some(origin) if Some(origin) == before(block.id) => Self::Prev,
            Some(origin) => Self::After(origin),
            None => place.map_or(Self::Nowhere, Self::Front),
        }
    }

    /// Whether yrs could join a block with this origin to the one before it in its client's list.
    pub(super) fn follows(self) -> bool {
        matches!(self, Self::Prev | Self::Collected)
    }

    /// The origin that blocks share who start to walk at the same place, for the block at `id`.
    pub(super) fn shared(self, id: Wid) -> Option<Self> {
        match self {
            Self::Prev => before(id).map(Self::After),
            Self::After(_) | Self::Front(_) => Some(self),
            Self::Collected | Self::Nowhere => None,
        }
    }
}

fn before(id: Wid) -> Option<Wid> {
    let clock = id.clock.checked_sub(1)?;
    Some(Wid::new(id.client, clock))
}

/// One block: its left origin and its right origin.
#[derive(Debug, Clone, Copy)]
pub(super) struct Start {
    pub(super) left: Left,
    pub(super) right: Option<Wid>,
}

/// The blocks of one client.
#[derive(Debug, Clone, Default)]
pub(super) struct ClientBlocks {
    /// Each block by its first clock. A block yrs has joined to the one before stays.
    pub(super) starts: BTreeMap<u32, Start>,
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
/// one. What it holds as deleted is exact: the commit takes what the apply deleted.
#[derive(Debug, Clone, Default)]
pub struct BlockIndex {
    hasher: RandomState,
    pub(super) clients: HashMap<u64, ClientBlocks>,
    /// The blocks of each list and map key, deleted ones too, by the hash of the place. Two places
    /// on one number only raise the count.
    pub(super) places: HashMap<u64, u32>,
    /// The blocks of each origin: `After` for those not written right after the clock before
    /// them, `Front` for those without a left origin.
    followers: HashMap<Left, Vec<Wid>>,
    /// The first clock of each block of a nested type, by the type.
    pub(super) children: BTreeSet<(Wid, Wid)>,
    /// The first clock of each block of a nested type that is an entry of a map key.
    pub(super) keys: HashSet<Wid>,
    /// The last entry of each map key that was seen not deleted.
    live: HashMap<u64, Wid>,
    drift: usize,
}

/// What one checked update adds to the index, committed after its apply.
#[derive(Debug, Default)]
pub struct StagedBlocks {
    /// The new blocks, each with its parent.
    pub(super) starts: Vec<(Wid, Start, Option<Wid>)>,
    /// Where a stored block or a new one is split, with the parent of the block.
    pub(super) cut_starts: Vec<(Wid, Option<Wid>)>,
    pub(super) ends: Vec<(u64, u32)>,
    pub(super) places: Vec<u64>,
    /// The new map entries, by place.
    pub(super) entries: Vec<(u64, Wid)>,
    /// The new blocks that are entries of a key in a nested map.
    pub(super) keys: Vec<Wid>,
    pub(super) deleted: Vec<(u64, u32, u32)>,
    /// How many blocks yrs may join away in this apply.
    pub(super) joinable: usize,
    pub(super) cost: u64,
    #[cfg(test)]
    pub(super) clients_read: usize,
    /// The steps charged to place each new block, by its first new clock.
    #[cfg(test)]
    pub(super) walks: Vec<(Wid, u64)>,
}

impl StagedBlocks {
    /// What the count found the update costs to apply, in copied items.
    pub fn cost(&self) -> u64 {
        self.cost
    }
}

pub(super) fn keyed(place: &NominalPlace) -> bool {
    matches!(
        place,
        NominalPlace::Root { key: Some(_), .. } | NominalPlace::Child { key: Some(_), .. }
    )
}

pub(super) fn parent_of(place: &NominalPlace) -> Option<Wid> {
    match place {
        NominalPlace::Child { parent, .. } => Some(*parent),
        NominalPlace::Root { .. } | NominalPlace::Collected => None,
    }
}

pub(super) fn last_id(block: &WireBlock) -> Wid {
    Wid::new(block.id.client, block.end_clock().saturating_sub(1))
}

impl BlockIndex {
    /// The index of a document, from the whole of it as one update and the places of its blocks.
    pub fn build(document: &WireUpdate, resolution: &Resolution) -> Self {
        Self::default().fill(document, resolution)
    }

    /// A new build that names each place as this index does, so that the two can be compared.
    #[cfg(test)]
    pub(super) fn built_again(&self, document: &WireUpdate, resolution: &Resolution) -> Self {
        let empty = Self {
            hasher: self.hasher.clone(),
            ..Self::default()
        };
        empty.fill(document, resolution)
    }

    fn fill(mut self, document: &WireUpdate, resolution: &Resolution) -> Self {
        let index = &mut self;
        for entry in &document.delete_set {
            let client = index.clients.entry(entry.client).or_default();
            for range in entry.ranges.iter().filter(|range| !range.is_empty()) {
                client.delete(range.start, range.end);
            }
        }
        for (block, resolved) in document.iter_blocks().zip(resolution.blocks()) {
            let place = index.place_key(&resolved.nominal);
            let start = Start {
                left: Left::of(block, place),
                right: block.item().and_then(|item| item.right_origin),
            };
            let parent = block.item().and_then(|_| parent_of(&resolved.nominal));
            index.insert_start(block.id, start, parent);
            let client = index.clients.entry(block.id.client).or_default();
            client.end = client.end.max(block.end_clock());
            if let Some(place) = place {
                *index.places.entry(place).or_default() += 1;
                if keyed(&resolved.nominal) {
                    if parent_of(&resolved.nominal).is_some() {
                        index.keys.insert(block.id);
                    }
                    index.see_entry(place, last_id(block));
                }
            }
        }
        self
    }

    /// Adds a block unless one starts there already.
    fn insert_start(&mut self, id: Wid, start: Start, parent: Option<Wid>) -> bool {
        let held = self.clients.entry(id.client).or_default();
        let Entry::Vacant(slot) = held.starts.entry(id.clock) else {
            return false;
        };
        slot.insert(start);
        if matches!(start.left, Left::After(_) | Left::Front(_)) {
            self.followers.entry(start.left).or_default().push(id);
        }
        if let Some(parent) = parent {
            self.children.insert((parent, id));
        }
        true
    }

    /// Whether the clock after `id` is stored with `id` as its left origin.
    fn followed_by_next(&self, id: Wid) -> bool {
        let Some(held) = self.clients.get(&id.client) else {
            return false;
        };
        id.clock.checked_add(1).is_some_and(|next| {
            next < held.end
                && held
                    .starts
                    .get(&next)
                    .is_none_or(|start| start.left == Left::Prev)
        })
    }

    /// The stored blocks, and pieces of them, whose left origin is `origin`.
    pub(super) fn followers(&self, origin: Left) -> u64 {
        let listed = self.followers.get(&origin).map_or(0, Vec::len);
        let next = matches!(origin, Left::After(id) if self.followed_by_next(id));
        listed as u64 + u64::from(next)
    }

    /// Those blocks, each by its first clock.
    pub(super) fn blocks_after(&self, origin: Left) -> impl Iterator<Item = Wid> + '_ {
        let next = match origin {
            Left::After(id) if self.followed_by_next(id) => {
                Some(Wid::new(id.client, id.clock.saturating_add(1)))
            }
            _ => None,
        };
        let listed = self.followers.get(&origin).into_iter().flatten();
        listed.copied().chain(next)
    }

    /// The origin of the stored clock `id`: inside a block, the clock before it.
    pub(super) fn origin_at(&self, id: Wid) -> Option<Left> {
        let start = self.clients.get(&id.client)?.starts.get(&id.clock);
        start.map_or(Left::Prev, |start| start.left).shared(id)
    }

    /// The right origin of the stored clock `id`, which every piece of its block keeps.
    pub(super) fn right_at(&self, id: Wid) -> Option<Wid> {
        let starts = &self.clients.get(&id.client)?.starts;
        starts.range(..=id.clock).next_back()?.1.right
    }

    /// The clock after the block that starts at `id`.
    pub(super) fn block_end(&self, id: Wid) -> u32 {
        let Some(held) = self.clients.get(&id.client) else {
            return id.clock;
        };
        let after = id.clock.saturating_add(1);
        let next = held.starts.range(after..).next();
        next.map_or(held.end, |(&clock, _)| clock.min(held.end))
    }

    /// Whether `parent` is a nested type with blocks of its own.
    pub(super) fn has_children(&self, parent: Wid) -> bool {
        let from = (parent, Wid::new(0, 0));
        let first = self.children.range(from..).next();
        first.is_some_and(|&(held, _)| held == parent)
    }

    fn see_entry(&mut self, place: u64, id: Wid) {
        if !self.deleted(id) {
            self.live.insert(place, id);
        }
    }

    pub(super) fn deleted(&self, id: Wid) -> bool {
        let end = id.clock.saturating_add(1);
        let held = self.clients.get(&id.client);
        held.is_some_and(|held| held.wholly_deleted(id.clock, end))
    }

    /// The entry a map key shows, which a new entry of the key makes yrs delete.
    pub(super) fn live(&self, place: u64) -> Option<Wid> {
        let held = self.live.get(&place).copied();
        held.filter(|&id| !self.deleted(id))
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
    /// document that large without building one. The clocks added are far past any it holds, so
    /// that later writes do not land among them.
    #[cfg(feature = "test-support")]
    pub fn lengthen_lists(&mut self, blocks: u32) {
        for client in self.clients.values_mut() {
            let past = 1_u32 << 31;
            let start = Start {
                left: Left::Nowhere,
                right: None,
            };
            let more = (0..blocks).map(|at| (past.saturating_add(at), start));
            client.starts.extend(more);
        }
    }

    /// Brings the index up to the document after the apply of the update that staged this.
    /// `deleted` is what the apply deleted, which yrs knows: it also deletes entries that no
    /// delete range names.
    pub fn commit(&mut self, staged: StagedBlocks, deleted: &IdSet) {
        for (id, start, parent) in staged.starts {
            if self.insert_start(id, start, parent) {
                self.drift = self.drift.saturating_add(1);
            }
        }
        let mut cuts = staged.cut_starts;
        cuts.sort_unstable_by_key(|&(id, _)| id);
        for (id, parent) in cuts {
            // A piece keeps what its block had.
            let held = self.clients.get(&id.client);
            let block = held.and_then(|held| held.starts.range(..id.clock).next_back());
            let Some((_, &block)) = block else {
                continue;
            };
            let left = if block.left == Left::Collected {
                Left::Collected
            } else {
                Left::Prev
            };
            let piece = Start { left, ..block };
            if self.insert_start(id, piece, parent) {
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
        for (client, ranges) in deleted.iter() {
            let held = self.clients.entry(client.get()).or_default();
            for range in ranges.iter().filter(|range| !range.is_empty()) {
                held.delete(range.start, range.end);
            }
        }
        self.keys.extend(staged.keys);
        for (place, id) in staged.entries {
            self.see_entry(place, id);
        }
        self.drift = self.drift.saturating_add(staged.joinable);
    }

    /// How far above the document's blocks a count of this index may be: the blocks added since
    /// it was built and those yrs may have joined since. A new build takes it back to 0.
    pub fn drift(&self) -> usize {
        self.drift
    }

    /// Builds the index again from `doc` where it has run far enough ahead of it, which a caller
    /// does before it refuses an update on its count. Gives the blocks read, or `None` where the
    /// index is near enough.
    pub fn recount(&mut self, doc: &Doc) -> Result<Option<usize>, HandlerViolation> {
        if self.drift < DRIFT_RECOUNT {
            return Ok(None);
        }
        let bytes = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default());
        let wire = WireUpdate::decode(&bytes).map_err(|_| HandlerViolation::Structural)?;
        let (_, resolution) = resolve_build(doc, &wire)?;
        *self = Self::build(&wire, &resolution);
        Ok(Some(wire.iter_blocks().count()))
    }
}
