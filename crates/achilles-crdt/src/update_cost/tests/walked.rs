//! The steps charged to place a new block, one test for each way the count settles them.

use yrs::{Array, ArrayPrelim, ArrayRef};

use super::encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use super::*;

const SERVER: u64 = 1_000;
const CLIENT: u64 = 5;
/// The items written after the first one.
const AFTER: u32 = 5;

/// `p` holds one item and `AFTER` more, each written right after it and before the one written
/// last, so each names the one before as its right origin. Also gives the document as it was with
/// three of them.
fn crowded() -> (Room, Doc) {
    let doc = document(SERVER);
    let list: ArrayRef = doc.get_or_insert_array("p");
    list.push_back(&mut doc.transact_mut(), ArrayPrelim::default());
    let mut earlier = None;
    for number in 0..AFTER {
        list.insert(&mut doc.transact_mut(), 1, ArrayPrelim::default());
        if number == 2 {
            earlier = Some(copy(&doc, SERVER));
        }
    }
    (Room::load(doc), earlier.unwrap())
}

/// Inserts `count` lists into `p`, each right after its first item.
fn after_first(doc: &Doc, count: u32) -> Vec<u8> {
    written(doc, CLIENT, |_, txn| {
        let list = txn.get_or_insert_array("p");
        for _ in 0..count {
            list.insert(txn, 1, ArrayPrelim::default());
        }
    })
}

fn steps(room: &Room, update: &[u8]) -> Vec<u64> {
    let staged = room.check(update, u64::MAX / 32).unwrap();
    staged.walks.iter().map(|&(_, steps)| steps).collect()
}

fn values(count: usize) -> ContentSpec {
    ContentSpec::Any(vec![AnySpec::Null; count])
}

/// An item of `CLIENT` with `spec`, sent alone.
fn alone(spec: BlockSpec) -> Vec<u8> {
    UpdateSpec::one_client(CLIENT, 0, vec![RawBlock::item(spec)]).encode()
}

#[test]
fn a_chain_of_right_origins_that_holds_every_other_item_ends_the_walk() {
    let (room, _) = crowded();
    let update = after_first(&room.doc, 1);

    assert_eq!(steps(&room, &update), [1]);
    // Reading the chain is paid: one step for each item past the right origin. The second item
    // was written right after the first, so yrs may have to split them, twice.
    let chain = u64::from(AFTER - 1) * COPIES_PER_STEP;
    assert_eq!(room.cost(&update), COPIES_PER_STEP + chain + 2 * COPIED);
}

#[test]
fn an_item_off_the_chain_makes_the_walk_of_the_whole_place() {
    let (room, earlier) = crowded();
    // Written before the last two, which its chain therefore leaves out.
    let update = after_first(&earlier, 1);

    let place = u64::from(1 + AFTER) + 1;
    assert_eq!(steps(&room, &update), [place]);
}

#[test]
fn an_item_with_no_right_origin_walks_the_whole_place_where_another_shares_its_origin() {
    let (room, _) = crowded();
    let update = alone(BlockSpec::inherited((SERVER, 0), values(1)));

    assert_eq!(steps(&room, &update), [u64::from(1 + AFTER) + 1]);
}

#[test]
fn an_item_at_the_front_walks_the_whole_place_where_another_stands_there() {
    let (room, _) = crowded();
    let update = alone(BlockSpec::root(values(1), "p"));

    assert_eq!(steps(&room, &update), [u64::from(1 + AFTER) + 1]);
}

/// The first of two new items stands before a stored one, so the second may stand between them:
/// the chain of the second runs through the first into the stored items.
#[test]
fn a_chain_runs_from_new_items_into_stored_ones() {
    let (room, _) = crowded();
    let update = after_first(&room.doc, 2);

    let place = u64::from(1 + AFTER) + 2;
    assert_eq!(steps(&room, &update), [place, 1]);
    let chain = u64::from(AFTER) * COPIES_PER_STEP;
    assert_eq!(
        room.cost(&update),
        (place + 1) * COPIES_PER_STEP + chain + 2 * COPIED
    );
}

/// The rest of a new block follows the clock an origin names inside it.
#[test]
fn an_origin_inside_a_new_block_has_the_rest_of_the_block_after_it() {
    let (room, _) = crowded();
    let blocks = [
        BlockSpec::root(values(3), "q"),
        BlockSpec::inherited((CLIENT, 0), values(1)),
    ];
    let blocks = blocks.map(RawBlock::item).to_vec();
    let update = UpdateSpec::one_client(CLIENT, 0, blocks).encode();

    // The two new blocks and the cut.
    assert_eq!(steps(&room, &update), [1, 3]);
}
