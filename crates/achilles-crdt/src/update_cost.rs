//! The bound on what one update may cost to apply while the room is held, counted before the
//! apply and from the update alone. The unit is one copied item, and the count is of the work
//! yrs does: what a split copies, the block list entries moved when blocks are split and joined,
//! and the blocks walked to place each new one.
//!
//! A deleted nested type takes all it holds with it, which is counted as if the update named it.

use std::collections::{HashMap, HashSet};

use crate::places::{NominalPlace, PlaceIndex, Resolution};
use crate::wire::{Wid, WireBlock, WireContent, WireUpdate};

mod cuts;
mod deletes;
mod index;
mod joins;
mod reach;
mod walks;

pub use index::{BlockIndex, StagedBlocks};
use index::{ClientBlocks, Left, Start, keyed, last_id, parent_of};
use reach::Reach;

/// Block list entries that move in the time one item is copied.
const MOVES_PER_COPY: u64 = 16;
/// Copied items that one walked block costs.
const COPIES_PER_STEP: u64 = 20;
/// Characters of a string that are copied in the time one item is.
const CHARS_PER_COPY: u64 = 64;

/// The update costs more than the limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the update costs too much to apply")]
pub struct UpdateTooCostly;

/// A block the document does not hold yet.
struct New<'a> {
    block: &'a WireBlock,
    /// Its first new clock. yrs skips the clocks the document holds.
    start: u32,
    /// The left origin yrs integrates it with: for a block the document holds the start of, the
    /// last clock it holds.
    origin: Option<Wid>,
    left: Left,
    place: Option<u64>,
    /// The nested type it is in.
    parent: Option<Wid>,
    keyed: bool,
    /// Whether this apply leaves its first clock deleted, and its last one. Entries of one key
    /// count as deleted: all but one are.
    deleted: bool,
    deleted_last: bool,
    /// Whether a type it is in is deleted, so that yrs collects it.
    collected: bool,
}

impl New<'_> {
    fn id(&self) -> Wid {
        Wid::new(self.block.id.client, self.start)
    }

    /// The origin it shares with the blocks yrs may walk to place it.
    fn shared(&self) -> Option<Left> {
        self.left.shared(self.id())
    }

    fn right(&self) -> Option<Wid> {
        self.block.item().and_then(|item| item.right_origin)
    }
}

/// The new blocks and cuts of one place.
#[derive(Default)]
struct Added {
    new: u64,
    cuts: u64,
}

struct Count<'a, F> {
    blocks: &'a BlockIndex,
    places: &'a PlaceIndex,
    update: &'a WireUpdate,
    copied: F,
    limit: u64,
    copies: u64,
    moved: u64,
    /// The bytes of strings copied, kept whole so that short ones are not each rounded to none.
    chars: u64,
    /// The length, once the update is in, of the block list of each client the update names.
    lists: HashMap<u64, u64>,
    added: HashMap<u64, Added>,
    reach: Reach,
    staged: StagedBlocks,
}

/// Counts what `update` costs to apply, and gives what it adds to `blocks` if that is at most
/// `limit`. `resolution` holds the place of each block of the update, `places` those the document
/// holds, and `copied` answers how many items a cut of the stored block with this id copies.
///
/// The work of the count grows with the update and, for a delete range, with the blocks in it
/// until the limit is passed.
pub fn check_update_cost(
    blocks: &BlockIndex,
    places: &PlaceIndex,
    update: &WireUpdate,
    resolution: &Resolution,
    limit: u64,
    copied: impl Fn(Wid) -> u64,
) -> Result<StagedBlocks, UpdateTooCostly> {
    let mut count = Count {
        blocks,
        places,
        update,
        copied,
        limit,
        copies: 0,
        moved: 0,
        chars: 0,
        lists: HashMap::new(),
        added: HashMap::new(),
        reach: Reach::default(),
        staged: StagedBlocks::default(),
    };
    count.lists();
    let mut new = count.new_blocks(resolution);
    count.reach = count.reach(&new);
    count.delete_lists();
    count.collect(&mut new);
    count.cuts(&new)?;
    count.deletes()?;
    count.walks(&new)?;
    count.joins(&new)?;
    #[cfg(test)]
    {
        count.staged.cost = count.cost();
        count.staged.clients_read = count.lists.len();
    }
    Ok(count.staged)
}

impl<'a, F: Fn(Wid) -> u64> Count<'a, F> {
    fn spend(&mut self, copies: u64, moved: u64) -> Result<(), UpdateTooCostly> {
        self.copies = self.copies.saturating_add(copies);
        self.moved = self.moved.saturating_add(moved);
        if self.cost() > self.limit {
            return Err(UpdateTooCostly);
        }
        Ok(())
    }

