//! The bound on what one update may cost to apply while the room is held, counted before the
//! apply and from the update alone. The unit is one copied item, and the count is of the work
//! yrs does: what a split copies, the block list entries moved when blocks are split and joined,
//! and the blocks walked to place each new one.
//!
//! What a deleted nested type takes with it is not counted: a handler that lets structure be
//! deleted has to bound that itself.

use std::collections::HashMap;

use crate::places::{NominalPlace, PlaceIndex, Resolution};
use crate::wire::{Wid, WireBlock, WireContent, WireUpdate};

mod cuts;
mod deletes;
mod index;
mod joins;
mod walks;

pub use index::{BlockIndex, StagedBlocks};
use index::{ClientBlocks, follows, keyed, last_id};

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
    place: Option<u64>,
    keyed: bool,
    /// Whether this apply leaves its first clock deleted, and its last one. Entries of one key
    /// count as deleted: all but one are.
    deleted: bool,
    deleted_last: bool,
    /// Whether its parent is deleted, so that yrs collects it.
    collected: bool,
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
    /// The length, once the update is in, of the block list of each client the update names.
    lists: HashMap<u64, u64>,
    added: HashMap<u64, Added>,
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
        lists: HashMap::new(),
        added: HashMap::new(),
        staged: StagedBlocks::default(),
    };
    count.lists();
    let new = count.new_blocks(resolution);
    count.cuts(&new)?;
    count.deletes()?;
    count.walks(&new)?;
    count.joins(&new)?;
    #[cfg(test)]
    {
        count.staged.cost = count.copies + count.moved / MOVES_PER_COPY;
        count.staged.clients_read = count.lists.len();
    }
    Ok(count.staged)
}

impl<'a, F: Fn(Wid) -> u64> Count<'a, F> {
    fn spend(&mut self, copies: u64, moved: u64) -> Result<(), UpdateTooCostly> {
        self.copies = self.copies.saturating_add(copies);
        self.moved = self.moved.saturating_add(moved);
        if self.copies.saturating_add(self.moved / MOVES_PER_COPY) > self.limit {
            return Err(UpdateTooCostly);
        }
        Ok(())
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
        // A delete range adds at most a cut at each end.
        for entry in &update.delete_set {
            self.grow_list(entry.client, 2 * entry.ranges.len() as u64);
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
                    self.staged.entries.push((place, last_id(block)));
                }
            }
            let trimmed = start > block.id.clock;
            let follows = trimmed || follows(block);
            let origin = if trimmed {
                Some(Wid::new(block.id.client, start - 1))
            } else {
                block.item().and_then(|item| item.origin)
            };
            self.staged.starts.push((block.id.client, start, follows));
            self.staged.ends.push((block.id.client, block.end_clock()));
            // yrs deletes a block of deleted content as it takes it in, named or not.
            let content = block.item().map(|item| &item.content);
            let born_deleted = keyed || matches!(content, Some(WireContent::Deleted));
            let named = |clock| self.update.delete_contains(block.id.client, clock);
            let deleted = born_deleted || named(start);
            let deleted_last = born_deleted || named(block.end_clock().saturating_sub(1));
            let collected = block.item().is_none()
                || resolved.exact == NominalPlace::Collected
                || matches!(
                    &resolved.nominal,
                    NominalPlace::Child { parent, .. }
                        if self.update.delete_contains(parent.client, parent.clock)
                );
            new.push(New {
                block,
                start,
                origin,
                place,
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
