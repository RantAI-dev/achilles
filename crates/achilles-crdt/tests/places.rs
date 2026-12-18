#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::single_range_in_vec_init,
    reason = "tests"
)]
//! Place resolution (W4-3) against the generic index: neighbours must
//! agree, predecessors must exist, cycles and deep new types are refused, and a check
//! stages ranges without touching the committed index.

#[path = "support/encoder.rs"]
mod encoder;

use achilles_crdt::{
    ExactPlace, HandlerViolation, NominalPlace, PlaceIndex, Wid, WireUpdate, intern_comparisons,
    reset_intern_comparisons, resolve_build, resolve_update,
};
use encoder::{
    AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec, nested_elements, nested_via_origins,
};
use std::sync::Arc;

use yrs::branch::{Branch, BranchID};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, Doc, Map, Out, ReadTxn, StateVector, Transact, Update, XmlElementPrelim, XmlElementRef,
    XmlFragment, XmlTextPrelim,
};

fn wire(update: &UpdateSpec) -> WireUpdate {
    WireUpdate::decode(&update.encode()).unwrap()
}

fn paragraph_update(client: u64, text: &str) -> UpdateSpec {
    UpdateSpec::one_client(
        client,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(BlockSpec::child((client, 0), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::child(
                (client, 1),
                ContentSpec::Text(text.into()),
            )),
        ],
    )
}

fn loaded(client: u64, text: &str) -> (Doc, PlaceIndex) {
    let doc = Doc::new();
    let bytes = paragraph_update(client, text).encode();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&bytes).unwrap())
        .unwrap();
    let state = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let (index, _) = resolve_build(&doc, &WireUpdate::decode(&state).unwrap()).unwrap();
    (doc, index)
}

#[test]
fn a_valid_update_resolves_and_stages_without_committing() {
    let doc = Doc::new();
    let index = PlaceIndex::empty();
    let decoded = wire(&paragraph_update(42, "hi"));
    let mut resolution = resolve_update(&doc, &index, &decoded).unwrap();
    assert_eq!(resolution.blocks().len(), 3);
    assert_eq!(
        resolution.blocks()[0].exact,
        ExactPlace::Root {
            name: "default".into(),
            key: None
        }
    );
    assert_eq!(
        resolution.blocks()[2].nominal,
        NominalPlace::Child {
            parent: achilles_crdt::Wid::new(42, 1),
            key: None
        }
    );
    // Nothing committed yet.
    assert_eq!(index.known_clock(42), 0);
    let staged = resolution.take_staged();
    let mut index = index;
    index.commit(staged);
    assert_eq!(index.known_clock(42), 4);
}

#[test]
fn a_first_clock_above_the_known_one_is_refused() {
    let (doc, index) = loaded(42, "hi");
    let update = UpdateSpec::one_client(
        42,
        9,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            "default",
        ))],
    );
    assert_eq!(
        resolve_update(&doc, &index, &wire(&update)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_delete_range_past_the_known_clocks_is_refused() {
    let (doc, index) = loaded(42, "hi");
    let update = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(42, vec![(9, 1)])],
    };
    assert_eq!(
        resolve_update(&doc, &index, &wire(&update)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_right_origin_under_another_parent_is_refused() {
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(BlockSpec::child((42, 0), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::child((42, 1), ContentSpec::TypeXmlText)),
            RawBlock::item(
                BlockSpec::inherited((42, 2), ContentSpec::Text("x".into()))
                    .with_right_origin((42, 3)),
            ),
        ],
    );
    let doc = Doc::new();
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_cycle_of_origins_is_refused() {
    let update = UpdateSpec {
        clients: vec![
            encoder::ClientSpec {
                client: 42,
                start_clock: 0,
                blocks: vec![RawBlock::item(BlockSpec::inherited(
                    (43, 0),
                    ContentSpec::Text("a".into()),
                ))],
            },
            encoder::ClientSpec {
                client: 43,
                start_clock: 0,
                blocks: vec![RawBlock::item(BlockSpec::inherited(
                    (42, 0),
                    ContentSpec::Text("b".into()),
                ))],
            },
        ],
        deletes: Vec::new(),
    };
    let doc = Doc::new();
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_missing_predecessor_is_refused() {
    let update = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::inherited(
            (7, 3),
            ContentSpec::Text("x".into()),
        ))],
    );
    let doc = Doc::new();
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_deep_type_chain_through_origins_is_refused() {
    let update = nested_via_origins(42, 100, true);
    let doc = Doc::new();
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).err(),
        Some(HandlerViolation::TooDeep)
    );
}

fn branch_wid(element: &XmlElementRef) -> Wid {
    let branch: &Branch = element.as_ref();
    match branch.id() {
        BranchID::Nested(id) => Wid::from_yrs_id(&id),
        BranchID::Root(_) => panic!("element is nested"),
    }
}

