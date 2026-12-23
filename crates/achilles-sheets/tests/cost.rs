#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The limit on the cost of one update, through the handler: a costly update is refused before
//! the apply, and the nearest one within the limit is taken.

mod support;

use achilles_crdt::HandlerViolation;
use support::*;
use yrs::updates::decoder::Decode;
use yrs::{Any, Map, Transact, Update};

/// The most one update may cost, in copied items (docs/sheets.md).
const LIMIT: u64 = 1 << 26;
/// The writer of the stored blocks a test needs to be separate.
const WRITER: u64 = 7;

/// The most `n` whose update stays within the limit, given what `n` of them cost.
fn most(cost: impl Fn(u64) -> u64) -> u32 {
    let fits = |n: &u64| cost(*n) <= LIMIT;
    (1..).take_while(fits).last().expect("one fits") as u32
}

#[track_caller]
fn refused_one_past(stored: &[u8], most: u32, update: impl Fn(u32) -> Vec<u8>) {
    let mut room = Room::load(stored);
    let before = state_of(&room.doc);
    let over = room.check(&update(most + 1));
    assert_eq!(over, Err(HandlerViolation::TooManyNodes));
    assert_eq!(state_of(&room.doc), before);
    assert_eq!(room.check(&update(most)), Ok(()));
}

/// `batches` cell batches of one entry and one batch of `loose` entries, each a block of its own
/// written right after the one before. Gives the document and the first clock of the loose ones.
fn many_blocks(batches: u32, loose: u32) -> (Vec<u8>, u32) {
    let built = build(&[SheetSpec::new("s1", 1, 1)], &[]);
    let mut cells = built.sheets[0].lists[CELLS].clone();
    let mut draft = Draft::new(WRITER);
    for at in 0..batches {
        let batch = draft.append(&mut cells, ARRAY_TYPE);
        draft.child(batch, one(entry(&format!("k{at}:c1"), int(1))));
    }
    let batch = draft.append(&mut cells, ARRAY_TYPE);
    let entries = (0..loose).map(|at| entry(&format!("l{at}:c1"), int(1)));
    let first = draft.child(batch, any(entries.collect())).1;
    // Another writer puts an entry between each two and deletes it again, which leaves the
    // loose ones cut apart.
    let mut between = Draft::new(WRITER + 1);
    for at in 1..loose {
        let content = one(entry(&format!("m{at}:c1"), int(1)));
        let mut block = BlockSpec::inherited((WRITER, first + at - 1), content);
        block.right_origin = Some((WRITER, first + at));
        between.add(block);
    }
    between.delete((WRITER + 1, 0), loose - 1);
    let doc = loaded(&built.bytes);
    for bytes in [draft.bytes(), between.bytes()] {
        let update = Update::decode_v1(&bytes).unwrap();
        doc.transact_mut().apply_update(update).unwrap();
    }
    (state_of(&doc), first)
}

/// One range costs each block it holds, however few ranges the update has.
#[test]
fn a_long_delete_over_many_small_blocks() {
    let (stored, first) = many_blocks(70_000, 8_000);
    // The writer's block list, and a split at each end of the range. The one at its end falls
    // between two blocks of the batch, and is counted as copying it.
    let list = 2 * 70_000 + 1 + 8_000 + 2;
    let blocks = most(|m| (m * (m - 1) / 2 + (m - 1) * (list - m) + 2 * list) / 16 + 8_000);
    assert!(blocks < 8_000);

    refused_one_past(&stored, blocks, |count| {
        let mut draft = Draft::new(CLIENT);
        draft.delete((WRITER, first), count);
        draft.bytes()
    });
}

#[test]
fn a_clear_of_entries_that_another_writer_cut_up_is_taken() {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.batch = 128;
    spec.cells = (0..128)
        .map(|at| entry(&format!("k{at}:c1"), int(1)))
        .collect();
    let built = build(&[spec], &[]);
    let (client, first) = built.sheets[0].first[CELLS];
    let start = first + 1;
    let mut room = Room::load(&built.bytes);
    let mut others = Draft::new(CLIENT);
    for at in 0..64 {
        others.delete((client, start + 2 * at), 1);
    }
    assert_eq!(room.run(&others.bytes()), Ok(()));

    let mut clear = Draft::new(CLIENT + 1);
    clear.delete((client, start), 128);

    assert_eq!(room.run(&clear.bytes()), Ok(()));
}

/// A new block without a left origin may walk every block of its list.
#[test]
fn blocks_at_the_front_of_a_list_with_many_batches() {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.batch = 1;
    spec.cells = (0..5_715)
        .map(|at| entry(&format!("k{at}:c1"), int(1)))
        .collect();
    let built = build(&[spec], &[]);
    let first = built.sheets[0].first[CELLS];
    let batches = most(|n| 20 * n * (5_715 + n));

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
    let entries = most(|n| 40 * n * (3_000 + n) + 1_000);

    refused_one_past(&stored, entries, |count| {
        let mut draft = Draft::new(CLIENT);
        for _ in 0..count {
            draft.root_key("styles", "a", one(map(&[])));
        }
        draft.bytes()
    });
}

/// A client that rejoins sends the whole delete set again. Those items are gone and cost nothing.
#[test]
fn a_resent_delete_set_is_not_counted() {
    let mut spec = SheetSpec::new("s1", 1, 1);
    spec.batch = 8_192;
    spec.cells = (0..3 * 8_192)
        .map(|at| entry(&format!("k{at}:c1"), int(1)))
        .collect();
    let built = build(&[spec], &[]);
    let (client, first) = built.sheets[0].first[CELLS];
    let mut draft = Draft::new(CLIENT);
    for batch in 0..3 {
        for at in 0..4_096 {
            draft.delete((client, first + batch * 8_193 + 1 + 2 * at), 1);
        }
    }
    let update = draft.bytes();
    let refused = Room::load(&built.bytes).check(&update);
    assert_eq!(refused, Err(HandlerViolation::TooManyNodes));

    let doc = loaded(&built.bytes);
    let applied = Update::decode_v1(&update).unwrap();
    doc.transact_mut().apply_update(applied).unwrap();

    assert_eq!(Room::load(&state_of(&doc)).run(&update), Ok(()));
}

/// The index counts blocks that yrs has joined since. It is built again before it refuses.
#[test]
fn an_update_is_not_refused_on_blocks_that_have_been_joined() {
    let base = base();
    let mut room = base.room();
    let mut list = base.sheet.batches[CELLS].clone();
    let mut first = None;
    for clock in 0..3_000 {
        let mut draft = Draft::at(CLIENT, clock);
        let id = draft.append(&mut list, one(entry(&format!("n{clock}:c1"), int(1))));
        first.get_or_insert(id);
        assert_eq!(room.run(&draft.bytes()), Ok(()));
    }
    let first = first.unwrap();

    // 1,000 blocks at one place walk the blocks of the list each: 3,000 by the index, 2 in fact.
    let mut draft = Draft::new(CLIENT + 1);
    for at in 0..1_000 {
        let mut block = BlockSpec::inherited(first, one(entry(&format!("m{at}:c1"), int(1))));
        block.origin = None;
        block.right_origin = Some(first);
        draft.add(block);
    }

    assert_eq!(room.run(&draft.bytes()), Ok(()));
}
