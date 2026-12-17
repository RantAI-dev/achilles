#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! ChangeRecorder acceptance tests (W4-3 PR A, plan item 2): the paths, changed roots and new roots
//! of one recorded apply. Each test panics in todo!() until the recorder lands. Written before the
//! build; do not edit to make a test pass.

use achilles_crdt::{ChangeRecorder, ChangedPath, Changes, PathSeg, RootKind};
use yrs::updates::decoder::Decode;
use yrs::{Doc, Map, Text, Transact, Update, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};

/// The declared roots of these tests: one fragment, as a Docs handler declares it.
const DECLARED: &[(&str, RootKind)] = &[("default", RootKind::XmlFragment)];

/// Applies `update` to `doc` with no recorder: the state a recorded edit starts from.
fn apply_unrecorded(doc: &Doc, update: &[u8]) {
    doc.transact_mut()
        .apply_update(Update::decode_v1(update).unwrap())
        .unwrap();
}

/// Records the apply of `update` to `doc` and returns what changed.
fn record(doc: &Doc, update: &[u8]) -> Changes {
    let mut recorder = ChangeRecorder::start(doc, DECLARED);
    recorder
        .apply(doc, Update::decode_v1(update).unwrap())
        .unwrap();
    recorder.finish()
}

fn at(root: &str, path: Vec<PathSeg>, keys_changed: bool) -> ChangedPath {
    ChangedPath {
        root: root.to_owned(),
        path,
        keys_changed,
    }
}

#[test]
fn an_insert_at_the_root_reports_the_root_and_the_inserted_position() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let base = {
        let mut txn = src.transact_mut();
        fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        txn.encode_update_v1()
    };
    let dst = Doc::new();
    apply_unrecorded(&dst, &base);
    let edit = {
        let mut txn = src.transact_mut();
        fragment.insert(&mut txn, 0, XmlElementPrelim::empty("heading"));
        txn.encode_update_v1()
    };
    let changes = record(&dst, &edit);
    assert_eq!(
        changes.paths,
        vec![
            at("default", vec![], false),
            at("default", vec![PathSeg::Index(0)], false),
        ]
    );
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.new_roots.is_empty());
}

#[test]
fn an_attribute_change_on_a_nested_element_is_a_keys_change_at_its_path() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let (heading, base) = {
        let mut txn = src.transact_mut();
        let quote = fragment.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
        let heading = quote.push_back(&mut txn, XmlElementPrelim::empty("heading"));
        heading.insert_attribute(&mut txn, "level", "1");
        (heading, txn.encode_update_v1())
    };
    let dst = Doc::new();
    apply_unrecorded(&dst, &base);
    let edit = {
        let mut txn = src.transact_mut();
        heading.insert_attribute(&mut txn, "level", "2");
        txn.encode_update_v1()
    };
    let changes = record(&dst, &edit);
    assert_eq!(
        changes.paths,
        vec![at(
            "default",
            vec![PathSeg::Index(0), PathSeg::Index(0)],
            true
        )]
    );
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.new_roots.is_empty());
}

#[test]
fn a_text_edit_two_levels_down_is_a_path_to_the_text_without_a_keys_change() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let (text, base) = {
        let mut txn = src.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("Hello"));
        (text, txn.encode_update_v1())
    };
    let dst = Doc::new();
    apply_unrecorded(&dst, &base);
    let edit = {
        let mut txn = src.transact_mut();
        text.insert(&mut txn, 5, "!");
        txn.encode_update_v1()
    };
    let changes = record(&dst, &edit);
    assert_eq!(
        changes.paths,
        vec![at(
            "default",
            vec![PathSeg::Index(0), PathSeg::Index(0)],
            false
        )]
    );
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.new_roots.is_empty());
}

#[test]
fn a_write_to_an_undeclared_existing_root_is_a_changed_root_and_no_path() {
    let src = Doc::new();
    let map = src.get_or_insert_map("other");
    let base = {
        let mut txn = src.transact_mut();
        map.insert(&mut txn, "k", "v1");
        txn.encode_update_v1()
    };
    let dst = Doc::new();
    apply_unrecorded(&dst, &base);
    let edit = {
        let mut txn = src.transact_mut();
        map.insert(&mut txn, "k", "v2");
        txn.encode_update_v1()
    };
    let changes = record(&dst, &edit);
    assert!(changes.paths.is_empty());
    assert_eq!(changes.changed_roots, vec!["other".to_owned()]);
    assert!(changes.new_roots.is_empty());
}

#[test]
fn a_write_that_creates_an_undeclared_root_reports_it_as_new() {
    let src = Doc::new();
    let map = src.get_or_insert_map("other");
    let edit = {
        let mut txn = src.transact_mut();
        map.insert(&mut txn, "k", "v1");
        txn.encode_update_v1()
    };
    let dst = Doc::new();
    let changes = record(&dst, &edit);
    assert!(changes.paths.is_empty());
    assert_eq!(changes.changed_roots, vec!["other".to_owned()]);
    assert_eq!(changes.new_roots, vec!["other".to_owned()]);
}