/// A document whose quote was deleted, with the index a room reload builds from it: the
/// quote is a deleted block and its children are collected ranges.
fn deleted_quote() -> (Doc, PlaceIndex, Wid, Wid) {
    let doc = Doc::new();
    let quote;
    let inner;
    {
        let fragment = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        quote = fragment.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
        inner = quote.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        inner.push_back(&mut txn, XmlTextPrelim::new("quoted"));
    }
    let quote_id = branch_wid(&quote);
    let inner_id = branch_wid(&inner);
    {
        let fragment = doc.get_or_insert_xml_fragment("default");
        let mut txn = doc.transact_mut();
        fragment.remove(&mut txn, 0);
    }
    let state = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let (index, _) = resolve_build(&doc, &WireUpdate::decode(&state).unwrap()).unwrap();
    (doc, index, quote_id, inner_id)
}

#[test]
fn writes_under_a_deleted_quote_after_reload_are_collected() {
    let (doc, index, quote_id, inner_id) = deleted_quote();
    let update = UpdateSpec::one_client(
        99,
        0,
        vec![
            RawBlock::item(BlockSpec::child(
                (quote_id.client, quote_id.clock),
                ContentSpec::TypeXmlElement("paragraph".into()),
            )),
            RawBlock::item(
                BlockSpec::inherited((99, 0), ContentSpec::TypeXmlElement("paragraph".into()))
                    .with_right_origin((inner_id.client, inner_id.clock)),
            ),
        ],
    );
    let resolution = resolve_update(&doc, &index, &wire(&update)).unwrap();
    assert_eq!(resolution.blocks()[0].exact, ExactPlace::Collected);
    // The second paragraph sits between a nominal child of the quote and a collected
    // stored child: both exact places are Collected, so it resolves and stages Collected.
    assert_eq!(resolution.blocks()[1].exact, ExactPlace::Collected);
    assert_eq!(resolution.blocks()[1].nominal, NominalPlace::Collected);
}

#[test]
fn a_resent_block_at_the_tail_of_a_large_index_resolves() {
    // 20,000 paragraphs make about 60,000 runs for one client. A resent block naming the
    // last run resolves by binary search into the run map, not a scan of all of it.
    let mut blocks = Vec::with_capacity(60_000);
    for index in 0..20_000_u32 {
        let element_clock = index * 3;
        blocks.push(RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            "default",
        )));
        blocks.push(RawBlock::item(BlockSpec::child(
            (42, element_clock),
            ContentSpec::TypeXmlText,
        )));
        blocks.push(RawBlock::item(BlockSpec::child(
            (42, element_clock + 1),
            ContentSpec::Text("x".into()),
        )));
    }
    // The document handed to resolve_update must be the one the index was built from, so
    // liveness reads see the same branches the index was built against.
    let update = UpdateSpec::one_client(42, 0, blocks);
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&update.encode()).unwrap())
        .unwrap();
    let (index, _) = resolve_build(&doc, &wire(&update)).unwrap();
    assert_eq!(index.known_clock(42), 60_000);
    let resent = UpdateSpec::one_client(
        42,
        59_999,
        vec![RawBlock::item(BlockSpec::child(
            (42, 59_998),
            ContentSpec::Text("x".into()),
        ))],
    );
    let resolution = resolve_update(&doc, &index, &wire(&resent)).unwrap();
    assert_eq!(
        resolution.blocks()[0].nominal,
        NominalPlace::Child {
            parent: Wid::new(42, 59_998),
            key: None
        }
    );
}

#[test]
fn a_root_name_at_the_cap_shared_by_fifty_thousand_origins_resolves() {
    // One root name at the 1,024-byte cap, then 49,999 items chained by origin. Every item
    // must carry the first item's name Arc, not its own copy of the bytes: a copy per item
    // is about 50 MB here, and the length alone would not show it.
    let huge = "r".repeat(1_024);
    let mut blocks = Vec::with_capacity(50_000);
    blocks.push(RawBlock::item(BlockSpec::root(
        ContentSpec::TypeXmlElement("paragraph".into()),
        &huge,
    )));
    for clock in 1..50_000_u32 {
        blocks.push(RawBlock::item(BlockSpec::inherited(
            (42, clock - 1),
            ContentSpec::Text("x".into()),
        )));
    }
    let doc = Doc::new();
    let resolution = resolve_update(
        &doc,
        &PlaceIndex::empty(),
        &wire(&UpdateSpec::one_client(42, 0, blocks)),
    )
    .unwrap();
    assert_eq!(resolution.blocks().len(), 50_000);
    let ExactPlace::Root {
        name: first,
        key: None,
    } = &resolution.blocks()[0].exact
    else {
        panic!("the first item sits at the root");
    };
    assert_eq!(first.len(), 1_024);
    for block in resolution.blocks() {
        for place in [&block.nominal, &block.exact] {
            match place {
                NominalPlace::Root { name, key: None } => {
                    assert!(Arc::ptr_eq(name, first), "a root name was copied per item");
                }
                other => panic!("every item sits at the root: {other:?}"),
            }
        }
    }
}

