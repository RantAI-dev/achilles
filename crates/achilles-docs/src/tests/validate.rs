//! The change rules on single applies: a key change on an `XmlText`, block removal
//! accounting, the top-level block limit, and a room whose loaded document is not plain
//! Docs XML. Each edit goes through wire decode, `check_update`, apply and
//! `validate_changes`, as the room does.

use std::collections::BTreeSet;
use std::path::PathBuf;

#[path = "../../../achilles-crdt/tests/support/encoder.rs"]
mod encoder;

use achilles_crdt::{
    ChangeRecorder, Changes, CrdtAssetHandler, HandlerViolation, WireUpdate, new_document,
};
use achilles_doc_codec::y_stats;
use encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{
    ClientID, Doc, Options, ReadTxn, Text, Transact, Update, Xml, XmlElementPrelim, XmlFragment,
    XmlFragmentRef, XmlOut, XmlTextPrelim,
};

use crate::ROOT;
use crate::convert::fragment_to_ynodes;
use crate::handler::DocsHandler;
use crate::room_state::{DocsRoomState, build};

const S: HandlerViolation = HandlerViolation::Structural;

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
}

fn handler() -> DocsHandler {
    let pool = PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap();
    DocsHandler::new(pool)
}

/// A document with `base` applied, and the room state built from it.
fn loaded(base: &[u8]) -> (Doc, DocsRoomState) {
    let doc = new_document();
    doc.transact_mut()
        .apply_update(Update::decode_v1(base).unwrap())
        .unwrap();
    let state = build(&doc);
    (doc, state)
}

/// The full room pipeline for one edit, against the handler's own state shape.
fn apply_checked(
    handler: &DocsHandler,
    doc: &Doc,
    state: &mut DocsRoomState,
    edit: &[u8],
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let wire = WireUpdate::decode(edit).map_err(|_| S)?;
    handler.check_update(doc, &wire, state)?;
    let mut recorder = ChangeRecorder::start(doc, handler.roots());
    recorder
        .apply(doc, Update::decode_v1(edit).unwrap())
        .unwrap();
    let changes = recorder.finish();
    handler.validate_changes(doc, &changes, state)
}

/// A source document of `count` paragraphs, each holding the text "x", and its base update.
/// Blocks are pushed at the front: `push_back` rescans the fragment on every insert and
/// made these tests take over a minute each.
fn paragraphs(count: usize) -> (Doc, XmlFragmentRef, Vec<u8>) {
    let src = new_document();
    let fragment = src.get_or_insert_xml_fragment(ROOT);
    let base = {
        let mut txn = src.transact_mut();
        for _ in 0..count {
            let paragraph = fragment.push_front(&mut txn, XmlElementPrelim::empty("paragraph"));
            paragraph.push_back(&mut txn, XmlTextPrelim::new("x"));
        }
        txn.encode_update_v1()
    };
    (src, fragment, base)
}

#[tokio::test]
async fn an_inherited_key_under_a_keyed_root_is_refused() {
    // Stored: client 5 clock 0 is a paragraph at the root under key `title`.
    // Client 9's paragraph inherits its place from (5, 0): yrs seats it under
    // that key, so the unkeyed root slot must not accept it. The room built from
    // this document is poisoned at load, so the state here carries only the place
    // index crdt builds for it: the refusal must come from the root slot itself.
    let base = UpdateSpec::one_client(
        5,
        0,
        vec![RawBlock::item(
            BlockSpec::root(ContentSpec::TypeXmlElement("paragraph".into()), ROOT)
                .with_parent_sub("title"),
        )],
    );
    let (dst, _) = loaded(&base.encode());
    let state_bytes = {
        let txn = dst.transact();
        txn.encode_state_as_update_v1(&yrs::StateVector::default())
    };
    let (index, _) =
        achilles_crdt::resolve_build(&dst, &WireUpdate::decode(&state_bytes).unwrap()).unwrap();
    let mut state = DocsRoomState {
        index,
        block_index: Default::default(),
        staged: None,
        added_roots: Vec::new(),
        blocks: std::collections::BTreeMap::new(),
        total: 0,
        poisoned: false,
        converted: 0,
    };
    let hostile = UpdateSpec::one_client(
        9,
        0,
        vec![RawBlock::item(BlockSpec::inherited(
            (5, 0),
            ContentSpec::TypeXmlElement("paragraph".into()),
        ))],
    );
    let wire = WireUpdate::decode(&hostile.encode()).unwrap();
    assert_eq!(
        handler().check_update(&dst, &wire, &mut state),
        Err(HandlerViolation::Structural)
    );
}

