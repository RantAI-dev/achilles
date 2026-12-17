//! The open rooms and their caps (W4-3 PR B, plan items 15 and 21): the room count, the bytes the
//! rooms count against the cap across all of them, and one organization's share of those bytes.
//! The manager holds this behind one lock, which is never held across an await.

use std::collections::HashMap;

use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender};
use uuid::Uuid;

use crate::room::RoomMsg;

/// One open room, as the manager sees it.
pub(crate) struct Slot {
    pub(crate) room_id: u64,
    pub(crate) org_id: Uuid,
    pub(crate) tx: UnboundedSender<RoomMsg>,
    /// The bytes this room counts against the caps. Zero until its load is admitted.
    pub(crate) cost: u64,
    /// The room appended at least once since it opened: at shutdown it is drained first.
    pub(crate) dirty: bool,
}

/// The caps the rooms are admitted under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Caps {
    pub(crate) max_rooms: usize,
    pub(crate) byte_cap: u64,
    /// The bytes one organization may hold. A room that would take it past this is refused.
    pub(crate) org_cap: u64,
}

/// The room a join goes to: one that is open, or one that was just opened and must be spawned.
pub(crate) enum Found {
    Open {
        tx: UnboundedSender<RoomMsg>,
    },
    Opened {
        tx: UnboundedSender<RoomMsg>,
        rx: UnboundedReceiver<RoomMsg>,
        room_id: u64,
    },
}

#[derive(Default)]
pub(crate) struct Rooms {
    slots: HashMap<Uuid, Slot>,
    total_cost: u64,
    org_cost: HashMap<Uuid, u64>,
    next_room_id: u64,
    /// Set when shutdown begins, under this lock: no new room opens after it.
    closing: bool,
}

impl Rooms {
    /// Begins shutdown: no new room opens from now on. Decided under the rooms lock, so a
    /// route either opens its room before the shutdown list is taken (and is on it) or is
    /// refused here.
    pub(crate) fn begin_shutdown(&mut self) {
        self.closing = true;
    }

    /// Whether shutdown has begun.
    pub(crate) fn is_closing(&self) -> bool {
        self.closing
    }

    /// The open room of `asset_id`, or a new one when there is none and the room count allows it.
    /// `None` when shutdown has begun or the count is at its cap.
    pub(crate) fn find_or_open(
        &mut self,
        asset_id: Uuid,
        org_id: Uuid,
        max_rooms: usize,
    ) -> Option<Found> {
        if let Some(slot) = self.slots.get(&asset_id) {
            return Some(Found::Open {
                tx: slot.tx.clone(),
            });
        }
        if self.closing || self.slots.len() >= max_rooms {
            return None;
        }
        self.next_room_id += 1;
        let room_id = self.next_room_id;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        self.slots.insert(
            asset_id,
            Slot {
                room_id,
                org_id,
                tx: tx.clone(),
                cost: 0,
                dirty: false,
            },
        );
        Some(Found::Opened { tx, rx, room_id })
    }

    /// Admits a room's cost once its load is in. Refused when the total or the organization's
    /// share would pass its cap; reaching a cap exactly is allowed.
    pub(crate) fn admit_cost(
        &mut self,
        asset_id: Uuid,
        room_id: u64,
        cost: u64,
        caps: Caps,
    ) -> bool {
        let Some(slot) = self
            .slots
            .get(&asset_id)
            .filter(|slot| slot.room_id == room_id)
        else {
            return false;
        };
        let org_id = slot.org_id;
        let org_total = self.org_cost.get(&org_id).copied().unwrap_or(0);
        if self.total_cost.saturating_add(cost) > caps.byte_cap
            || org_total.saturating_add(cost) > caps.org_cap
        {
            return false;
        }
        self.set_cost(asset_id, room_id, cost);
        true
    }

    /// Sets the cost of the room `room_id` of `asset_id`, if it is still open.
    pub(crate) fn set_cost(&mut self, asset_id: Uuid, room_id: u64, cost: u64) {
        let Some(slot) = self
            .slots
            .get_mut(&asset_id)
            .filter(|slot| slot.room_id == room_id)
        else {
            return;
        };
        let previous = std::mem::replace(&mut slot.cost, cost);
        let org_id = slot.org_id;
        self.total_cost = self
            .total_cost
            .saturating_sub(previous)
            .saturating_add(cost);
        let org_total = self
            .org_cost
            .get(&org_id)
            .copied()
            .unwrap_or(0)
            .saturating_sub(previous)
            .saturating_add(cost);
        if org_total == 0 {
            self.org_cost.remove(&org_id);
        } else {
            self.org_cost.insert(org_id, org_total);
        }
    }

    /// Removes the room `room_id` of `asset_id` and its cost. A room that was already replaced by a
    /// newer one for the same asset is left alone.
    pub(crate) fn remove(&mut self, asset_id: Uuid, room_id: u64) {
        if !self
            .slots
            .get(&asset_id)
            .is_some_and(|slot| slot.room_id == room_id)
        {
            return;
        }
        self.set_cost(asset_id, room_id, 0);
        self.slots.remove(&asset_id);
    }

    /// Marks the room dirty: it appended successfully, so at shutdown it drains first.
    pub(crate) fn mark_dirty(&mut self, asset_id: Uuid, room_id: u64) {
        if let Some(slot) = self
            .slots
            .get_mut(&asset_id)
            .filter(|slot| slot.room_id == room_id)
        {
            slot.dirty = true;
        }
    }