#[test]
fn two_clients_waiting_on_each_other_through_clock_order_are_refused() {
    // Each client's first block is a child of the other client's second block, and each
    // second block is a root. Only the clock-order edges close the cycle.
    let client = |id: u64, other: u64| encoder::ClientSpec {
        client: id,
        start_clock: 0,
        blocks: vec![
            RawBlock::item(BlockSpec::child((other, 1), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
        ],
    };
    let update = UpdateSpec {
        clients: vec![client(100, 200), client(200, 100)],
        deletes: Vec::new(),
    };
    let doc = Doc::new();
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn honest_two_client_cross_references_resolve() {
    // The clients edit in turns, each new text taking its origin from the other client's
    // latest text: every cross reference points at an already-written block, so clock
    // order plus neighbours stay acyclic however many turns pass.
    let mut blocks_100 = vec![
        RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            "default",
        )),
        RawBlock::item(BlockSpec::child((100, 0), ContentSpec::TypeXmlText)),
        RawBlock::item(BlockSpec::child((100, 1), ContentSpec::Text("a".into()))),
    ];
    let mut blocks_200 = vec![
        RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            "default",
        )),
        RawBlock::item(BlockSpec::child((200, 0), ContentSpec::TypeXmlText)),
        RawBlock::item(BlockSpec::inherited(
            (100, 2),
            ContentSpec::Text("b".into()),
        )),
    ];
    let (mut clock_100, mut clock_200) = (3_u32, 3_u32);
    for _ in 0..50 {
        blocks_100.push(RawBlock::item(BlockSpec::inherited(
            (200, clock_200 - 1),
            ContentSpec::Text("x".into()),
        )));
        clock_100 += 1;
        blocks_200.push(RawBlock::item(BlockSpec::inherited(
            (100, clock_100 - 1),
            ContentSpec::Text("y".into()),
        )));
        clock_200 += 1;
    }
    let update = UpdateSpec {
        clients: vec![
            encoder::ClientSpec {
                client: 100,
                start_clock: 0,
                blocks: blocks_100,
            },
            encoder::ClientSpec {
                client: 200,
                start_clock: 0,
                blocks: blocks_200,
            },
        ],
        deletes: Vec::new(),
    };
    let doc = Doc::new();
    let resolution = resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).unwrap();
    assert_eq!(resolution.blocks().len(), 106);
}

#[test]
fn a_wholly_known_resent_block_is_checked_at_its_last_known_clock_only() {
    // Two paragraphs interleaved by client 42: para A (0) with XmlText (1), para B (2)
    // with XmlText (3), B's text at 4..6, A's text at 6..8. The resent Deleted block
    // covers clocks 4..8 claiming A's XmlText (1) as parent: wrong for its early clocks
    // (they sit in B's XmlText) and right for its last known clock (7, in A's XmlText).
    // Only the tail is integrated, so it passes and changes nothing.
    let base = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(BlockSpec::child((42, 0), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(BlockSpec::child((42, 2), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::child((42, 3), ContentSpec::Text("bb".into()))),
            RawBlock::item(BlockSpec::child((42, 1), ContentSpec::Text("aa".into()))),
        ],
    );
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&base.encode()).unwrap())
        .unwrap();
    let (index, _) = resolve_build(&doc, &wire(&base)).unwrap();
    let state_before = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let resent = UpdateSpec::one_client(
        42,
        4,
        vec![RawBlock::item(BlockSpec::child(
            (42, 1),
            ContentSpec::Deleted(4),
        ))],
    );
    let resolution = resolve_update(&doc, &index, &wire(&resent)).unwrap();
    assert_eq!(resolution.blocks().len(), 1);
    doc.transact_mut()
        .apply_update(Update::decode_v1(&resent.encode()).unwrap())
        .unwrap();
    let state_after = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    assert_eq!(state_before, state_after);
}

#[test]
fn a_resent_deleted_block_over_a_deleted_blockquote_resolves_by_its_tail() {
    // 20,000 children of one blockquote, the blockquote deleted in the same update: the
    // children are collected ranges in the index. One resent Deleted block over all of
    // them is checked at its last known clock only, never by walking the collected range.
    let mut blocks = Vec::with_capacity(20_001);
    blocks.push(RawBlock::item(BlockSpec::root(
        ContentSpec::TypeXmlElement("blockquote".into()),
        "default",
    )));
    for _ in 0..20_000 {
        blocks.push(RawBlock::item(BlockSpec::child(
            (42, 0),
            ContentSpec::TypeXmlElement("paragraph".into()),
        )));
    }
    let base = UpdateSpec::one_client(42, 0, blocks).with_deletes(vec![(42, vec![(0, 1)])]);
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&base.encode()).unwrap())
        .unwrap();
    let (index, _) = resolve_build(&doc, &wire(&base)).unwrap();
    assert_eq!(index.known_clock(42), 20_001);
    let resent = UpdateSpec::one_client(
        42,
        1,
        vec![RawBlock::item(BlockSpec::child(
            (42, 0),
            ContentSpec::Deleted(20_000),
        ))],
    );
    let resolution = resolve_update(&doc, &index, &wire(&resent)).unwrap();
    assert_eq!(resolution.blocks()[0].exact, ExactPlace::Collected);
}

