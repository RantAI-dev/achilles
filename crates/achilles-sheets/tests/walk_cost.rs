#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The part of the update cost that placing new blocks makes: each may walk every block of its
//! list or map key. A costly update is refused before the apply.

mod support;

use achilles_crdt::HandlerViolation;
use support::*;
use yrs::{Any, Map, Transact};

/// The most one update may cost, in copied items (docs/sheets.md).
const BOUND: u64 = 1 << 27;

/// The most `n` blocks into one place that already holds `stored`, at 20 a walked block.
fn most(stored: u64, other: u64) -> u32 {
    let fits = |n: &u64| 20 * n * (stored + n) + other <= BOUND;
    (1..).take_while(fits).last().expect("one fits") as u32
}

#[track_caller]
fn refused_one_past(stored: &[u8], most: u32, update: impl Fn(u32) -> Vec<u8>) {
    let mut room = Room::load(stored);
    let before = state_of(&room.doc);
    let over = room.check(&update(most + 1));
    assert_eq!(over, Err(HandlerViolation::TooManyNodes));
    assert_eq!(state_of(&room.doc), before);
    assert_eq!(room.run(&update(most)), Ok(()));
}

#[test]
fn blocks_at_the_front_of_a_list_with_many_batches() {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.batch = 1;
    spec.cells = (0..5_715)
        .map(|at| entry(&format!("k{at}:c1"), int(1)))
        .collect();
    let built = build(&[spec], &[]);
    let first = built.sheets[0].first[CELLS];
    let batches = most(5_715, 0);
    assert_eq!(batches, 999);

    refused_one_past(&built.bytes, batches, |count| {
        let mut draft = Draft::new(CLIENT);
        for _ in 0..count {
            let mut block = BlockSpec::inherited(first, ARRAY_TYPE);
            block.origin = None;
            block.right_origin = Some(first);
            draft.add(block);
        }
        draft.bytes()
    });
}

/// The update's own blocks are walked too.
#[test]
fn many_blocks_into_one_new_batch() {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.cells = vec![entry("k:c1", int(1))];
    let built = build(&[spec], &[]);
    let list = built.sheets[0].lists[CELLS].clone();
    // The batch itself walks the one stored batch and itself.
    let values = most(0, 40);

    refused_one_past(&built.bytes, values, |count| {
        let mut draft = Draft::new(CLIENT);
        let batch = draft.append(&mut list.clone(), ARRAY_TYPE);
        let mut into = List::of(batch);
        for at in 0..count {
            draft.append(&mut into, one(entry(&format!("n{at}:c1"), int(1))));
        }
        draft.bytes()
    });
}

/// A key keeps its old entries, and a block without a left origin walks them all.
#[test]
fn blocks_under_a_key_with_a_long_history() {
    let built = build(&[SheetSpec::new("s1", 1, 1)], &[]);
    let doc = loaded(&built.bytes);
    let styles = doc.get_or_insert_map("styles");
    for _ in 0..3_000 {
        // Two keys in turn, so that the old entries of one do not join into a single block.
        for key in ["a", "b"] {
            styles.insert(&mut doc.transact_mut(), key, Any::Map(Default::default()));
        }
    }
    let stored = state_of(&doc);

    refused_one_past(&stored, most(3_000, 0), |count| {
        let mut draft = Draft::new(CLIENT);
        for _ in 0..count {
            draft.root_key("styles", "a", one(map(&[])));
        }
        draft.bytes()
    });
}
