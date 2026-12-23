#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The part of the update cost that splits make: the items they copy and the block list entries
//! they move, by delete ranges and by origins. A costly update is refused before the apply.

mod support;

use achilles_crdt::HandlerViolation;
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Transact, Update};

/// A stored sheet of `batches` cell batches of `size` entries, and an update that deletes every
/// second entry of each.
fn every_second(batches: u32, size: u32) -> (Vec<u8>, Vec<u8>) {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.batch = size as usize;
    spec.cells = (0..batches * size)
        .map(|at| entry(&format!("k{at}:c1"), int(1)))
        .collect();
    let built = build(&[spec], &[]);
    let mut draft = Draft::new(CLIENT);
    // Each batch is its own item followed by one block of its entries.
    let (client, first) = built.sheets[0].first[CELLS];
    for batch in 0..batches {
        let start = first + batch * (size + 1) + 1;
        for at in 0..size / 2 {
            draft.delete((client, start + 2 * at), 1);
        }
    }
    (built.bytes, draft.bytes())
}

#[test]
fn scattered_deletes_in_long_batches_are_refused_before_the_apply() {
    let (stored, update) = every_second(4, 8_192);
    refused(&stored, &update);
}

#[test]
fn the_same_deletes_in_batches_of_256_are_taken() {
    let (stored, update) = every_second(960, 256);
    let mut room = Room::load(&stored);

    // The check alone: the apply of so many splits is slow without optimization.
    assert_eq!(room.check(&update), Ok(()));
}

/// A client that rejoins sends the whole delete set again. Those items are gone and split nothing.
#[test]
fn a_resent_delete_set_is_not_counted() {
    // Half of each batch stays live, so counting the gone items would still be over the bound.
    let (stored, update) = every_second(6, 8_192);
    let doc = loaded(&stored);
    let applied = Update::decode_v1(&update).expect("the update");
    doc.transact_mut().apply_update(applied).expect("the apply");
    let mut room = Room::load(&state_of(&doc));

    assert_eq!(room.run(&update), Ok(()));
}

// ---- The bound itself, at its edge

/// The most one update may cost, in copied items (docs/sheets.md).
const BOUND: u64 = 1 << 27;

/// The most `n` whose update stays within the bound, given what `n` of them cost.
fn most(cost: impl Fn(u64) -> u64) -> u32 {
    let fits = |n: &u64| cost(*n) <= BOUND;
    (1..).take_while(fits).last().expect("one fits") as u32
}

/// What `cuts` cuts move in a document and update of `blocks` blocks.
fn moves(cuts: u64, blocks: u64) -> u64 {
    cuts * blocks / 16
}

/// What `new` blocks walk in one place that already holds `stored`.
fn walk(new: u64, stored: u64) -> u64 {
    20 * new * (stored + new)
}

/// A stored sheet of `batches` cell batches of `size` entries, its `cells` list, and the clock of
/// the first entry of batch `b`, which the batch's other entries follow.
fn cells(batches: u32, size: u32) -> (Vec<u8>, List, impl Fn(u32) -> u32) {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.batch = size as usize;
    spec.cells = (0..batches * size)
        .map(|at| entry(&format!("k{at}:c1"), int(1)))
        .collect();
    let built = build(&[spec], &[]);
    let (_, first) = built.sheets[0].first[CELLS];
    let list = built.sheets[0].lists[CELLS].clone();
    (built.bytes, list, move |b| first + b * (size + 1) + 1)
}

/// One entry put between two items, as a new block with both origins.
fn insert(draft: &mut Draft, left: u32, right: u32) {
    let content = one(entry("n:c1", int(1)));
    let mut block = BlockSpec::inherited((SERVER, left), content);
    block.right_origin = Some((SERVER, right));
    draft.add(block);
}

#[track_caller]
fn refused(stored: &[u8], update: &[u8]) {
    let mut room = Room::load(stored);
    let before = state_of(&room.doc);
    assert_eq!(room.check(update), Err(HandlerViolation::TooManyNodes));
    assert_eq!(state_of(&room.doc), before);
}

#[test]
fn origins_alone_are_refused_past_the_bound() {
    let (stored, _, start) = cells(16, 6_000);
    let blocks = block_count(&loaded(&stored)) as u64;
    let inserts = most(|n| {
        // Spread over the batches, so that each place stays short.
        let placed: u64 = (0..16)
            .map(|b| walk(n / 16 + u64::from(b < n % 16), 1))
            .sum();
        2 * n * 6_000 + moves(2 * n, blocks + n) + placed
    });
    let update = |count: u32| {
        let mut draft = Draft::new(CLIENT);
        for at in 0..count {
            let left = start(at % 16) + at / 16 * 4;
            insert(&mut draft, left, left + 2);
        }
        draft.bytes()
    };

    refused(&stored, &update(inserts + 1));
    let mut room = Room::load(&stored);
    let accepted = update(inserts);
    assert_eq!(room.run(&accepted), Ok(()));
    // A client that rejoins sends those blocks again. They are stored and cost nothing.
    assert_eq!(room.run(&accepted), Ok(()));
}

/// Batches of three entries copy next to nothing, so only the moved list entries count.
#[test]
fn the_list_shift_alone_is_refused_past_the_bound() {
    let (stored, _, start) = cells(30_000, 3);
    let blocks = block_count(&loaded(&stored)) as u64;
    let ranges = most(|n| 3 * n + moves(2 * n, blocks));
    let update = |count: u32| {
        let mut draft = Draft::new(CLIENT);
        for batch in 0..count {
            draft.delete((SERVER, start(batch) + 1), 1);
        }
        draft.bytes()
    };

    refused(&stored, &update(ranges + 1));
    assert_eq!(Room::load(&stored).run(&update(ranges)), Ok(()));
}

/// An origin inside a block of the same update cuts that block too.
#[test]
fn origins_inside_a_new_block_count_its_length() {
    const LENGTH: u32 = 8_000;
    let (stored, list, _) = cells(1, 1);
    let blocks = block_count(&loaded(&stored)) as u64;
    // A new batch with one long block, then `mid` blocks inside it and `end` after its last value.
    let update = |mid: u32, end: u32| {
        let mut draft = Draft::new(CLIENT);
        let batch = draft.append(&mut list.clone(), ARRAY_TYPE);
        let values = (0..LENGTH).map(|at| entry(&format!("n{at}:c1"), int(1)));
        let block = draft.append(&mut List::of(batch), any(values.collect()));
        for at in 0..mid + end {
            let inside = at < mid;
            let offset = if inside {
                at % (LENGTH - 1)
            } else {
                LENGTH - 1
            };
            let content = one(entry("m:c1", int(1)));
            let mut spec = BlockSpec::inherited((CLIENT, block.1 + offset), content);
            spec.right_origin = inside.then(|| (CLIENT, block.1 + offset + 1));
            draft.add(spec);
        }
        draft.bytes()
    };
    let inserts = most(|n| {
        let placed = walk(1, 1) + walk(n + 1, 0);
        2 * n * u64::from(LENGTH) + moves(2 * n, blocks + n + 2) + placed
    });

    refused(&stored, &update(inserts + 1, 0));
    assert_eq!(Room::load(&stored).check(&update(inserts, 0)), Ok(()));
    // After the last value there is nothing to cut off. Counted as splits, these would not fit.
    assert_eq!(Room::load(&stored).check(&update(1_650, 650)), Ok(()));
}