#[test]
fn a_shallow_type_chain_through_origins_resolves() {
    let update = nested_via_origins(42, 3, false);
    let doc = Doc::new();
    let resolution = resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).unwrap();
    // Element, text, element, text, element, text.
    assert_eq!(resolution.blocks().len(), 6);
    assert_eq!(resolution.blocks()[4].depth, 3);
}

/// Resolves, applies and commits one update the way a room would after a good check.
fn apply_resolved(doc: &Doc, index: &mut PlaceIndex, update: &UpdateSpec) {
    let mut resolution = resolve_update(doc, index, &wire(update)).unwrap();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&update.encode()).unwrap())
        .unwrap();
    index.commit(resolution.take_staged());
}

/// An image element (client 1, clock 0) with a `src` attribute (1:1), applied and indexed.
fn doc_with_image_src() -> (Doc, PlaceIndex) {
    let base = UpdateSpec::one_client(
        1,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("image".into()),
                "default",
            )),
            RawBlock::item(
                BlockSpec::child((1, 0), ContentSpec::Any(vec![AnySpec::Text("blob".into())]))
                    .with_parent_sub("src"),
            ),
        ],
    );
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&base.encode()).unwrap())
        .unwrap();
    let (index, _) = resolve_build(&doc, &wire(&base)).unwrap();
    (doc, index)
}

#[test]
fn an_attribute_resent_under_another_key_is_refused() {
    // Client 6 sets `title` on the image (6:0). Its next update sends clock 0 again as a
    // two-value `Any` under `src`, deletes 6:1 and adds a hostile value with origin 6:1:
    // yrs seats the inherited item under `src` from its left neighbour, but the stored
    // clock 0 sits under `title`, so the claims disagree on the key.
    let (doc, mut index) = doc_with_image_src();
    let title = UpdateSpec::one_client(
        6,
        0,
        vec![RawBlock::item(
            BlockSpec::child((1, 0), ContentSpec::Any(vec![AnySpec::Text("t".into())]))
                .with_parent_sub("title"),
        )],
    );
    apply_resolved(&doc, &mut index, &title);
    for resent in [
        ContentSpec::Any(vec![AnySpec::Text("t".into()), AnySpec::Text("u".into())]),
        ContentSpec::Deleted(2),
    ] {
        let hostile = UpdateSpec::one_client(
            6,
            0,
            vec![
                RawBlock::item(BlockSpec::child((1, 0), resent).with_parent_sub("src")),
                RawBlock::item(BlockSpec::inherited(
                    (6, 1),
                    ContentSpec::Any(vec![AnySpec::Text("evil".into())]),
                )),
            ],
        )
        .with_deletes(vec![(6, vec![(1, 1)])]);
        assert_eq!(
            resolve_update(&doc, &index, &wire(&hostile)).err(),
            Some(HandlerViolation::Structural)
        );
    }
}

#[test]
fn a_right_origin_on_a_keyed_item_is_refused_and_plain_competing_writes_pass() {
    // On the image's `src` (1:1 in the base): client 1 writes `src` again (clock 2) with
    // origin the old value and no right origin, as Yjs does. Client 7 then sends a keyed
    // item with only a right origin pointing at client 1's item: yrs and Yjs seat those
    // under different keys, so it is refused. Client 9's plain competing write with
    // origin the old value passes.
    let (doc, mut index) = doc_with_image_src();
    let blob = || ContentSpec::Any(vec![AnySpec::Text("blob".into())]);
    let first = UpdateSpec::one_client(
        1,
        2,
        vec![RawBlock::item(BlockSpec::inherited((1, 1), blob()))],
    );
    apply_resolved(&doc, &mut index, &first);
    let mut spec = BlockSpec::inherited((1, 1), blob());
    spec.origin = None;
    spec.right_origin = Some((1, 2));
    spec.parent = encoder::ParentSpec::Inherited;
    let right_only = UpdateSpec::one_client(7, 0, vec![RawBlock::item(spec)]);
    assert_eq!(
        resolve_update(&doc, &index, &wire(&right_only)).err(),
        Some(HandlerViolation::Structural)
    );
    let competing = UpdateSpec::one_client(
        9,
        0,
        vec![RawBlock::item(BlockSpec::inherited((1, 1), blob()))],
    );
    assert!(resolve_update(&doc, &index, &wire(&competing)).is_ok());
}