#[tokio::test]
async fn a_key_change_on_an_xml_text_is_refused() {
    let src = new_document();
    let fragment = src.get_or_insert_xml_fragment(ROOT);
    let (text, base) = {
        let mut txn = src.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("hi"));
        (text, txn.encode_update_v1())
    };
    let (dst, mut state) = loaded(&base);
    let edit = {
        let mut txn = src.transact_mut();
        text.insert_attribute(&mut txn, "lang", "en");
        txn.encode_update_v1()
    };
    assert_eq!(
        apply_checked(&handler(), &dst, &mut state, &edit),
        Err(HandlerViolation::Structural)
    );
}

#[tokio::test]
async fn a_removed_block_leaves_the_room_state_with_its_count() {
    let (src, fragment, base) = paragraphs(3);
    let (dst, mut state) = loaded(&base);
    assert_eq!(state.blocks.len(), 3);
    let per_block = state.total / 3;
    let edit = {
        let mut txn = src.transact_mut();
        fragment.remove(&mut txn, 0);
        txn.encode_update_v1()
    };
    assert_eq!(
        apply_checked(&handler(), &dst, &mut state, &edit),
        Ok(BTreeSet::new())
    );
    assert_eq!(state.blocks.len(), 2);
    assert_eq!(state.total, 2 * per_block);
}

#[tokio::test]
async fn the_room_state_total_is_the_codec_count_of_the_whole_fragment() {
    let doc = new_document();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&fixture("three-blocks-base.bin")).unwrap())
        .unwrap();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    let txn = doc.transact();
    let nodes = fragment_to_ynodes(&fragment, &txn).unwrap();
    assert_eq!(build(&doc).total, y_stats(&nodes).nodes);
}

#[tokio::test]
async fn more_top_level_blocks_than_the_limit_are_refused() {
    let (src, fragment, base) = paragraphs(40_000);
    let (dst, mut state) = loaded(&base);
    let edit = {
        let mut txn = src.transact_mut();
        fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        txn.encode_update_v1()
    };
    assert_eq!(
        apply_checked(&handler(), &dst, &mut state, &edit),
        Err(HandlerViolation::TooManyTopLevelBlocks)
    );
}

#[tokio::test]
async fn a_room_loaded_with_a_non_xml_child_refuses_every_change() {
    let (dst, mut state) = loaded(&fixture("content-any-before-paragraph-invalid.bin"));
    assert!(state.poisoned);
    assert_eq!(
        apply_checked(
            &handler(),
            &dst,
            &mut state,
            &fixture("paragraph-plain.bin")
        ),
        Err(HandlerViolation::Structural)
    );
}

#[tokio::test]
async fn ten_thousand_paragraphs_in_one_update_convert_once_each() {
    let (_src, _fragment, base) = paragraphs(10_000);
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &base),
        Ok(BTreeSet::new())
    );
    assert_eq!(state.converted, 10_000);
    assert_eq!(state.blocks.len(), 10_000);
}

#[tokio::test]
async fn deleting_one_block_of_many_removes_only_that_block() {
    let (src, fragment, base) = paragraphs(40_000);
    let handler = handler();
    let (dst, mut state) = loaded(&base);
    let per_block = state.total / 40_000;
    let total_before = state.total;
    let edit = {
        let mut txn = src.transact_mut();
        fragment.remove(&mut txn, 20_000);
        txn.encode_update_v1()
    };
    assert_eq!(
        apply_checked(&handler, &dst, &mut state, &edit),
        Ok(BTreeSet::new())
    );
    assert_eq!(state.blocks.len(), 39_999);
    assert_eq!(state.total, total_before - per_block);
}

#[tokio::test]
async fn one_character_in_a_large_document_converts_one_block() {
    let (src, fragment, base) = paragraphs(40_000);
    let handler = handler();
    let (dst, mut state) = loaded(&base);
    assert_eq!(state.converted, 0);
    let edit = {
        let txn = src.transact();
        let Some(XmlOut::Element(paragraph)) = fragment.get(&txn, 0) else {
            panic!("first block is an element");
        };
        let Some(XmlOut::Text(text)) = paragraph.get(&txn, 0) else {
            panic!("first child is a text");
        };
        drop(txn);
        let mut txn = src.transact_mut();
        text.insert(&mut txn, 1, "y");
        txn.encode_update_v1()
    };
    assert_eq!(
        apply_checked(&handler, &dst, &mut state, &edit),
        Ok(BTreeSet::new())
    );
    assert_eq!(state.converted, 1);
}

