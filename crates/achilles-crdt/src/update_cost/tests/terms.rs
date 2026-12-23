//! What each part of an update costs.

use std::time::{Duration, Instant};

use yrs::{Array, ArrayPrelim, ArrayRef, Map};

use super::*;

/// The stored document is written by one client, the updates by another.
const SERVER: u64 = 1_000;
const CLIENT: u64 = 5;

/// The blocks that make a block list long enough to see its moves.
const FILLER: u64 = 16_000;

fn filled(build: impl FnOnce(&Doc, &mut yrs::TransactionMut)) -> Room {
    let doc = document(SERVER);
    {
        let filler = doc.get_or_insert_array("filler");
        let mut txn = doc.transact_mut();
        for _ in 0..FILLER {
            filler.push_front(&mut txn, ArrayPrelim::default());
        }
    }
    build(&doc, &mut doc.transact_mut());
    Room::load(doc)
}

fn list(doc: &Doc, name: &str) -> ArrayRef {
    doc.transact().get_array(name).unwrap()
}

/// `a` holds one block of 100 values.
fn one_batch() -> Room {
    filled(|_, txn| {
        let batch = txn.get_or_insert_array("a");
        batch.insert_range(txn, 0, (0..100).collect::<Vec<i32>>());
    })
}

#[test]
fn a_delete_inside_a_block_pays_two_cuts_and_the_block() {
    let room = one_batch();
    let update = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("a").remove_range(txn, 10, 5);
    });

    // Two cuts, and nothing to join inside the range.
    let moved = 2 * (room.listed(SERVER) + 2);
    assert_eq!(room.cost(&update), 2 * COPIED + moved / MOVES_PER_COPY);
}

#[test]
fn a_delete_range_pays_each_block_it_holds_and_nothing_once_deleted() {
    // Nested lists appended one after another follow each other and yrs cannot join them alive.
    let mut room = filled(|_, txn| {
        let batch = txn.get_or_insert_array("a");
        for _ in 0..50 {
            batch.push_back(txn, ArrayPrelim::default());
        }
    });
    let update = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("a").remove_range(txn, 0, 50);
    });

    // Each of the 49 joins moves what is still right of it, and the first end joins too.
    let list = room.listed(SERVER) + 2;
    let moved = 49 * 50 / 2 + 49 * (list - 50) + list;
    assert_eq!(room.cost(&update), moved / MOVES_PER_COPY);

    room.take(&update);
    assert_eq!(room.cost(&update), 0);
}

#[test]
fn neighbours_that_do_not_follow_one_another_are_not_joined() {
    let room = filled(|_, txn| {
        let batch = txn.get_or_insert_array("a");
        for at in 0..50 {
            batch.push_front(txn, at);
        }
    });
    let update = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("a").remove_range(txn, 0, 50);
    });

    // Only the first end of the range, which is not told apart from two collected blocks.
    let moved = room.listed(SERVER) + 2;
    assert_eq!(room.cost(&update), moved / MOVES_PER_COPY);
}

/// A write of key `k` of `m` after `origin`, by a writer that deletes nothing.
fn entry_after(origin: (u64, u32)) -> encoder::RawBlock {
    encoder::RawBlock::item(encoder::BlockSpec::inherited(
        origin,
        encoder::ContentSpec::Any(vec![encoder::AnySpec::Null]),
    ))
}

#[test]
fn a_key_that_shows_an_entry_pays_its_joins_whatever_the_new_one_names() {
    let room = filled(|_, txn| {
        let map = txn.get_or_insert_map("m");
        map.insert(txn, "k", 1);
        map.insert(txn, "k", 2);
    });
    // The entry the key no longer shows.
    let old = room.blocks.clients[&SERVER].end - 2;
    let one = encoder::UpdateSpec::one_client(CLIENT, 0, vec![entry_after((SERVER, old))]);
    let two = vec![entry_after((SERVER, old)), entry_after((CLIENT, 0))];
    let two = encoder::UpdateSpec::one_client(CLIENT, 0, two);

    // Both name the older entry, after which the newer one may be cut off, twice. The joins of
    // the entry the key shows come on top.
    let moved = 4 * room.listed(SERVER);
    assert_eq!(
        room.cost(&one.encode()),
        2 * COPIED + 3 * COPIES_PER_STEP + moved / MOVES_PER_COPY
    );
    // Once for the key: the second entry walks one, and is joined to the first.
    assert_eq!(
        room.cost(&two.encode()),
        2 * COPIED + 5 * COPIES_PER_STEP + 1 + moved / MOVES_PER_COPY
    );
}

