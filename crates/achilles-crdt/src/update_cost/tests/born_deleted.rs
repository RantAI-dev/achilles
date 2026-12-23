//! New blocks that the apply itself deletes, one test for each way there is. yrs joins deleted
//! items one at a time and collected blocks a run at a time, so the blocks behind them, `BEHIND`
//! in a list each, show which of the two is charged.
//!
//! An embedded document cannot arrive: the wire decoder refuses its content.

use yrs::{Array, ArrayPrelim};

use super::encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use super::*;

const SERVER: u64 = 1_000;
const CLIENT: u64 = 5;
const BEHIND: u64 = 16_000;

fn nested() -> ContentSpec {
    ContentSpec::TypeOther(0)
}

/// `head`, then blocks that can join nothing, each in a list of its own.
fn update(head: Vec<RawBlock>) -> UpdateSpec {
    let behind = (0..BEHIND).map(|at| {
        let list = format!("behind{at}");
        RawBlock::item(BlockSpec::root(nested(), &list))
    });
    UpdateSpec::one_client(CLIENT, 0, head.into_iter().chain(behind).collect())
}

/// Three blocks of `content`, one clock each, each written after the one before.
fn chain(first: BlockSpec, content: &ContentSpec) -> Vec<RawBlock> {
    let next = |before| RawBlock::item(BlockSpec::inherited((CLIENT, before), content.clone()));
    vec![RawBlock::item(first), next(0), next(1)]
}

fn in_p(content: &ContentSpec) -> Vec<RawBlock> {
    chain(BlockSpec::root(content.clone(), "p"), content)
}

/// The moves of joining the second and third block one at a time, and as one run.
const ONE_AT_A_TIME: u64 = (BEHIND + 1) + BEHIND;
const ONE_RUN: u64 = BEHIND;

fn assert_costs(room: &Room, update: &UpdateSpec, steps: u64, copies: u64, moved: u64) {
    assert_eq!(
        room.cost(&update.encode()),
        steps * COPIES_PER_STEP + copies + moved / MOVES_PER_COPY
    );
}

#[test]
fn blocks_of_deleted_content_are_joined_one_at_a_time() {
    let room = Room::load(document(SERVER));
    let update = update(in_p(&ContentSpec::Deleted(1)));

    // Each block is the only one written after its origin, so each walks one.
    assert_costs(&room, &update, 3 + BEHIND, 0, ONE_AT_A_TIME);
}

#[test]
fn gc_blocks_are_joined_as_one_run() {
    let room = Room::load(document(SERVER));
    let update = update(vec![RawBlock::gc(1), RawBlock::gc(1), RawBlock::gc(1)]);

    assert_costs(&room, &update, BEHIND, 0, ONE_RUN);
}

#[test]
fn blocks_in_a_parent_deleted_before_are_joined_as_one_run() {
    let doc = document(SERVER);
    {
        let lists = doc.get_or_insert_array("lists");
        let mut txn = doc.transact_mut();
        lists.push_back(&mut txn, ArrayPrelim::default());
    }
    doc.get_or_insert_array("lists")
        .remove(&mut doc.transact_mut(), 0);
    let room = Room::load(doc);
    let first = BlockSpec::child((SERVER, 0), nested());
    let update = update(chain(first, &nested()));

    assert_costs(&room, &update, 3 + BEHIND, 0, ONE_RUN);
}

#[test]
fn blocks_in_a_parent_the_update_deletes_are_joined_as_one_run() {
    let doc = document(SERVER);
    {
        let lists = doc.get_or_insert_array("lists");
        lists.push_back(&mut doc.transact_mut(), ArrayPrelim::default());
    }
    let room = Room::load(doc);
    let first = BlockSpec::child((SERVER, 0), nested());
    let update = update(chain(first, &nested())).with_deletes(vec![(SERVER, vec![(0, 1)])]);

    // The delete of the parent moves at its two ends in a list of one block and its two cuts.
    assert_costs(&room, &update, 3 + BEHIND, 0, ONE_RUN + 2 * 3);
}