#[test]
fn equal_root_names_at_the_cap_are_interned_to_one_arc() {
    // Two clients, one root name at the cap each, then 49,998 items chained by origin
    // across both clients with the other client's root item as right origin: every
    // claim names the same root, and interning makes them all the same `Arc`.
    let name = "r".repeat(1_024);
    let mut first_blocks = vec![RawBlock::item(BlockSpec::root(
        ContentSpec::Deleted(1),
        &name,
    ))];
    for clock in 1..50_000_u32 {
        let mut spec = BlockSpec::inherited((2, clock - 1), ContentSpec::Deleted(1));
        spec.right_origin = Some((3, 0));
        first_blocks.push(RawBlock::item(spec));
    }
    let update = UpdateSpec {
        clients: vec![
            encoder::ClientSpec {
                client: 2,
                start_clock: 0,
                blocks: first_blocks,
            },
            encoder::ClientSpec {
                client: 3,
                start_clock: 0,
                blocks: vec![RawBlock::item(BlockSpec::root(
                    ContentSpec::Deleted(1),
                    &name,
                ))],
            },
        ],
        deletes: Vec::new(),
    };
    let doc = Doc::new();
    let mut resolution = resolve_update(&doc, &PlaceIndex::empty(), &wire(&update)).unwrap();
    let root_arc = |index: usize| match &resolution.blocks()[index].exact {
        NominalPlace::Root { name: shared, .. } => shared.clone(),
        other => panic!("root place at {index}: {other:?}"),
    };
    let first_root = root_arc(0);
    assert!(Arc::ptr_eq(&first_root, &root_arc(1)));
    assert!(Arc::ptr_eq(&first_root, &root_arc(50_000)));
    // Committing keeps the one shared allocation: both clients' stored root places are it.
    let mut index = PlaceIndex::empty();
    index.commit(resolution.take_staged());
    assert_eq!(index.known_clock(2), 50_000);
    for clock in [0, 49_999] {
        match index.nominal_at(Wid::new(2, clock)) {
            Some(NominalPlace::Root { name: shared, .. }) => {
                assert!(Arc::ptr_eq(&first_root, &shared))
            }
            other => panic!("stored place of (2, {clock}): {other:?}"),
        }
    }
    match index.nominal_at(Wid::new(3, 0)) {
        Some(NominalPlace::Root { name: shared, .. }) => {
            assert!(Arc::ptr_eq(&first_root, &shared))
        }
        other => panic!("stored place of (3, 0): {other:?}"),
    }
}

#[test]
fn a_resent_deleted_block_over_alternating_runs_resolves_by_its_tail() {
    // 20,000 element children alternating between two blockquote parents (clocks 2..),
    // so the stored runs alternate between the two parents and never merge. One resent
    // Deleted block over all of them, claiming the last child's parent, resolves by its
    // tail alone; claiming the other parent is refused at the tail.
    let mut blocks = vec![
        RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("blockquote".into()),
            "default",
        )),
        RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("blockquote".into()),
            "default",
        )),
    ];
    for i in 0..20_000_u32 {
        let parent = if i % 2 == 0 { (42, 0) } else { (42, 1) };
        blocks.push(RawBlock::item(BlockSpec::child(
            parent,
            ContentSpec::TypeXmlElement("paragraph".into()),
        )));
    }
    let base = UpdateSpec::one_client(42, 0, blocks);
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&base.encode()).unwrap())
        .unwrap();
    let (index, _) = resolve_build(&doc, &wire(&base)).unwrap();
    assert_eq!(index.known_clock(42), 20_002);
    // The last child (i = 19,999) sits under blockquote (42, 1).
    let resent = |parent: (u64, u32)| {
        UpdateSpec::one_client(
            42,
            2,
            vec![RawBlock::item(BlockSpec::child(
                parent,
                ContentSpec::Deleted(20_000),
            ))],
        )
    };
    assert!(resolve_update(&doc, &index, &wire(&resent((42, 1)))).is_ok());
    assert_eq!(
        resolve_update(&doc, &index, &wire(&resent((42, 0)))).err(),
        Some(HandlerViolation::Structural)
    );
}

/// One map parent, then 20,000 items under the keys `names(i)`, from clock 0 of `client`.
fn keyed_update(client: u64, names: impl Fn(u32) -> String) -> UpdateSpec {
    let mut blocks = vec![RawBlock::item(BlockSpec::root(
        ContentSpec::TypeXmlElement("paragraph".into()),
        "default",
    ))];
    for i in 0..20_000_u32 {
        blocks.push(RawBlock::item(
            BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(i64::from(i))]))
                .with_parent_sub(&names(i)),
        ));
    }
    UpdateSpec::one_client(client, 0, blocks)
}

/// The index after committing 20,000 distinct keys under client 42.
fn index_with_distinct_keys(doc: &Doc) -> PlaceIndex {
    let mut resolution = resolve_update(
        doc,
        &PlaceIndex::empty(),
        &wire(&keyed_update(42, |i| format!("key{i}"))),
    )
    .unwrap();
    assert_eq!(resolution.blocks().len(), 20_001);
    let mut index = PlaceIndex::empty();
    index.commit(resolution.take_staged());
    assert_eq!(index.known_clock(42), 20_001);
    index
}