/// A raw yrs document holding `update`'s blocks, for room-state builds from stored docs.
fn doc_from(update: &UpdateSpec) -> Doc {
    let doc = new_document();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&update.encode()).unwrap())
        .unwrap();
    doc
}

/// A heading element followed by one `level` attribute holding `values`.
fn multi_value_heading(values: Vec<AnySpec>, deletes: Vec<(u64, Vec<(u32, u32)>)>) -> UpdateSpec {
    UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("heading".into()),
                ROOT,
            )),
            RawBlock::item(
                BlockSpec::child((42, 0), ContentSpec::Any(values)).with_parent_sub("level"),
            ),
        ],
    )
    .with_deletes(deletes)
}

#[tokio::test]
async fn a_wholly_known_multi_value_attribute_passes_the_live_check() {
    // Stored: heading (0), two `level` items (1, 2). The resent two-value
    // block covers clocks 1..3, all known: nothing of it is integrated, so the live
    // check passes it without consulting any delete set.
    let base = UpdateSpec::one_client(
        42,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("heading".into()),
                ROOT,
            )),
            RawBlock::item(
                BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Int(2)]))
                    .with_parent_sub("level"),
            ),
            RawBlock::item(
                BlockSpec::child((42, 0), ContentSpec::Any(vec![AnySpec::Text("x".into())]))
                    .with_parent_sub("level"),
            ),
        ],
    );
    let doc = doc_from(&base);
    let handler = handler();
    let mut state = build(&doc);
    let resent = UpdateSpec::one_client(
        42,
        1,
        vec![RawBlock::item(
            BlockSpec::child(
                (42, 0),
                ContentSpec::Any(vec![AnySpec::Int(2), AnySpec::Int(3)]),
            )
            .with_parent_sub("level"),
        )],
    );
    let wire = WireUpdate::decode(&resent.encode()).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
}

#[tokio::test]
async fn a_stored_multi_value_attribute_is_judged_whole_in_a_build() {
    // In a build nothing counts as known: the whole block must lie in the encoded
    // state's own delete set. With both values live it does not, so the rebuilt room
    // is poisoned.
    let handler = handler();
    let doc = doc_from(&multi_value_heading(
        vec![AnySpec::Int(2), AnySpec::Int(3)],
        Vec::new(),
    ));
    let state = build(&doc);
    assert!(state.poisoned);
    // With only the first value deleted, yrs encodes the attribute split (a Deleted
    // block plus the surviving single value), so no multi-value block reaches the
    // check and the build passes.
    let doc = doc_from(&multi_value_heading(
        vec![AnySpec::Int(2), AnySpec::Int(3)],
        vec![(42, vec![(1, 1)])],
    ));
    let state = build(&doc);
    assert!(!state.poisoned);
    // With both values deleted in the stored state, the build passes.
    let doc = doc_from(&multi_value_heading(
        vec![AnySpec::Int(2), AnySpec::Int(3)],
        vec![(42, vec![(1, 2)])],
    ));
    let mut state = build(&doc);
    assert!(!state.poisoned);
    let wire = WireUpdate::decode(&multi_value_heading(vec![AnySpec::Int(1)], Vec::new()).encode())
        .unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
}

#[tokio::test]
async fn validate_changes_without_a_check_is_refused_and_poisons_the_room() {
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    assert_eq!(
        handler.validate_changes(&doc, &Changes::default(), &mut state),
        Err(S)
    );
    assert!(state.poisoned);
    let (_src, _fragment, base) = paragraphs(1);
    assert_eq!(apply_checked(&handler, &doc, &mut state, &base), Err(S));
}

#[tokio::test]
async fn an_applied_update_whose_validation_was_skipped_is_found_at_the_next_check() {
    let handler = handler();
    let (src, fragment, base) = paragraphs(1);
    let doc = new_document();
    let mut state = build(&doc);
    let wire = WireUpdate::decode(&base).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
    // Applied without validating: the staged set is left over and the index is behind.
    let mut recorder = ChangeRecorder::start(&doc, handler.roots());
    recorder
        .apply(&doc, Update::decode_v1(&base).unwrap())
        .unwrap();
    let _changes = recorder.finish();
    let edit = {
        let mut txn = src.transact_mut();
        fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        txn.encode_update_v1()
    };
    assert_eq!(apply_checked(&handler, &doc, &mut state, &edit), Err(S));
    assert!(state.poisoned);
}

#[tokio::test]
async fn a_check_that_was_not_applied_does_not_poison_the_room() {
    let handler = handler();
    let (_src, _fragment, base) = paragraphs(1);
    let doc = new_document();
    let mut state = build(&doc);
    let wire = WireUpdate::decode(&base).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
    // A second check drops the first staged set; nothing was applied, so the leftover
    // staged set alone must not refuse the room.
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
    assert!(!state.poisoned);
}