#[test]
fn a_key_that_shows_nothing_pays_no_joins() {
    let room = filled(|_, txn| {
        let map = txn.get_or_insert_map("m");
        map.insert(txn, "k", 1);
        map.remove(txn, "k");
    });
    let removed = room.blocks.clients[&SERVER].end - 1;
    let again = encoder::UpdateSpec::one_client(CLIENT, 0, vec![entry_after((SERVER, removed))]);

    assert_eq!(room.cost(&again.encode()), 2 * COPIES_PER_STEP);
}

#[test]
fn a_replaced_entry_is_joined_in_the_list_of_its_own_writer() {
    let mut room = filled(|_, txn| {
        txn.get_or_insert_map("m");
    });
    let first = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_map("m").insert(txn, "k", 1);
    });
    room.take(&first);
    let blind = encoder::UpdateSpec::one_client(CLIENT + 1, 0, vec![entry_after((CLIENT, 0))]);

    // The writer of the entry holds one block, so its list costs nearly nothing to join in.
    let moved = 2 * room.listed(CLIENT);
    assert_eq!(
        room.cost(&blind.encode()),
        2 * COPIES_PER_STEP + moved / MOVES_PER_COPY
    );
}

#[test]
fn an_insert_inside_a_block_pays_one_cut_and_a_walk() {
    let room = one_batch();
    let update = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("a").insert(txn, 10, 1);
    });

    // The stored block, the cut and the new block are walked; the new block joins past itself.
    let moved = room.listed(SERVER) + 1;
    assert_eq!(
        room.cost(&update),
        COPIED + 3 * COPIES_PER_STEP + moved / MOVES_PER_COPY
    );
}

#[test]
fn an_origin_without_its_neighbour_pays_its_cut_twice() {
    let doc = copy(
        &filled(|_, txn| {
            let batch = txn.get_or_insert_array("a");
            batch.insert_range(txn, 0, [1, 2, 3, 4, 5]);
        })
        .doc,
        SERVER,
    );
    // Written before the server's next five values, which its block then takes in.
    let update = written(&doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("a").push_back(txn, 0);
    });
    list(&doc, "a").insert_range(&mut doc.transact_mut(), 5, [6, 7, 8, 9, 10]);
    let room = Room::load(doc);

    let moved = 2 * room.listed(SERVER) + 1;
    assert_eq!(
        room.cost(&update),
        2 * COPIED + 3 * COPIES_PER_STEP + moved / MOVES_PER_COPY
    );
}

/// A list of `stored` items that all follow one another in the document, and the update of
/// `count` items inserted after its tenth.
fn paste(stored: u32, count: u32) -> (Room, Vec<u8>) {
    let doc = document(SERVER);
    {
        let pasted = doc.get_or_insert_array("p");
        let mut txn = doc.transact_mut();
        for _ in 0..stored {
            pasted.push_front(&mut txn, ArrayPrelim::default());
        }
    }
    let update = if count == 0 {
        Vec::new()
    } else {
        written(&doc, CLIENT, |_, txn| {
            let pasted = txn.get_or_insert_array("p");
            for at in 0..count {
                pasted.insert(txn, 10 + at, ArrayPrelim::default());
            }
        })
    };
    (Room::load(doc), update)
}

#[test]
fn a_long_paste_pays_the_place_for_its_first_item_only() {
    let (room, update) = paste(40_000, 5_000);

    let first = (40_000 + 5_000) * COPIES_PER_STEP;
    let rest = 4_999 * COPIES_PER_STEP;
    // Lists do not join, so the end of the apply costs nothing.
    assert_eq!(room.cost(&update), first + rest);
    assert!(room.cost(&update) < 1 << 22);
}

