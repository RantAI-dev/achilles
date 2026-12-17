//! The change rules on single applies: a key change on an `XmlText`, block removal
//! accounting, the top-level block limit, and a room whose loaded document is not plain
//! Docs XML. Each edit goes through wire decode, `check_update`, apply and
//! `validate_changes`, as the room does.

use std::collections::BTreeSet;
use std::path::PathBuf;

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate};
use achilles_doc_codec::y_stats;
use sqlx::PgPool;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{
    Doc, Text, Transact, Update, Xml, XmlElementPrelim, XmlFragment, XmlFragmentRef, XmlOut,
    XmlTextPrelim,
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
    let doc = Doc::new();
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
    let src = Doc::new();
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
async fn a_key_change_on_an_xml_text_is_refused() {
    let src = Doc::new();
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
    let doc = Doc::new();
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
    let doc = Doc::new();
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