    /// Copies `bytes` of strings.
    fn spend_chars(&mut self, bytes: u64) -> Result<(), UpdateTooCostly> {
        self.chars = self.chars.saturating_add(bytes);
        self.spend(0, 0)
    }

    fn cost(&self) -> u64 {
        let moves = self.moved / MOVES_PER_COPY;
        let chars = self.chars / CHARS_PER_COPY;
        self.copies.saturating_add(moves).saturating_add(chars)
    }

    fn client(&self, client: u64) -> Option<&'a ClientBlocks> {
        self.blocks.clients.get(&client)
    }

    fn end(&self, client: u64) -> u32 {
        self.client(client).map_or(0, |held| held.end)
    }

    fn stored_list(&self, client: u64) -> u64 {
        self.client(client)
            .map_or(0, |held| held.starts.len() as u64)
    }

    fn list(&self, client: u64) -> u64 {
        let named = self.lists.get(&client).copied();
        named.unwrap_or_else(|| self.stored_list(client))
    }

    fn grow_list(&mut self, client: u64, blocks: u64) {
        let list = self.list(client).saturating_add(blocks);
        self.lists.insert(client, list);
    }

    fn lists(&mut self) {
        let update = self.update;
        for entry in &update.clients {
            self.grow_list(entry.client, entry.blocks.len() as u64);
        }
    }

    /// A delete range adds at most a cut at each end.
    fn delete_lists(&mut self) {
        let ranges = std::mem::take(&mut self.reach.ranges);
        for (&client, ranges) in &ranges {
            self.grow_list(client, 2 * ranges.len() as u64);
        }
        self.reach.ranges = ranges;
    }

    /// Marks the new blocks that are in a deleted type, however deep.
    fn collect(&self, new: &mut [New<'_>]) {
        let types: HashMap<Wid, Option<Wid>> =
            new.iter().map(|new| (new.block.id, new.parent)).collect();
        for new in new {
            let mut parent = new.parent;
            // Short: the resolution refuses a new type nested past `MAX_NEW_TYPE_DEPTH`.
            let mut seen = HashSet::new();
            while let Some(held) = parent.filter(|held| seen.insert(*held)) {
                if self.reach.contains(held) || self.blocks.deleted(held) {
                    new.collected = true;
                    break;
                }
                parent = match types.get(&held) {
                    Some(&above) => above,
                    None => self.places.nominal_at(held).as_ref().and_then(parent_of),
                };
            }
        }
    }

    /// The blocks the update adds, in wire order, and stages them.
    fn new_blocks(&mut self, resolution: &Resolution) -> Vec<New<'a>> {
        let mut new = Vec::new();
        let update = self.update;
        for (block, resolved) in update.iter_blocks().zip(resolution.blocks()) {
            let end = self.end(block.id.client);
            if block.end_clock() <= end {
                continue;
            }
            let start = block.id.clock.max(end);
            let place = self.blocks.place_key(&resolved.nominal);
            let keyed = keyed(&resolved.nominal);
            if let Some(place) = place {
                self.added.entry(place).or_default().new += 1;
                self.staged.places.push(place);
                if keyed {
                    if parent_of(&resolved.nominal).is_some() {
                        self.staged.keys.push(Wid::new(block.id.client, start));
                    }
                    self.staged.entries.push((place, last_id(block)));
                }
            }
            let trimmed = start > block.id.clock;
            let left = if trimmed {
                Left::Prev
            } else {
                Left::of(block, place)
            };
            let parent = block.item().and_then(|_| parent_of(&resolved.nominal));
            let origin = if trimmed {
                Some(Wid::new(block.id.client, start - 1))
            } else {
                block.item().and_then(|item| item.origin)
            };
            let id = Wid::new(block.id.client, start);
            let right = block.item().and_then(|item| item.right_origin);
            self.staged.starts.push((id, Start { left, right }, parent));
            self.staged.ends.push((block.id.client, block.end_clock()));
            // yrs deletes a block of deleted content as it takes it in, named or not.
            let content = block.item().map(|item| &item.content);
            let born_deleted = keyed || matches!(content, Some(WireContent::Deleted));
            let named = |clock| self.update.delete_contains(block.id.client, clock);
            let deleted = born_deleted || named(start);
            let deleted_last = born_deleted || named(block.end_clock().saturating_sub(1));
            let collected = block.item().is_none() || resolved.exact == NominalPlace::Collected;
            new.push(New {
                block,
                start,
                origin,
                left,
                place,
                parent,
                keyed,
                deleted,
                deleted_last,
                collected,
            });
        }
        new
    }
}

#[cfg(test)]
mod tests;