    /// Every open room's sender with its dirty flag, for the shutdown that `begin_shutdown`
    /// started.
    pub(crate) fn senders_with_dirty(&self) -> Vec<(Uuid, UnboundedSender<RoomMsg>, bool)> {
        self.slots
            .iter()
            .map(|(asset_id, slot)| (*asset_id, slot.tx.clone(), slot.dirty))
            .collect()
    }

    /// The senders of the open rooms that `pick` accepts, as `(asset, org, sender)`.
    pub(crate) fn senders(
        &self,
        pick: impl Fn(Uuid, Uuid) -> bool,
    ) -> Vec<(Uuid, UnboundedSender<RoomMsg>)> {
        self.slots
            .iter()
            .filter(|(asset_id, slot)| pick(**asset_id, slot.org_id))
            .map(|(asset_id, slot)| (*asset_id, slot.tx.clone()))
            .collect()
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod tests {
    use super::*;

    fn caps(max_rooms: usize, byte_cap: u64, org_cap: u64) -> Caps {
        Caps {
            max_rooms,
            byte_cap,
            org_cap,
        }
    }

    /// The id of the room `find_or_open` opened; `None` when it was refused or was already open.
    fn open(rooms: &mut Rooms, asset: Uuid, org: Uuid, max_rooms: usize) -> Option<u64> {
        match rooms.find_or_open(asset, org, max_rooms)? {
            Found::Opened { room_id, .. } => Some(room_id),
            Found::Open { .. } => None,
        }
    }

    #[test]
    fn a_new_room_past_the_count_cap_is_refused_and_an_open_one_is_still_found() {
        let mut rooms = Rooms::default();
        let (asset, org) = (Uuid::now_v7(), Uuid::now_v7());
        assert!(open(&mut rooms, asset, org, 1).is_some());
        assert!(open(&mut rooms, Uuid::now_v7(), org, 1).is_none());
        assert!(matches!(
            rooms.find_or_open(asset, org, 1),
            Some(Found::Open { .. })
        ));
    }

    #[test]
    fn the_total_cap_refuses_a_room_that_would_pass_it() {
        let mut rooms = Rooms::default();
        let org = Uuid::now_v7();
        let (first, second) = (Uuid::now_v7(), Uuid::now_v7());
        let first_id = open(&mut rooms, first, org, 10).expect("room");
        let second_id = open(&mut rooms, second, Uuid::now_v7(), 10).expect("room");
        let caps = caps(10, 1_000, 1_000);
        assert!(rooms.admit_cost(first, first_id, 600, caps));
        assert!(!rooms.admit_cost(second, second_id, 401, caps));
        assert!(
            rooms.admit_cost(second, second_id, 400, caps),
            "exactly the cap is allowed"
        );
    }

    #[test]
    fn one_org_is_refused_past_its_share_while_another_org_still_fits() {
        let mut rooms = Rooms::default();
        let (org_one, org_two) = (Uuid::now_v7(), Uuid::now_v7());
        let (a, b, c) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let a_id = open(&mut rooms, a, org_one, 10).expect("room");
        let b_id = open(&mut rooms, b, org_one, 10).expect("room");
        let c_id = open(&mut rooms, c, org_two, 10).expect("room");
        let caps = caps(10, 1_000, 500);
        assert!(rooms.admit_cost(a, a_id, 296, caps));
        assert!(
            !rooms.admit_cost(b, b_id, 296, caps),
            "592 is past the 500 share"
        );
        assert!(
            rooms.admit_cost(c, c_id, 296, caps),
            "the other org has its own share"
        );
    }

    #[test]
    #[test]
    fn after_shutdown_begins_no_new_room_opens_but_the_open_one_is_still_found() {
        let mut rooms = Rooms::default();
        let (asset, org) = (Uuid::now_v7(), Uuid::now_v7());
        assert!(open(&mut rooms, asset, org, 10).is_some());
        rooms.begin_shutdown();
        assert!(rooms.is_closing());
        assert!(
            matches!(rooms.find_or_open(asset, org, 10), Some(Found::Open { .. })),
            "the room on shutdown's list is still found"
        );
        assert!(
            rooms.find_or_open(Uuid::now_v7(), org, 10).is_none(),
            "no room opens after shutdown took its list"
        );
    }

    #[test]
    fn a_removed_room_releases_its_cost_and_a_replaced_one_is_not_removed() {
        let mut rooms = Rooms::default();
        let org = Uuid::now_v7();
        let asset = Uuid::now_v7();
        let old_id = open(&mut rooms, asset, org, 10).expect("room");
        rooms.set_cost(asset, old_id, 500);
        rooms.remove(asset, old_id);
        let new_id = open(&mut rooms, asset, org, 10).expect("room");
        assert_ne!(old_id, new_id);
        rooms.set_cost(asset, new_id, 200);
        rooms.remove(asset, old_id);
        assert!(matches!(
            rooms.find_or_open(asset, org, 10),
            Some(Found::Open { .. })
        ));
        let caps = caps(10, 300, 300);
        let other = Uuid::now_v7();
        let other_id = open(&mut rooms, other, org, 10).expect("room");
        assert!(
            !rooms.admit_cost(other, other_id, 200, caps),
            "the new room still costs 200"
        );
        assert!(rooms.admit_cost(other, other_id, 100, caps));
    }
}
