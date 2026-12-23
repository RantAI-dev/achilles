//! What the delete of an update reaches. With a nested type yrs deletes all that it holds, so the
//! count takes the same blocks whether an update names them or only their parent.

use std::collections::{BTreeMap, HashSet};
use std::ops::{Bound, Range};

use super::{Count, New};
use crate::wire::Wid;

/// The most a `Wid` can be, to step past all entries of one parent.
const LAST: Wid = Wid {
    client: u64::MAX,
    clock: u32::MAX,
};
const FIRST: Wid = Wid {
    client: 0,
    clock: 0,
};

#[derive(Default)]
pub(super) struct Reach {
    /// The clock ranges the apply deletes, by client, sorted and apart.
    pub(super) ranges: BTreeMap<u64, Vec<Range<u32>>>,
    /// Blocks deleted before this apply, in a type it deletes: yrs collects them now.
    pub(super) stale: Vec<Wid>,
}

impl Reach {
    pub(super) fn contains(&self, id: Wid) -> bool {
        let Some(ranges) = self.ranges.get(&id.client) else {
            return false;
        };
        let after = ranges.partition_point(|range| range.start <= id.clock);
        let before = after.checked_sub(1).and_then(|at| ranges.get(at));
        before.is_some_and(|range| id.clock < range.end)
    }
}

impl<F: Fn(Wid) -> u64> Count<'_, F> {
    /// The named ranges, less those deleted already, and with each type among them or written
    /// over by a new map entry all that it holds. Each type is read once, so the work is at most
    /// that of the delete itself.
    pub(super) fn reach(&self, new: &[New<'_>]) -> Reach {
        let mut reach = Reach::default();
        let mut types = Vec::new();
        for entry in &self.update.delete_set {
            let held = self.client(entry.client);
            for range in entry.ranges.iter().filter(|range| !range.is_empty()) {
                if held.is_some_and(|held| held.wholly_deleted(range.start, range.end)) {
                    continue;
                }
                let ranges = reach.ranges.entry(entry.client).or_default();
                ranges.push(range.clone());
                self.types_in(entry.client, range, &mut types);
            }
        }
        for new in new.iter().filter(|new| new.keyed) {
            let live = new.place.and_then(|place| self.blocks.live(place));
            let unlisted =
                live.filter(|live| !self.update.delete_contains(live.client, live.clock));
            types.extend(unlisted.filter(|&live| self.blocks.has_children(live)));
        }
        if types.is_empty() {
            return reach;
        }
        let mut read = HashSet::new();
        while let Some(parent) = types.pop() {
            if !read.insert(parent) {
                continue;
            }
            let of_parent = (parent, FIRST)..=(parent, LAST);
            for &(_, child) in self.blocks.children.range(of_parent) {
                let end = self.blocks.block_end(child);
                let held = self.client(child.client);
                if held.is_some_and(|held| held.wholly_deleted(child.clock, end)) {
                    reach.stale.push(child);
                    continue;
                }
                let ranges = reach.ranges.entry(child.client).or_default();
                ranges.push(child.clock..end);
                if self.blocks.has_children(child) {
                    types.push(child);
                }
            }
        }
        for (&client, ranges) in &mut reach.ranges {
            let held = self.client(client).map(|held| &held.deleted);
            *ranges = live_parts(std::mem::take(ranges), held);
        }
        reach
    }

    /// Adds the types with blocks of their own among the clocks of `range`.
    fn types_in(&self, client: u64, range: &Range<u32>, types: &mut Vec<Wid>) {
        let mut from = Bound::Included((Wid::new(client, range.start), FIRST));
        while let Some(&(parent, _)) = self.blocks.children.range((from, Bound::Unbounded)).next() {
            if parent.client != client || parent.clock >= range.end {
                return;
            }
            if !self.blocks.deleted(parent) {
                types.push(parent);
            }
            from = Bound::Excluded((parent, LAST));
        }
    }
}

/// The union of `ranges` without what `deleted` holds, which is what yrs still deletes.
fn live_parts(
    mut ranges: Vec<Range<u32>>,
    deleted: Option<&BTreeMap<u32, u32>>,
) -> Vec<Range<u32>> {
    ranges.sort_unstable_by_key(|range| range.start);
    let mut union: Vec<Range<u32>> = Vec::with_capacity(ranges.len());
    for range in ranges {
        match union.last_mut() {
            Some(last) if range.start <= last.end => last.end = last.end.max(range.end),
            _ => union.push(range),
        }
    }
    let Some(deleted) = deleted else {
        return union;
    };
    let mut live = Vec::with_capacity(union.len());
    for range in union {
        let mut start = range.start;
        // A deleted range may begin before this one.
        let held = deleted.range(..=start).next_back();
        if let Some((_, &until)) = held {
            start = start.max(until);
        }
        for (&from, &until) in deleted.range(range.start..range.end) {
            if from > start {
                live.push(start..from);
            }
            start = start.max(until);
        }
        if start < range.end {
            live.push(start..range.end);
        }
    }
    live
}
