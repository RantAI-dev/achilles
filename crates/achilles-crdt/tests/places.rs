#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! Place resolution (W4-3) against the generic index: neighbours must
//! agree, predecessors must exist, cycles and deep new types are refused, and a check
//! stages ranges without touching the committed index.

#[path = "support/encoder.rs"]
mod encoder;

use achilles_crdt::{
    ExactPlace, HandlerViolation, NominalPlace, PlaceIndex, Wid, WireUpdate, resolve_build,
    resolve_update,
};
use encoder::{BlockSpec, ContentSpec, RawBlock, UpdateSpec, nested_via_origins};
use yrs::branch::{Branch, BranchID};
use yrs::updates::decoder::Decode;
use yrs::{
    Doc, ReadTxn, StateVector, Transact, Update, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlTextPrelim,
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
        ExactPlace::Root("default".into())
    );
    assert_eq!(
        resolution.blocks()[2].nominal,
        NominalPlace::Child {
            parent: achilles_crdt::Wid::new(42, 1),
            keyed: false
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
    // The document handed to resolve_update must be the one the index was built from:
    // known clocks come from its state vector, so an empty document here would refuse
    // the resent block as a missing predecessor however right the index is.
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
            keyed: false
        }
    );
}

#[test]
fn a_huge_root_name_shared_by_fifty_thousand_origins_resolves() {
    // One 500 KB root name, then 49,999 items chained by origin: each copies the place
    // Arc, never the name, so this finishes instead of copying about 25 GB.
    let huge = "r".repeat(500_000);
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
    assert!(matches!(
        &resolution.blocks()[49_999].exact,
        ExactPlace::Root(name) if name.len() == 500_000
    ));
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