#[tokio::test]
async fn a_room_built_from_a_skip_gc_document_refuses_every_check() {
    let mut options = Options::with_client_id(ClientID::new(43));
    options.skip_gc = true;
    options.offset_kind = yrs::OffsetKind::Utf16;
    let doc = Doc::with_options(options);
    let handler = handler();
    let mut state = build(&doc);
    assert!(state.poisoned);
    let (_src, _fragment, base) = paragraphs(1);
    let wire = WireUpdate::decode(&base).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Err(S));
}

#[tokio::test]
async fn a_block_changed_and_deleted_in_one_update_is_accepted() {
    let (src, fragment, base) = paragraphs(1);
    let (dst, mut state) = loaded(&base);
    let edit = {
        let txn = src.transact();
        let Some(XmlOut::Element(paragraph)) = fragment.get(&txn, 0) else {
            panic!("first block is an element");
        };
        let Some(XmlOut::Text(text)) = paragraph.get(&txn, 0) else {
            panic!("first child is a text");
        };
        drop(txn);
        let mut txn = src.transact_mut();
        text.insert(&mut txn, 1, "y");
        fragment.remove(&mut txn, 0);
        txn.encode_update_v1()
    };
    assert_eq!(
        apply_checked(&handler(), &dst, &mut state, &edit),
        Ok(BTreeSet::new())
    );
}

#[tokio::test]
async fn empty_client_lists_are_accepted_by_check_update() {
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    let empty = UpdateSpec {
        clients: Vec::new(),
        deletes: Vec::new(),
    };
    let wire = WireUpdate::decode(&empty.encode()).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
    // A listed client with no blocks and no delete ranges is likewise empty.
    let listed = UpdateSpec {
        clients: vec![encoder::ClientSpec {
            client: 42,
            start_clock: 0,
            blocks: Vec::new(),
        }],
        deletes: vec![(42, Vec::new())],
    };
    let wire = WireUpdate::decode(&listed.encode()).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Ok(()));
}

/// The blob an image-with-src document references.
fn blob_set() -> BTreeSet<Uuid> {
    BTreeSet::from([Uuid::parse_str("0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90").unwrap()])
}

/// An image element (client, clock 0) with a `src` attribute (clock 1).
fn image_with_src(client: u64) -> UpdateSpec {
    UpdateSpec::one_client(
        client,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("image".into()),
                ROOT,
            )),
            RawBlock::item(
                BlockSpec::child(
                    (client, 0),
                    ContentSpec::Any(vec![AnySpec::Text(
                        "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90".into(),
                    )]),
                )
                .with_parent_sub("src"),
            ),
        ],
    )
}

#[tokio::test]
async fn an_attribute_resent_under_another_key_is_refused_by_check_update() {
    // Client 6 sets `title` on the image (6:0). Its next update sends clock 0 again as a
    // two-value `Any` under `src`, deletes 6:1 and adds a hostile value with origin 6:1:
    // `check_update` refuses on the key disagreement before anything is applied.
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &image_with_src(1).encode()),
        Ok(blob_set())
    );
    let title = UpdateSpec::one_client(
        6,
        0,
        vec![RawBlock::item(
            BlockSpec::child((1, 0), ContentSpec::Any(vec![AnySpec::Text("t".into())]))
                .with_parent_sub("title"),
        )],
    );
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &title.encode()),
        Ok(blob_set())
    );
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
        let wire = WireUpdate::decode(&hostile.encode()).unwrap();
        assert_eq!(handler.check_update(&doc, &wire, &mut state), Err(S));
    }
}

#[tokio::test]
async fn a_right_origin_on_a_keyed_item_is_refused_by_check_update() {
    // Client 1 rewrites `src` (its clock 0) with origin the old value and no right origin,
    // as Yjs writes it. Client 7's keyed item with only a right origin at client 1's item
    // is refused by `check_update`; client 9's plain competing write passes.
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    let blob = || {
        ContentSpec::Any(vec![AnySpec::Text(
            "/v1/blobs/0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90".into(),
        )])
    };
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &image_with_src(5).encode()),
        Ok(blob_set())
    );
    let first = UpdateSpec::one_client(
        1,
        0,
        vec![RawBlock::item(BlockSpec::inherited((5, 1), blob()))],
    );
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &first.encode()),
        Ok(blob_set())
    );
    let mut spec = BlockSpec::inherited((5, 1), blob());
    spec.origin = None;
    spec.right_origin = Some((1, 0));
    spec.parent = encoder::ParentSpec::Inherited;
    let right_only = UpdateSpec::one_client(7, 0, vec![RawBlock::item(spec)]);
    let wire = WireUpdate::decode(&right_only.encode()).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Err(S));
    let competing = UpdateSpec::one_client(
        9,
        0,
        vec![RawBlock::item(BlockSpec::inherited((5, 1), blob()))],
    );
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &competing.encode()),
        Ok(blob_set())
    );
}

