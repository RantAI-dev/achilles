//! The change rules on single applies: a key change on an `XmlText`, block removal accounting, the
//! top-level block limit, and a room whose loaded document is not plain Docs XML.

use std::path::PathBuf;

use achilles_crdt::{ChangeRecorder, Changes, HandlerViolation, PathSeg, RootKind};
use achilles_doc_codec::y_stats;
use yrs::updates::decoder::Decode;
use yrs::{
    Doc, Transact, Update, Xml, XmlElementPrelim, XmlFragment, XmlFragmentRef, XmlTextPrelim,
};

use crate::ROOT;
use crate::convert::fragment_to_ynodes;
use crate::room_state::{DocsRoomState, build};
use crate::validate::validate_changes;

const DECLARED: &[(&str, RootKind)] = &[(ROOT, RootKind::XmlFragment)];

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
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

/// The changes of recorded applying `edit` to `doc`.
fn record(doc: &Doc, edit: &[u8]) -> Changes {
    let mut recorder = ChangeRecorder::start(doc, DECLARED);
    recorder
        .apply(doc, Update::decode_v1(edit).unwrap())
        .unwrap();
    recorder.finish()
}

/// A source document of `count` paragraphs, each holding the text "x", and its base update.
fn paragraphs(count: usize) -> (Doc, XmlFragmentRef, Vec<u8>) {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment(ROOT);
    let base = {
        let mut txn = src.transact_mut();
        for _ in 0..count {
            let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            paragraph.push_back(&mut txn, XmlTextPrelim::new("x"));
        }
        txn.encode_update_v1()
    };
    (src, fragment, base)
}

#[test]
fn a_key_change_on_an_xml_text_is_refused() {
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
    let changes = record(&dst, &edit);
    assert!(
        changes.paths.iter().any(
            |path| path.keys_changed && path.path == vec![PathSeg::Index(0), PathSeg::Index(0)]
        )
    );
    assert_eq!(
        validate_changes(&dst, &changes, &mut state),
        Err(HandlerViolation::Structural)
    );
}

#[test]
fn a_removed_block_leaves_the_room_state_with_its_count() {
    let (src, fragment, base) = paragraphs(3);
    let (dst, mut state) = loaded(&base);
    // The paragraphs are identical, so each one counts the same.
    assert_eq!(state.blocks.len(), 3);
    let per_block = state.total / 3;
    let edit = {
        let mut txn = src.transact_mut();
        fragment.remove(&mut txn, 0);
        txn.encode_update_v1()
    };
    let changes = record(&dst, &edit);
    assert_eq!(
        validate_changes(&dst, &changes, &mut state),
        Ok(Default::default())
    );
    assert_eq!(state.blocks.len(), 2);
    assert_eq!(state.total, 2 * per_block);
}

#[test]
fn the_room_state_total_is_the_codec_count_of_the_whole_fragment() {
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&fixture("three-blocks-base.bin")).unwrap())
        .unwrap();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    let txn = doc.transact();
    let nodes = fragment_to_ynodes(&fragment, &txn).unwrap();
    assert_eq!(build(&doc).total, y_stats(&nodes).nodes);
}

#[test]
fn more_top_level_blocks_than_the_limit_are_refused() {
    let (src, fragment, base) = paragraphs(40_000);
    let (dst, mut state) = loaded(&base);
    let edit = {
        let mut txn = src.transact_mut();
        fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        txn.encode_update_v1()
    };
    let changes = record(&dst, &edit);
    assert_eq!(
        validate_changes(&dst, &changes, &mut state),
        Err(HandlerViolation::TooManyTopLevelBlocks)
    );
}

#[test]
fn a_room_loaded_with_a_non_xml_child_refuses_every_change() {
    let (dst, mut state) = loaded(&fixture("content-any-before-paragraph-invalid.bin"));
    assert!(state.poisoned);
    let changes = record(&dst, &fixture("paragraph-plain.bin"));
    assert_eq!(
        validate_changes(&dst, &changes, &mut state),
        Err(HandlerViolation::Structural)
    );
}