#[test]
fn twenty_thousand_distinct_keys_resolve_and_commit_without_scanning() {
    // Interning by hash keeps this linear; the comparison counter proves it without wall
    // time. A name is compared only on a full-hash match, so new names compare about never
    // (0 over 20 measured runs, the hasher being randomly seeded each time), while a scan
    // would compare about 200 million times for these 20,001 distinct keys in each table.
    reset_intern_comparisons();
    let doc = Doc::new();
    let index = index_with_distinct_keys(&doc);
    assert!(
        intern_comparisons() <= 1_000,
        "{} comparisons",
        intern_comparisons()
    );
    // A resent item under the last key still finds its stored place.
    let resent = UpdateSpec::one_client(
        42,
        20_000,
        vec![RawBlock::item(
            BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(19_999)]))
                .with_parent_sub("key19999"),
        )],
    );
    assert!(resolve_update(&doc, &index, &wire(&resent)).is_ok());
}

#[test]
fn committing_twenty_thousand_known_keys_again_counts_each_hit() {
    // The same names under a new client stage again and are all hits in the index's table:
    // each hit costs at least one counted comparison, so a scan that bypasses the counter
    // reads 0 here.
    let doc = Doc::new();
    let mut index = index_with_distinct_keys(&doc);
    let mut second = resolve_update(
        &doc,
        &index,
        &wire(&keyed_update(43, |i| format!("key{i}"))),
    )
    .unwrap();
    reset_intern_comparisons();
    index.commit(second.take_staged());
    assert!(
        intern_comparisons() >= 20_001,
        "{} comparisons on the second commit",
        intern_comparisons()
    );
}

#[test]
fn resolving_one_key_twenty_thousand_times_counts_each_hit() {
    // Items under one repeated key in a single update are hits in the per-resolve
    // shared-name table after the first, so a scan there that bypasses the counter reads
    // near 0.
    let doc = Doc::new();
    let index = index_with_distinct_keys(&doc);
    reset_intern_comparisons();
    assert!(
        resolve_update(
            &doc,
            &index,
            &wire(&keyed_update(44, |_| "key0".to_owned()))
        )
        .is_ok()
    );
    assert!(
        intern_comparisons() >= 19_999,
        "{} comparisons resolving repeated keys",
        intern_comparisons()
    );
}

#[test]
fn resolving_the_last_of_many_keys_repeatedly_counts_linearly() {
    // 20,000 distinct keys fill the per-resolve table, then its last key repeats
    // 20,000 times. A hash hit counts once, so the total stays near 20,000; a
    // scan counting every element it reads counts about 20,000 per repeat.
    let doc = Doc::new();
    let mut blocks = vec![RawBlock::item(BlockSpec::root(
        ContentSpec::TypeXmlElement("paragraph".into()),
        "default",
    ))];
    for i in 0..20_000_u32 {
        blocks.push(RawBlock::item(
            BlockSpec::child((50, 0), ContentSpec::Any(vec![AnySpec::Int(i64::from(i))]))
                .with_parent_sub(&format!("key{i}")),
        ));
    }
    for _ in 0..20_000_u32 {
        blocks.push(RawBlock::item(
            BlockSpec::child((50, 0), ContentSpec::Any(vec![AnySpec::Int(1)]))
                .with_parent_sub("key19999"),
        ));
    }
    reset_intern_comparisons();
    assert!(
        resolve_update(
            &doc,
            &PlaceIndex::empty(),
            &wire(&UpdateSpec::one_client(50, 0, blocks))
        )
        .is_ok()
    );
    assert!(
        intern_comparisons() <= 25_000,
        "{} comparisons resolving the last key repeatedly",
        intern_comparisons()
    );
    assert!(
        intern_comparisons() >= 19_999,
        "{} comparisons resolving the last key repeatedly",
        intern_comparisons()
    );
}

#[test]
fn a_parent_sub_key_longer_than_the_cap_is_refused_and_one_at_the_cap_passes() {
    let at_cap = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(
                BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(1)]))
                    .with_parent_sub(&"k".repeat(1_024)),
            ),
        ],
    );
    let doc = Doc::new();
    assert!(resolve_update(&doc, &PlaceIndex::empty(), &wire(&at_cap)).is_ok());
    let mut over_spec = BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(1)]));
    over_spec.parent_sub = Some("k".repeat(1_025));
    let over_cap = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                "default",
            )),
            RawBlock::item(over_spec),
        ],
    );
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&over_cap)).err(),
        Some(HandlerViolation::Structural)
    );
}

/// A stored document whose root map `meta` holds `title` at (5, 0) and an unkeyed
/// value at (5, 1).
fn doc_with_keyed_root() -> (Doc, PlaceIndex) {
    let base = UpdateSpec::one_client(
        5,
        0,
        vec![
            RawBlock::item(
                BlockSpec::root(ContentSpec::Any(vec![AnySpec::Text("old".into())]), "meta")
                    .with_parent_sub("title"),
            ),
            RawBlock::item(BlockSpec::root(
                ContentSpec::Any(vec![AnySpec::Text("plain".into())]),
                "meta",
            )),
        ],
    );
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&base.encode()).unwrap())
        .unwrap();
    let state = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let (index, _) = resolve_build(&doc, &WireUpdate::decode(&state).unwrap()).unwrap();
    (doc, index)
}

