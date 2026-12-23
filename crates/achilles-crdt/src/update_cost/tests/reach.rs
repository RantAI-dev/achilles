//! A delete of a nested type reaches all that the type holds.

use yrs::{Array, ArrayPrelim, ArrayRef, Map, MapPrelim, Out};

use super::encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use super::*;

const SERVER: u64 = 1_000;
const CLIENT: u64 = 5;
/// The blocks that make a block list long enough to see its moves.
const FILLER: u64 = 16_000;

fn filled(build: impl FnOnce(&mut yrs::TransactionMut, ArrayRef)) -> Doc {
    let doc = document(SERVER);
    let filler = doc.get_or_insert_array("filler");
    let top = doc.get_or_insert_array("p");
    let mut txn = doc.transact_mut();
    for _ in 0..FILLER {
        filler.push_front(&mut txn, ArrayPrelim::default());
    }
    build(&mut txn, top);
    drop(txn);
    doc
}

fn list_at(txn: &yrs::TransactionMut, list: &ArrayRef, at: u32) -> ArrayRef {
    match list.get(txn, at) {
        Some(Out::YArray(list)) => list,
        other => panic!("not a list: {other:?}"),
    }
}

/// Three lists, then three in each of them, then two in each of the first of those.
fn nested() -> Doc {
    filled(|txn, top| {
        for _ in 0..3 {
            top.push_back(txn, ArrayPrelim::default());
        }
        for at in 0..3 {
            let list = list_at(txn, &top, at);
            for _ in 0..3 {
                list.push_back(txn, ArrayPrelim::default());
            }
            let child = list_at(txn, &list, 0);
            for _ in 0..2 {
                child.push_back(txn, ArrayPrelim::default());
            }
        }
    })
}

/// A delete of the clocks from `start` on, and nothing else.
fn delete(start: u32, len: u32) -> Vec<u8> {
    let spec = UpdateSpec::default();
    spec.with_deletes(vec![(SERVER, vec![(start, len)])])
        .encode()
}

fn remove_top(doc: &Doc) -> Vec<u8> {
    written(doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("p").remove_range(txn, 0, 3);
    })
}

#[test]
fn a_delete_of_parents_costs_what_naming_all_they_hold_costs() {
    let doc = nested();
    let named = remove_top(&doc);
    let room = Room::load(doc);
    let parents = delete(FILLER as u32, 3);

    assert_eq!(room.cost(&parents), room.cost(&named));
    // The lists below are charged: an empty list in their place costs less.
    let empty = Room::load(filled(|txn, top| {
        for _ in 0..3 {
            top.push_back(txn, ArrayPrelim::default());
        }
    }));
    assert!(room.cost(&parents) > empty.cost(&parents) + FILLER / MOVES_PER_COPY);
}

/// Lists deleted earlier inside a list that is deleted now are collected now, where they lie.
#[test]
fn what_was_deleted_before_in_a_deleted_list_is_charged_a_step_each() {
    let doc = filled(|txn, top| {
        top.push_back(txn, ArrayPrelim::default());
        let list = list_at(txn, &top, 0);
        // Each written before the one before, so yrs does not join them once deleted.
        for _ in 0..3 {
            list.push_front(txn, ArrayPrelim::default());
        }
    });
    {
        let top = doc.get_or_insert_array("p");
        let mut txn = doc.transact_mut();
        list_at(&txn, &top, 0).remove_range(&mut txn, 0, 2);
    }
    let room = Room::load(doc);

    let staged = room
        .check(&delete(FILLER as u32, 1), u64::MAX / 32)
        .unwrap();

    // The list and the item left in it are one range of two, then the two deleted before.
    assert_eq!(staged.joinable, 4);
    // Its two ends each move the list once, and yrs looks at each of the two deleted before.
    let list = room.listed(SERVER) + 2;
    assert_eq!(staged.cost, 2 * COPIES_PER_STEP + 2 * list / MOVES_PER_COPY);
}