#[tokio::test]
async fn two_clients_waiting_on_each_other_are_refused_by_check_update() {
    // 100's first block is a child of 200's second block and vice versa, each second
    // block a root: `check_update` refuses on the clock-order cycle.
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    let client = |id: u64, other: u64| encoder::ClientSpec {
        client: id,
        start_clock: 0,
        blocks: vec![
            RawBlock::item(BlockSpec::child((other, 1), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                ROOT,
            )),
        ],
    };
    let update = UpdateSpec {
        clients: vec![client(100, 200), client(200, 100)],
        deletes: Vec::new(),
    };
    let wire = WireUpdate::decode(&update.encode()).unwrap();
    assert_eq!(handler.check_update(&doc, &wire, &mut state), Err(S));
}

/// A paragraph holding `value` from client 1: element 0, XmlText 1, text at 2...
fn paragraph_spec(value: &str) -> UpdateSpec {
    UpdateSpec::one_client(
        1,
        0,
        vec![
            RawBlock::item(BlockSpec::root(
                ContentSpec::TypeXmlElement("paragraph".into()),
                ROOT,
            )),
            RawBlock::item(BlockSpec::child((1, 0), ContentSpec::TypeXmlText)),
            RawBlock::item(BlockSpec::child((1, 1), ContentSpec::Text(value.into()))),
        ],
    )
}

#[tokio::test]
async fn a_surrogate_pair_split_by_a_delete_survives_and_takes_the_next_insert() {
    // "he😀o" is five UTF-16 units (clocks 2..7); deleting clock 5 splits the pair.
    // The paragraph still validates, a following honest insert is accepted, and a room
    // rebuilt from the encoded state (which panicked on the byte-counting document)
    // accepts the next insert too.
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    assert_eq!(
        apply_checked(
            &handler,
            &doc,
            &mut state,
            &paragraph_spec("he\u{1f600}o").encode()
        ),
        Ok(BTreeSet::new())
    );
    let split = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(1, vec![(5, 1)])],
    };
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &split.encode()),
        Ok(BTreeSet::new())
    );
    let insert = |client: u64, ch: &str| {
        UpdateSpec::one_client(
            client,
            0,
            vec![RawBlock::item(BlockSpec::inherited(
                (1, 6),
                ContentSpec::Text(ch.into()),
            ))],
        )
    };
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &insert(9, "Z").encode()),
        Ok(BTreeSet::new())
    );
    let bytes = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&yrs::StateVector::default())
    };
    let rebuilt = new_document();
    rebuilt
        .transact_mut()
        .apply_update(Update::decode_v1(&bytes).unwrap())
        .unwrap();
    let mut state = build(&rebuilt);
    assert!(!state.poisoned);
    assert_eq!(
        apply_checked(&handler, &rebuilt, &mut state, &insert(10, "Q").encode()),
        Ok(BTreeSet::new())
    );
}

#[tokio::test]
async fn a_paragraph_holding_only_a_split_pair_can_be_deleted() {
    // "😀" alone (clocks 2,3): delete half the pair, then delete the paragraph. The
    // byte-counting document panicked building the room state after this sequence.
    let handler = handler();
    let doc = new_document();
    let mut state = build(&doc);
    assert_eq!(
        apply_checked(
            &handler,
            &doc,
            &mut state,
            &paragraph_spec("\u{1f600}").encode()
        ),
        Ok(BTreeSet::new())
    );
    let split = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(1, vec![(3, 1)])],
    };
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &split.encode()),
        Ok(BTreeSet::new())
    );
    let gone = UpdateSpec {
        clients: Vec::new(),
        deletes: vec![(1, vec![(0, 4)])],
    };
    assert_eq!(
        apply_checked(&handler, &doc, &mut state, &gone.encode()),
        Ok(BTreeSet::new())
    );
    let bytes = {
        let txn = doc.transact();
        txn.encode_state_as_update_v1(&yrs::StateVector::default())
    };
    let rebuilt = new_document();
    rebuilt
        .transact_mut()
        .apply_update(Update::decode_v1(&bytes).unwrap())
        .unwrap();
    assert!(!build(&rebuilt).poisoned);
}