#[test]
fn an_inherited_item_under_a_keyed_root_resolves_to_that_key() {
    // Client 9's item has origin (5, 0) and no parent bytes. yrs seats it under
    // meta["title"], taking the key from its left neighbour: the resolve must say
    // the same, and applying the update to a yrs document must land there.
    let (doc, index) = doc_with_keyed_root();
    assert_eq!(
        index.nominal_at(Wid::new(5, 0)),
        Some(NominalPlace::Root {
            name: "meta".into(),
            key: Some("title".into())
        })
    );
    let update = UpdateSpec::one_client(
        9,
        0,
        vec![RawBlock::item(BlockSpec::inherited(
            (5, 0),
            ContentSpec::Any(vec![AnySpec::Text("new".into())]),
        ))],
    );
    let resolution = resolve_update(&doc, &index, &wire(&update)).unwrap();
    let keyed_root = NominalPlace::Root {
        name: "meta".into(),
        key: Some("title".into()),
    };
    assert_eq!(resolution.blocks()[0].nominal, keyed_root);
    assert_eq!(resolution.blocks()[0].exact, keyed_root);
    doc.transact_mut()
        .apply_update(Update::decode_v1(&update.encode()).unwrap())
        .unwrap();
    let meta = doc.get_or_insert_map("meta");
    let txn = doc.transact();
    assert_eq!(
        meta.get(&txn, "title"),
        Some(Out::Any(Any::String("new".into())))
    );
}

#[test]
fn a_right_origin_on_a_keyed_root_item_is_refused() {
    // Yjs writes a null right origin on keyed items, roots included: an item seated
    // only by a right origin pointing at the keyed `title` value is refused, while
    // the same shape against the unkeyed root value at (5, 1) resolves.
    let (doc, index) = doc_with_keyed_root();
    let right_only = |target: (u64, u32)| {
        let mut spec =
            BlockSpec::inherited(target, ContentSpec::Any(vec![AnySpec::Text("x".into())]));
        spec.origin = None;
        spec.right_origin = Some(target);
        UpdateSpec::one_client(9, 0, vec![RawBlock::item(spec)])
    };
    assert_eq!(
        resolve_update(&doc, &index, &wire(&right_only((5, 0)))).err(),
        Some(HandlerViolation::Structural)
    );
    assert!(resolve_update(&doc, &index, &wire(&right_only((5, 1)))).is_ok());
}

#[test]
fn a_root_name_longer_than_the_cap_is_refused_and_one_at_the_cap_passes() {
    let doc = Doc::new();
    let at_cap = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            &"r".repeat(1_024),
        ))],
    );
    assert!(resolve_update(&doc, &PlaceIndex::empty(), &wire(&at_cap)).is_ok());
    let over_cap = UpdateSpec::one_client(
        42,
        0,
        vec![RawBlock::item(BlockSpec::root(
            ContentSpec::TypeXmlElement("paragraph".into()),
            &"r".repeat(1_025),
        ))],
    );
    assert_eq!(
        resolve_update(&doc, &PlaceIndex::empty(), &wire(&over_cap)).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_type_chain_stacked_over_a_stored_parent_past_the_cap_is_refused() {
    // Stored: 40 nested elements (total depths 1..=40) from client 42, committed.
    // Client 43 stacks more under the deepest stored element (42, 39): 24 more
    // levels stay within the total cap, 25 pass it, though each update on its own
    // is far shallower than the cap.
    let base = nested_elements(42, 40, false);
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&base.encode()).unwrap())
        .unwrap();
    let state = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    };
    let (index, _) = resolve_build(&doc, &WireUpdate::decode(&state).unwrap()).unwrap();
    assert_eq!(index.depth_at(Wid::new(42, 39)), Some(40));
    let stacked = |levels: u32| {
        let mut blocks = Vec::with_capacity(levels as usize);
        for level in 0..levels {
            let parent = if level == 0 {
                (42, 39)
            } else {
                (43, level - 1)
            };
            blocks.push(RawBlock::item(BlockSpec::child(
                parent,
                ContentSpec::TypeXmlElement("blockquote".into()),
            )));
        }
        UpdateSpec::one_client(43, 0, blocks)
    };
    let within = resolve_update(&doc, &index, &wire(&stacked(24))).unwrap();
    assert_eq!(within.blocks()[23].depth, 64);
    assert_eq!(
        resolve_update(&doc, &index, &wire(&stacked(25))).err(),
        Some(HandlerViolation::TooDeep)
    );
}