/// The entry a key shows is joined when its map is deleted, also one removed before.
#[test]
fn an_entry_removed_before_that_its_key_still_shows_is_charged_a_removal() {
    let doc = filled(|txn, top| {
        let map = top.push_back(txn, MapPrelim::default());
        map.insert(txn, "k", 1);
        map.insert(txn, "k", 2);
    });
    {
        let top = doc.get_or_insert_array("p");
        let mut txn = doc.transact_mut();
        match top.get(&txn, 0) {
            Some(Out::YMap(map)) => map.remove(&mut txn, "k"),
            other => panic!("not a map: {other:?}"),
        };
    }
    let room = Room::load(doc);

    let staged = room
        .check(&delete(FILLER as u32, 1), u64::MAX / 32)
        .unwrap();

    // The map is one range. yrs joined the two entries, so it looks at one block and joins it.
    assert_eq!(staged.joinable, 3 + 1);
    let list = room.listed(SERVER) + 2;
    assert_eq!(staged.cost, COPIES_PER_STEP + 3 * list / MOVES_PER_COPY);
}

/// The same for an entry that reached the index with an update.
#[test]
fn an_entry_written_since_the_index_was_built_is_known_to_be_one() {
    let mut room = Room::load(filled(|txn, top| {
        top.push_back(txn, MapPrelim::default());
    }));
    let entry = written(&room.doc, CLIENT, |_, txn| {
        let top = txn.get_or_insert_array("p");
        let Some(Out::YMap(map)) = top.get(txn, 0) else {
            panic!("not a map");
        };
        map.insert(txn, "k", 1);
        map.remove(txn, "k");
    });
    room.take(&entry);

    let staged = room
        .check(&delete(FILLER as u32, 1), u64::MAX / 32)
        .unwrap();

    assert_eq!(staged.joinable, 3 + 1);
}

#[test]
fn a_map_entry_written_over_reaches_what_it_holds() {
    let entry = |held: u32| {
        let doc = filled(|txn, _| {
            let map = txn.get_or_insert_map("m");
            let list = map.insert(txn, "k", ArrayPrelim::default());
            for _ in 0..held {
                list.push_back(txn, ArrayPrelim::default());
            }
        });
        // Written without the delete of the entry it replaces.
        let spec = encoder::BlockSpec::inherited(
            (SERVER, FILLER as u32),
            encoder::ContentSpec::Any(vec![encoder::AnySpec::Null]),
        );
        let blind = UpdateSpec::one_client(CLIENT, 0, vec![encoder::RawBlock::item(spec)]);
        Room::load(doc).cost(&blind.encode())
    };

    assert!(entry(2) > entry(0) + FILLER / MOVES_PER_COPY);
}

/// A key of a map that is inside another map is reached in the same way.
#[test]
fn a_delete_of_a_map_reaches_the_entries_it_shows() {
    let doc = filled(|txn, top| {
        let map = top.push_back(txn, MapPrelim::default());
        let list = map.insert(txn, "k", ArrayPrelim::default());
        list.push_back(txn, ArrayPrelim::default());
    });
    let named = written(&doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("p").remove_range(txn, 0, 1);
    });
    let room = Room::load(doc);

    assert_eq!(room.cost(&delete(FILLER as u32, 1)), room.cost(&named));
}

#[test]
fn no_split_is_charged_between_a_block_and_the_collected_one_after_it() {
    let doc = filled(|txn, top| {
        top.push_back(txn, ArrayPrelim::default());
        list_at(txn, &top, 0).push_back(txn, ArrayPrelim::default());
    });
    doc.get_or_insert_array("p")
        .remove_range(&mut doc.transact_mut(), 0, 1);
    // Loaded again, what the deleted list held is a collected block right after it.
    let room = Room::load(doc);
    let after = BlockSpec::inherited(
        (SERVER, FILLER as u32),
        ContentSpec::Any(vec![AnySpec::Null]),
    );
    let update = UpdateSpec::one_client(CLIENT, 0, vec![RawBlock::item(after)]).encode();

    // One step of the walk, and no move of the list.
    assert_eq!(room.cost(&update), COPIES_PER_STEP);
}

#[test]
fn a_delete_that_also_names_deleted_items_costs_what_the_live_one_costs() {
    let doc = filled(|txn, top| {
        for at in 0..1_001 {
            top.push_back(txn, at);
        }
    });
    doc.get_or_insert_array("p")
        .remove_range(&mut doc.transact_mut(), 0, 1_000);
    let room = Room::load(doc);
    let first = FILLER as u32;

    assert_eq!(
        room.cost(&delete(first, 1_001)),
        room.cost(&delete(first + 1_000, 1))
    );
}
