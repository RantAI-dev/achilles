//! What the end of an apply costs: only blocks that can join are charged for joining.

use yrs::{Array, ArrayPrelim};

use super::*;

/// The stored document is written by one client, the updates by another.
const SERVER: u64 = 1_000;
const CLIENT: u64 = 5;

/// 40,000 items appended one after another, each a list with two lists in it. The first goes
/// after `origin`, or at the start of an empty list, and each before `right`.
fn paste(origin: Option<(u64, u32)>, right: Option<(u64, u32)>) -> Vec<u8> {
    let kind = encoder::ContentSpec::TypeOther(0);
    let mut blocks = Vec::new();
    for item in 0..40_000_u32 {
        let clock = 3 * item;
        let before = clock.checked_sub(3).map(|before| (CLIENT, before));
        blocks.push(match before.or(origin) {
            Some(origin) => {
                let mut spec = encoder::BlockSpec::inherited(origin, kind.clone());
                spec.right_origin = right;
                encoder::RawBlock::item(spec)
            }
            None => encoder::RawBlock::item(encoder::BlockSpec::root(kind.clone(), "p")),
        });
        blocks.push(encoder::RawBlock::item(encoder::BlockSpec::child(
            (CLIENT, clock),
            kind.clone(),
        )));
        blocks.push(encoder::RawBlock::item(encoder::BlockSpec::inherited(
            (CLIENT, clock + 1),
            kind.clone(),
        )));
    }
    encoder::UpdateSpec::one_client(CLIENT, 0, blocks).encode()
}

#[test]
fn a_large_paste_into_an_empty_document_costs_the_walks_only() {
    let room = Room::load(document(SERVER));

    let cost = room.cost(&paste(None, None));

    // Each item is the only one written after its origin, so each walks one.
    assert_eq!(cost, 3 * 40_000 * COPIES_PER_STEP);
    assert!(cost <= 1 << 27);
}

#[test]
fn a_large_paste_after_a_stored_item_costs_the_walks_only() {
    let doc = document(SERVER);
    {
        let stored = doc.get_or_insert_array("p");
        let mut txn = doc.transact_mut();
        for _ in 0..20_000 {
            stored.push_front(&mut txn, ArrayPrelim::default());
        }
    }
    // The tenth item of the list and the one after it.
    let update = paste(Some((SERVER, 19_990)), Some((SERVER, 19_989)));

    let cost = Room::load(doc).cost(&update);

    // No stored item is written after the origin of the first one.
    assert_eq!(cost, 3 * 40_000 * COPIES_PER_STEP);
    assert!(cost <= 1 << 27);
}

/// 40,000 stored batches of one item, and two values after the item of each, the second one
/// able to join the first.
fn pairs() -> (Room, encoder::UpdateSpec) {
    let doc = document(SERVER);
    {
        let batches = doc.get_or_insert_array("p");
        let mut txn = doc.transact_mut();
        for _ in 0..40_000 {
            batches.push_front(&mut txn, ArrayPrelim::from([0]));
        }
    }
    let value = || encoder::ContentSpec::Any(vec![encoder::AnySpec::Null]);
    let blocks = (0..40_000_u32)
        .flat_map(|batch| {
            let stored = encoder::BlockSpec::inherited((SERVER, 2 * batch + 1), value());
            let after = encoder::BlockSpec::inherited((CLIENT, 2 * batch), value());
            [stored, after].map(encoder::RawBlock::item)
        })
        .collect();
    let update = encoder::UpdateSpec::one_client(CLIENT, 0, blocks);
    (Room::load(doc), update)
}

/// Each value walks one. Each pair moves the pairs behind it once.
const WALKED: u64 = 40_000 * 2 * COPIES_PER_STEP;
const MOVED: u64 = 40_000 * 39_999;

#[test]
fn joinable_pairs_over_many_batches_are_charged_one_removal_each() {
    let (room, update) = pairs();

    let cost = room.cost(&update.encode());

    // Each pair is also copied once.
    assert_eq!(cost, WALKED + 40_000 + MOVED / MOVES_PER_COPY);
    assert!(cost > 1 << 26);
}

/// yrs does not take a run of deleted new blocks out in one step.
#[test]
fn new_blocks_deleted_in_the_same_update_are_joined_one_at_a_time() {
    let (room, update) = pairs();
    let update = update.with_deletes(vec![(CLIENT, vec![(0, 80_000)])]);

    let cost = room.cost(&update.encode());

    // The second value of the pair of batch `n` moves the 80,000 - 2n - 2 blocks behind it.
    let moved: u64 = (0..40_000).map(|batch| 80_000 - 2 * batch - 2).sum();
    assert_eq!(moved, MOVED);
    assert_eq!(cost, WALKED + 40_000 + moved / MOVES_PER_COPY);
}

/// The cost of `count` strings of `text`, each written right after the one before.
fn typed(count: u32, text: &str) -> (Room, Vec<u8>) {
    let blocks = (0..count).map(|at| {
        let kind = encoder::ContentSpec::Text(text.to_owned());
        let spec = match at.checked_sub(1) {
            Some(before) => {
                let units = u32::try_from(text.encode_utf16().count()).unwrap();
                encoder::BlockSpec::inherited((CLIENT, before * units + units - 1), kind)
            }
            None => encoder::BlockSpec::root(kind, "body"),
        };
        encoder::RawBlock::item(spec)
    });
    let update = encoder::UpdateSpec::one_client(CLIENT, 0, blocks.collect()).encode();
    (Room::load(document(SERVER)), update)
}

#[test]
fn text_in_many_blocks_is_charged_every_copy_of_it() {
    // Each of the strings joined is copied once for itself and once for each before it.
    const COUNT: u32 = 129;
    let copies = u64::from(COUNT) * u64::from(COUNT - 1) / 2;
    let cost = |text: &str| {
        let (room, update) = typed(COUNT, text);
        (room.cost(&update), room, update)
    };
    let (one, _, _) = cost("x");
    let (long, room, update) = cost(&"x".repeat(32));
    // Two bytes a unit: what is copied is bytes.
    let (wide, _, _) = cost(&"é".repeat(16));

    let charged = |bytes: u64| copies * bytes / CHARS_PER_COPY;
    assert_eq!(long - charged(32), one - charged(1));
    assert_eq!(wide, long);
    assert!(room.check(&update, long).is_ok());
    assert!(room.check(&update, long - 1).is_err());
}