/// The count takes yrs to walk only what follows the left origin. A walk of the whole list for
/// each of these items takes minutes.
#[test]
fn yrs_walks_the_list_once_for_a_run_of_new_items() {
    let ten = document(SERVER);
    let target = ten.get_or_insert_array("p");
    for _ in 0..10 {
        target.push_back(&mut ten.transact_mut(), ArrayPrelim::default());
    }
    // Written by a client that saw ten items only, so none of its items names a right one.
    let update = written(&ten, CLIENT, |_, txn| {
        let pasted = txn.get_or_insert_array("p");
        for _ in 0..2_000 {
            pasted.push_back(txn, ArrayPrelim::default());
        }
    });
    // Twenty thousand items written after the tenth, each before the one written last. The new
    // client's id is the smaller one, so its first item stays in front of all of them.
    {
        let mut txn = ten.transact_mut();
        for _ in 0..20_000 {
            target.insert(&mut txn, 10, ArrayPrelim::default());
        }
    }

    let started = Instant::now();
    apply(&ten, &update);
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(target.len(&ten.transact()), 22_010);
}

#[test]
fn items_after_one_new_item_pay_the_new_items_of_the_place() {
    let (room, _) = paste(100, 0);
    let update = written(&room.doc, CLIENT, |_, txn| {
        let pasted = txn.get_or_insert_array("p");
        pasted.insert(txn, 10, ArrayPrelim::default());
        // Both name the first as their left origin.
        pasted.insert(txn, 11, ArrayPrelim::default());
        pasted.insert(txn, 11, ArrayPrelim::default());
    });

    let walked = (100 + 3) + 3 + 3;
    assert_eq!(
        room.cost(&update),
        walked * COPIES_PER_STEP + 9 / MOVES_PER_COPY
    );
}

#[test]
fn an_item_inside_a_new_block_pays_the_cut_and_the_pieces() {
    let (room, _) = paste(100, 0);
    let stored = room.blocks.clients[&SERVER].end - 1;
    // A writer's yrs splits its own block, so this shape is written by hand.
    let first = encoder::BlockSpec::inherited(
        (SERVER, stored),
        encoder::ContentSpec::Any(vec![encoder::AnySpec::Null; 1_000]),
    );
    let inside = encoder::BlockSpec::inherited(
        (CLIENT, 499),
        encoder::ContentSpec::Any(vec![encoder::AnySpec::Null]),
    )
    .with_right_origin((CLIENT, 500));
    let blocks = [first, inside].map(encoder::RawBlock::item).to_vec();
    let update = encoder::UpdateSpec::one_client(CLIENT, 0, blocks).encode();

    // The first walks the stored items and the three new pieces, the second those three: its
    // left origin lies inside a new block. The cut copies that block.
    let walked = (100 + 3) + 3;
    assert_eq!(
        room.cost(&update),
        walked * COPIES_PER_STEP + 1_000 + 2 / MOVES_PER_COPY
    );
}

#[test]
fn a_map_key_pays_its_history_and_a_replaced_entry_its_joins() {
    let room = filled(|_, txn| {
        let map = txn.get_or_insert_map("m");
        map.insert(txn, "k", 1);
        // A block after the entry that does not follow it, so no cut is possible there.
        txn.get_or_insert_array("after").push_front(txn, 1);
    });
    let fresh = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_map("m").insert(txn, "new", 1);
    });
    // Without a left origin the key's chain is walked twice.
    assert_eq!(room.cost(&fresh), 2 * COPIES_PER_STEP);

    let again = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_map("m").insert(txn, "k", 2);
    });
    // The delete of the entry it replaces pays both its ends.
    let moved = 2 * (room.listed(SERVER) + 2) + 1;
    assert_eq!(
        room.cost(&again),
        2 * COPIES_PER_STEP + moved / MOVES_PER_COPY
    );

    // An entry written without that delete pays the joins of the one it replaces.
    let stored = room.blocks.clients[&SERVER].end - 2;
    let entry = encoder::BlockSpec::inherited(
        (SERVER, stored),
        encoder::ContentSpec::Any(vec![encoder::AnySpec::Null]),
    );
    let alone =
        encoder::UpdateSpec::one_client(CLIENT, 0, vec![encoder::RawBlock::item(entry)]).encode();
    let moved = 2 * room.listed(SERVER) + 1;
    assert_eq!(
        room.cost(&alone),
        2 * COPIES_PER_STEP + moved / MOVES_PER_COPY
    );
}

