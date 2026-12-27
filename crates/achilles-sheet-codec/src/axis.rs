//! Positions on one axis. Built once, then every lookup is one step, however long the axis is.

use std::collections::HashMap;

use crate::Axis;

/// The ids of an axis by their place in its list, deleted ones included.
#[derive(Debug, Default)]
pub(crate) struct AxisIndex<'a> {
    place: HashMap<&'a str, u32>,
    /// The live ids in places `0..=i`.
    live_to: Vec<u32>,
}

impl<'a> AxisIndex<'a> {
    pub(crate) fn new(axis: &'a [Axis]) -> Self {
        let mut index = Self {
            place: HashMap::with_capacity(axis.len()),
            live_to: Vec::with_capacity(axis.len()),
        };
        let mut live = 0;
        for (place, id) in (0_u32..).zip(axis) {
            live += u32::from(id.live);
            index.live_to.push(live);
            index.place.entry(&id.id).or_insert(place);
        }
        index
    }

    pub(crate) fn live(&self) -> u32 {
        self.live_to.last().copied().unwrap_or(0)
    }

    fn len(&self) -> u32 {
        u32::try_from(self.live_to.len()).unwrap_or(u32::MAX)
    }

    pub(crate) fn place(&self, id: &str) -> Option<u32> {
        self.place.get(id).copied()
    }

    /// The place of the `n`-th live id, counted from 1; past the live ids, the places go on after
    /// the list.
    pub(crate) fn place_of_number(&self, n: u32) -> u32 {
        match n.checked_sub(self.live() + 1) {
            Some(past) => self.len().saturating_add(past),
            None => {
                let place = self.live_to.partition_point(|live| *live < n);
                u32::try_from(place).unwrap_or(u32::MAX)
            }
        }
    }

    /// The numbers of a range by the places of its ends, in either order: they move inwards past
    /// deleted ids, and the range is gone when they cross.
    pub(crate) fn span(&self, first: u32, last: u32) -> Option<(u32, u32)> {
        let low = self.live_before(first.min(last)).saturating_add(1);
        let high = self.live_through(first.max(last));
        (low <= high).then_some((low, high))
    }

    /// The live ids up to and including `place`. A place past the list counts as live.
    pub(crate) fn live_through(&self, place: u32) -> u32 {
        match self.live_to.get(place as usize) {
            Some(live) => *live,
            None => self
                .live()
                .saturating_add(place - self.len())
                .saturating_add(1),
        }
    }

    /// The live ids before `place`.
    pub(crate) fn live_before(&self, place: u32) -> u32 {
        place
            .checked_sub(1)
            .map_or(0, |last| self.live_through(last))
    }

    /// The 1-based number of a live id.
    pub(crate) fn number(&self, id: &str) -> Option<u32> {
        let place = self.place(id)?;
        let number = self.live_through(place);
        (number > self.live_before(place)).then_some(number)
    }

    /// The number of the last live id at or before `id`, 0 when there is none: where the far end
    /// of a merge or an array moves to.
    pub(crate) fn number_at_or_before(&self, id: &str) -> Option<u32> {
        self.place(id).map(|place| self.live_through(place))
    }
}