#[test]
fn a_skipped_gap_the_index_does_not_hold_is_refused() {
    // The index knows client 42 through clock 4. Real Skip bytes: starting at 4, a
    // Skip of two clocks steps over 4..6 before the carried block at 6; starting at
    // 3, the same Skip steps over 3..5, straddling the known clock. Neither gap is
    // held, so both updates are refused.
    let (doc, index) = loaded(42, "hi");
    assert_eq!(index.known_clock(42), 4);
    for (start_clock, gap, carried) in [(4, 4..6, 6), (3, 3..5, 5)] {
        let update = UpdateSpec::one_client(
            42,
            start_clock,
            vec![
                RawBlock::Skip {
                    len: 2,
                    info_extra: 0,
                },
                RawBlock::item(BlockSpec::child((42, 1), ContentSpec::Text("x".into()))),
            ],
        );
        let decoded = wire(&update);
        assert_eq!(decoded.clients[0].skipped, vec![gap]);
        assert_eq!(decoded.clients[0].blocks[0].id.clock, carried);
        assert_eq!(
            resolve_update(&doc, &index, &decoded).err(),
            Some(HandlerViolation::Structural)
        );
    }
}

#[test]
fn a_skipped_gap_the_index_holds_is_accepted() {
    // Starting at 2, a Skip of two clocks steps over 2..4, wholly inside the known
    // clocks 0..4, before the carried block at 4. A delete reaching into the gap
    // (3..4) is covered by the known clock too.
    let (doc, index) = loaded(42, "hi");
    assert_eq!(index.known_clock(42), 4);
    for deleting in [false, true] {
        let deletes = if deleting {
            vec![(42, vec![(3, 1)])]
        } else {
            Vec::new()
        };
        let update = UpdateSpec::one_client(
            42,
            2,
            vec![
                RawBlock::Skip {
                    len: 2,
                    info_extra: 0,
                },
                RawBlock::item(BlockSpec::child((42, 1), ContentSpec::Text("x".into()))),
            ],
        )
        .with_deletes(deletes);
        let decoded = wire(&update);
        assert_eq!(decoded.clients[0].skipped, vec![2..4]);
        assert_eq!(decoded.clients[0].blocks[0].id.clock, 4);
        assert!(resolve_update(&doc, &index, &decoded).is_ok());
    }
}

#[test]
fn a_delete_reaching_into_an_unheld_skipped_gap_is_refused() {
    // The refusal comes from the entry rule: starting at 4, a Skip of two clocks
    // steps over 4..6, past the known clock 4, before carried blocks at 6 and 7.
    // The end clock (8) covers the delete range 4..6 on its own, so the delete
    // limit would accept it. This pins the entry rule for a delete-carrying update,
    // not a separate delete rule.
    let (doc, index) = loaded(42, "hi");
    assert_eq!(index.known_clock(42), 4);
    let update = UpdateSpec::one_client(
        42,
        4,
        vec![
            RawBlock::Skip {
                len: 2,
                info_extra: 0,
            },
            RawBlock::item(BlockSpec::child((42, 1), ContentSpec::Text("a".into()))),
            RawBlock::item(BlockSpec::child((42, 1), ContentSpec::Text("b".into()))),
        ],
    )
    .with_deletes(vec![(42, vec![(4, 2)])]);
    let decoded = wire(&update);
    assert_eq!(decoded.clients[0].skipped, vec![4..6]);
    assert_eq!(decoded.end_clock(42), Some(8));
    assert_eq!(
        resolve_update(&doc, &index, &decoded).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_trailing_skip_past_the_known_clock_is_refused() {
    // A carried block at 4, then a trailing Skip of two clocks stepping over 5..7:
    // no block follows the gap, and the decoder's end clock stops at 5, but the
    // skipped range still ends past the known clock 4.
    let (doc, index) = loaded(42, "hi");
    assert_eq!(index.known_clock(42), 4);
    let update = UpdateSpec::one_client(
        42,
        4,
        vec![
            RawBlock::item(BlockSpec::child((42, 1), ContentSpec::Text("x".into()))),
            RawBlock::Skip {
                len: 2,
                info_extra: 0,
            },
        ],
    );
    let decoded = wire(&update);
    assert_eq!(decoded.clients[0].skipped, vec![5..7]);
    assert_eq!(decoded.end_clock(42), Some(5));
    assert_eq!(
        resolve_update(&doc, &index, &decoded).err(),
        Some(HandlerViolation::Structural)
    );
}

#[test]
fn a_skip_only_entry_past_the_known_clock_is_refused() {
    // Starting at 4, a lone Skip of two clocks steps over 4..6 and carries no
    // block at all; the range still ends past the known clock 4.
    let (doc, index) = loaded(42, "hi");
    assert_eq!(index.known_clock(42), 4);
    let update = UpdateSpec::one_client(
        42,
        4,
        vec![RawBlock::Skip {
            len: 2,
            info_extra: 0,
        }],
    );
    let decoded = wire(&update);
    assert_eq!(decoded.clients[0].skipped, vec![4..6]);
    assert!(decoded.clients[0].blocks.is_empty());
    assert_eq!(
        resolve_update(&doc, &index, &decoded).err(),
        Some(HandlerViolation::Structural)
    );
}