#[test]
fn blocks_deeper_in_a_parent_the_update_deletes_are_joined_as_one_run() {
    let doc = document(SERVER);
    {
        let lists = doc.get_or_insert_array("lists");
        lists.push_back(&mut doc.transact_mut(), ArrayPrelim::default());
    }
    let room = Room::load(doc);
    // A list in the deleted one, a list in that, and three items in the last.
    let mut head = vec![
        RawBlock::item(BlockSpec::child((SERVER, 0), nested())),
        RawBlock::item(BlockSpec::child((CLIENT, 0), nested())),
        RawBlock::item(BlockSpec::child((CLIENT, 1), nested())),
    ];
    head.extend(
        (2..4).map(|before| RawBlock::item(BlockSpec::inherited((CLIENT, before), nested()))),
    );
    let update = update(head).with_deletes(vec![(SERVER, vec![(0, 1)])]);

    assert_costs(&room, &update, 5 + BEHIND, 0, ONE_RUN + 2 * 3);
}

#[test]
fn entries_of_one_key_are_joined_one_at_a_time() {
    let room = Room::load(document(SERVER));
    let content = ContentSpec::Any(vec![AnySpec::Null]);
    let mut first = BlockSpec::root(content.clone(), "m");
    first.parent_sub = Some("k".into());
    let update = update(chain(first, &content));

    // The first entry walks the chain twice, having no left origin. Only the last entry stays:
    // the others are not the rightmost, or are written over.
    assert_costs(&room, &update, 8 + BEHIND, 1 + 2, ONE_AT_A_TIME);
}

#[test]
fn blocks_the_delete_ranges_name_are_joined_one_at_a_time() {
    let room = Room::load(document(SERVER));
    let content = ContentSpec::Any(vec![AnySpec::Null]);
    let update = update(in_p(&content)).with_deletes(vec![(CLIENT, vec![(0, 3)])]);

    assert_costs(&room, &update, 3 + BEHIND, 1 + 2, ONE_AT_A_TIME);
}

/// The first block is left half deleted: its end joins the next one.
#[test]
fn a_block_deleted_from_its_middle_on_is_joined_to_the_next() {
    let room = Room::load(document(SERVER));
    let content = ContentSpec::Any(vec![AnySpec::Null]);
    let two = ContentSpec::Any(vec![AnySpec::Null, AnySpec::Null]);
    let head = vec![
        RawBlock::item(BlockSpec::root(two, "p")),
        RawBlock::item(BlockSpec::inherited((CLIENT, 1), content.clone())),
        RawBlock::item(BlockSpec::inherited((CLIENT, 2), content)),
    ];
    let update = update(head).with_deletes(vec![(CLIENT, vec![(1, 3)])]);

    // The range starts inside the first block: a cut that copies it, in a list with the two
    // cuts the range may make.
    let list = BEHIND + 3 + 2;
    assert_costs(&room, &update, 3 + BEHIND, 2 + 1 + 2, list + ONE_AT_A_TIME);
}

#[test]
fn the_index_knows_what_was_born_deleted() {
    let mut room = Room::load(document(SERVER));

    room.take(&update(in_p(&ContentSpec::Deleted(1))).encode());

    assert!(room.blocks.clients[&CLIENT].wholly_deleted(0, 3));
    assert!(!room.blocks.clients[&CLIENT].wholly_deleted(3, 4));
}

/// A check reads the clients its update names, however many the document holds.
#[test]
fn a_check_reads_only_the_clients_of_its_update() {
    let doc = document(SERVER);
    let clients = (1..=2_000_u64)
        .map(|client| encoder::ClientSpec {
            client: SERVER + client,
            start_clock: 0,
            blocks: vec![RawBlock::item(BlockSpec::root(nested(), "p"))],
        })
        .collect();
    let stored = UpdateSpec {
        clients,
        ..Default::default()
    };
    apply(&doc, &stored.encode());
    let room = Room::load(doc);
    let small = UpdateSpec::one_client(CLIENT, 0, vec![RawBlock::gc(1)]);
    let small = small.with_deletes(vec![(SERVER + 7, vec![(0, 1)])]);

    let staged = room.check(&small.encode(), u64::MAX / 32).unwrap();

    assert_eq!(room.blocks.clients.len(), 2_000);
    assert_eq!(staged.clients_read, 2);
}
