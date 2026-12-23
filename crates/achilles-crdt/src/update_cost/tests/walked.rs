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

/// Items written one before the other in one update, as at the top of a list: each names the one
/// before as its right origin, and the ones written later are not there yet.
#[test]
fn items_written_before_one_another_walk_one_step_each() {
    let (room, _) = crowded();
    let update = written(&room.doc, CLIENT, |_, txn| {
        let list = txn.get_or_insert_array("p");
        for _ in 0..4 {
            list.insert(txn, 0, ArrayPrelim::default());
        }
    });

    // The first stands before a stored item and counts all that share its place.
    let place = u64::from(1 + AFTER) + 4;
    assert_eq!(steps(&room, &update), [place, 1, 1, 1]);
}

/// The rest of a new block follows the clock an origin names inside it. A writer with a larger id
/// walks past it.
#[test]
fn an_origin_inside_a_new_block_has_the_rest_of_the_block_after_it() {
    let (room, _) = crowded();
    let clients = [
        (CLIENT, BlockSpec::root(values(3), "q")),
        (CLIENT + 1, BlockSpec::inherited((CLIENT, 0), values(1))),
    ];
    let clients = clients.map(|(client, spec)| encoder::ClientSpec {
        client,
        start_clock: 0,
        blocks: vec![RawBlock::item(spec)],
    });
    let update = UpdateSpec {
        clients: clients.into(),
        ..Default::default()
    };

    // The two new blocks and the cut.
    assert_eq!(steps(&room, &update.encode()), [1, 3]);
}

/// Items of one writer between the same two neighbours, in a list of their own: yrs stops at the
/// one it meets first.
#[test]
fn items_with_one_origin_and_one_right_origin_walk_one_step_each() {
    let (room, _) = crowded();
    let after = |client: u64, right: Option<(u64, u32)>| {
        let mut first = vec![RawBlock::item(BlockSpec::root(values(1), "q"))];
        first.extend((0..3).map(|_| {
            let mut spec = BlockSpec::inherited((client, 0), values(1));
            spec.right_origin = right;
            RawBlock::item(spec)
        }));
        UpdateSpec::one_client(client, 0, first).encode()
    };

    assert_eq!(steps(&room, &after(CLIENT, None)), [1, 1, 1, 1]);
    // Where one of the three names another right origin, each may walk the whole list.
    let mut mixed = vec![RawBlock::item(BlockSpec::root(values(1), "q"))];
    mixed.extend([None, None, Some((CLIENT, 1))].map(|right| {
        let mut spec = BlockSpec::inherited((CLIENT, 0), values(1));
        spec.right_origin = right;
        RawBlock::item(spec)
    }));
    let mixed = UpdateSpec::one_client(CLIENT, 0, mixed).encode();
    assert_eq!(steps(&room, &mixed), [1, 4, 4, 4]);
}

/// yrs walks past the item of a smaller client, so only the writer with the smallest one stops at
/// once.
#[test]
fn a_smaller_client_beside_an_item_makes_it_walk_on() {
    let (room, _) = crowded();
    let larger = CLIENT + 1;
    let clients = [
        (
            larger,
            vec![
                BlockSpec::root(values(1), "q"),
                BlockSpec::inherited((larger, 0), values(1)),
            ],
        ),
        (CLIENT, vec![BlockSpec::inherited((larger, 0), values(1))]),
    ];
    let clients = clients.map(|(client, specs)| encoder::ClientSpec {
        client,
        start_clock: 0,
        blocks: specs.into_iter().map(RawBlock::item).collect(),
    });
    let update = UpdateSpec {
        clients: clients.into(),
        ..Default::default()
    };

    assert_eq!(steps(&room, &update.encode()), [1, 3, 1]);
}

/// yrs splits a block at a right origin inside it, and then walks over each piece.
#[test]
fn a_block_that_the_update_splits_by_its_right_origins_is_walked_in_pieces() {
    let doc = document(SERVER);
    let list: ArrayRef = doc.get_or_insert_array("p");
    list.push_back(&mut doc.transact_mut(), ArrayPrelim::default());
    list.push_back(&mut doc.transact_mut(), ArrayPrelim::default());
    let (first, second, between) = ((SERVER, 0), (SERVER, 1), 2);
    apply(
        &doc,
        &written(&doc, between, |_, txn| {
            let list = txn.get_or_insert_array("p");
            list.insert_range(txn, 1, [1, 2, 3, 4]);
        }),
    );
    let room = Room::load(doc);
    let item = |origin, right| {
        let mut spec = BlockSpec::inherited(origin, values(1));
        spec.right_origin = Some(right);
        RawBlock::item(spec)
    };
    let last = item(first, second);

    let whole = UpdateSpec::one_client(CLIENT, 0, vec![last.clone()]).encode();
    assert_eq!(steps(&room, &whole), [2]);

    let mut blocks = vec![
        item(second, (between, 1)),
        item((CLIENT, 0), (between, 2)),
        item((CLIENT, 1), (between, 3)),
    ];
    blocks.push(last);
    let split = UpdateSpec::one_client(CLIENT, 0, blocks).encode();
    assert!(steps(&room, &split).last() >= Some(&4));
}