#[test]
fn new_blocks_that_follow_one_another_are_copied_with_each_join() {
    let (room, _) = paste(1, 0);
    // yrs joins such blocks before it sends them, so they are written by hand.
    let stored = room.blocks.clients[&SERVER].end - 1;
    let blocks = (0..4)
        .map(|clock: u32| {
            let origin = clock
                .checked_sub(1)
                .map_or((SERVER, stored), |before| (CLIENT, 3 * before + 2));
            encoder::RawBlock::item(encoder::BlockSpec::inherited(
                origin,
                encoder::ContentSpec::Any(vec![encoder::AnySpec::Null; 3]),
            ))
        })
        .collect();
    let update = encoder::UpdateSpec::one_client(CLIENT, 0, blocks).encode();

    // The first walks the stored item and the four new ones, the others one each. Three values
    // are copied once, twice and three times, the first block's run starting after it.
    let walked = (1 + 4) + 3;
    let copied = 3 * (1 + 2 + 3);
    // The run is the last of the client's blocks, so taking it out moves nothing.
    assert_eq!(room.cost(&update), walked * COPIES_PER_STEP + copied);
}

#[test]
fn a_delete_range_past_the_limit_is_refused() {
    let room = filled(|_, txn| {
        let batch = txn.get_or_insert_array("a");
        for _ in 0..1_000 {
            batch.push_back(txn, ArrayPrelim::default());
        }
    });
    let update = written(&room.doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("a").remove_range(txn, 0, 1_000);
    });

    let cost = room.cost(&update);
    let list = room.listed(SERVER) + 2;
    let moved = 999 * 1_000 / 2 + 999 * (list - 1_000) + list;
    assert_eq!(cost, moved / MOVES_PER_COPY);
    assert!(room.check(&update, cost - 1).is_err());
    assert!(room.check(&update, cost).is_ok());
}

/// 39,000 lists in a list, each with `pairs` pairs of lists in it, and a delete of all of them.
fn delete_of_nested_lists(pairs: usize) -> u64 {
    let doc = document(SERVER);
    {
        let top = doc.get_or_insert_array("p");
        let mut txn = doc.transact_mut();
        for _ in 0..39_000 {
            let children = vec![ArrayPrelim::default(); 2 * pairs];
            top.push_front(&mut txn, ArrayPrelim::from(children));
        }
    }
    let update = written(&doc, CLIENT, |_, txn| {
        txn.get_or_insert_array("p").remove_range(txn, 0, 39_000);
    });
    Room::load(doc).cost(&update)
}

#[test]
fn a_delete_of_nested_lists_pays_the_items_left_right_of_each_join() {
    // The children of each list are one removal, right of which each earlier list has left
    // itself and one collected block.
    let cost = (39_000 * 38_999 + 2 * 39_000) / MOVES_PER_COPY;

    assert_eq!(delete_of_nested_lists(1), cost);
    assert_eq!(delete_of_nested_lists(4), cost);
    assert!(cost < 1 << 27);
}

#[test]
fn an_update_sent_again_costs_nothing() {
    let mut room = one_batch();
    let update = written(&room.doc, CLIENT, |_, txn| {
        let batch = txn.get_or_insert_array("a");
        batch.remove_range(txn, 10, 5);
        batch.insert_range(txn, 40, [1, 2, 3]);
        batch.push_back(txn, ArrayPrelim::default());
    });
    assert!(room.cost(&update) > 0);

    room.take(&update);
    assert_eq!(room.cost(&update), 0);
}

#[test]
fn a_block_the_document_holds_the_start_of_pays_for_the_rest_only() {
    let (mut room, _) = paste(100, 0);
    let values = |count: u32| {
        let blocks = vec![encoder::RawBlock::item(encoder::BlockSpec::root(
            encoder::ContentSpec::Any(vec![encoder::AnySpec::Null; count as usize]),
            "a",
        ))];
        encoder::UpdateSpec::one_client(CLIENT, 0, blocks).encode()
    };
    let (held, longer) = (values(100), values(103));
    room.take(&held);

    // yrs skips the 100 it holds. The rest walks the 100 stored and itself, and is joined to
    // the block before it, which copies its three values.
    let walked = 2 * COPIES_PER_STEP;
    assert_eq!(room.cost(&longer), walked + 3 + 1 / MOVES_PER_COPY);
}
