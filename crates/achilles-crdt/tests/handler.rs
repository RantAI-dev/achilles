#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The change recorder (W4-3): one apply reports the roots it changed and created,
//! the nested branches its transaction lists, and its delete set. There are no event
//! paths any more: yrs lists every ancestor of a changed branch, so ids name the touched
//! branches directly and formats and deleted siblings cannot shift an index.

use achilles_crdt::{ChangeRecorder, RootKind, new_document};
use yrs::branch::{Branch, BranchID};
use yrs::types::Attrs;
use yrs::{Doc, ID, Map, Text, Transact, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};

fn record(doc: &Doc, roots: &[(&'static str, RootKind)], edit: &[u8]) -> achilles_crdt::Changes {
    use yrs::Update;
    use yrs::updates::decoder::Decode;
    let mut recorder = ChangeRecorder::start(doc, roots);
    recorder
        .apply(doc, Update::decode_v1(edit).unwrap())
        .unwrap();
    recorder.finish()
}

fn nested_id(element: &yrs::XmlElementRef) -> BranchID {
    let branch: &Branch = element.as_ref();
    branch.id()
}

#[test]
fn an_insert_at_a_root() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let edit = {
        let mut txn = src.transact_mut();
        fragment.push_back(&mut txn, XmlElementPrelim::empty("heading"));
        txn.encode_update_v1()
    };
    let dst = new_document();
    let roots = [("default", RootKind::XmlFragment)];
    let changes = record(&dst, &roots, &edit);
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.new_roots.is_empty());
    assert!(changes.deleted.is_empty());
}

#[test]
fn a_text_edit_two_levels_down() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let (paragraph, text, base) = {
        let mut txn = src.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("hi"));
        (paragraph, text, txn.encode_update_v1())
    };
    let dst = new_document();
    let _ = record(&dst, &[("default", RootKind::XmlFragment)], &base);
    let edit = {
        let mut txn = src.transact_mut();
        text.insert(&mut txn, 2, "!");
        txn.encode_update_v1()
    };
    let paragraph_id = nested_id(&paragraph);
    let text_id = {
        let branch: &Branch = text.as_ref();
        branch.id()
    };
    let changes = record(&dst, &[("default", RootKind::XmlFragment)], &edit);
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.changed.contains(&text_id));
    assert!(changes.changed.contains(&paragraph_id));
    assert!(changes.deleted.is_empty());
}

#[test]
fn an_attribute_change_lists_the_element_branch() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let (heading, base) = {
        let mut txn = src.transact_mut();
        let heading = fragment.push_back(&mut txn, XmlElementPrelim::empty("heading"));
        (heading, txn.encode_update_v1())
    };
    let dst = new_document();
    let _ = record(&dst, &[("default", RootKind::XmlFragment)], &base);
    let edit = {
        let mut txn = src.transact_mut();
        heading.insert_attribute(&mut txn, "level", 2);
        txn.encode_update_v1()
    };
    let changes = record(&dst, &[("default", RootKind::XmlFragment)], &edit);
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.changed.contains(&nested_id(&heading)));
}

#[test]
fn a_write_to_an_already_existing_undeclared_root() {
    use yrs::Update;
    use yrs::updates::decoder::Decode;
    let src = Doc::new();
    let other = src.get_or_insert_map("other");
    let base = {
        let mut txn = src.transact_mut();
        other.insert(&mut txn, "k".to_owned(), "v");
        txn.encode_update_v1()
    };
    let edit = {
        let mut txn = src.transact_mut();
        other.insert(&mut txn, "k2".to_owned(), "v2");
        txn.encode_update_v1()
    };
    let dst = new_document();
    // Load the root first, as some other replica's state would.
    dst.transact_mut()
        .apply_update(Update::decode_v1(&base).unwrap())
        .unwrap();
    let changes = record(&dst, &[("default", RootKind::XmlFragment)], &edit);
    assert_eq!(changes.changed_roots, vec!["other".to_owned()]);
    assert!(changes.new_roots.is_empty());
}

#[test]
fn a_new_root_is_changed_and_new() {
    let src = Doc::new();
    let other = src.get_or_insert_map("other");
    let edit = {
        let mut txn = src.transact_mut();
        other.insert(&mut txn, "k".to_owned(), "v");
        txn.encode_update_v1()
    };
    let dst = new_document();
    let changes = record(&dst, &[("default", RootKind::XmlFragment)], &edit);
    assert!(changes.changed_roots.contains(&"other".to_owned()));
    assert_eq!(changes.new_roots, vec!["other".to_owned()]);
}

#[test]
fn a_delete_is_reported_in_the_delete_set() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let (text, base) = {
        let mut txn = src.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("hi"));
        (text, txn.encode_update_v1())
    };
    let dst = new_document();
    let _ = record(&dst, &[("default", RootKind::XmlFragment)], &base);
    let edit = {
        let mut txn = src.transact_mut();
        text.remove_range(&mut txn, 0, 1);
        txn.encode_update_v1()
    };
    let text_id = {
        let branch: &Branch = text.as_ref();
        branch.id()
    };
    let changes = record(&dst, &[("default", RootKind::XmlFragment)], &edit);
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.changed.contains(&text_id));
    assert!(!changes.deleted.is_empty());
    // The string item is the clock after the XmlText branch item (clock 1).
    assert!(changes.deleted.contains(&ID::new(src.client_id(), 2)));
}

#[test]
fn a_format_item_lists_the_text_branch() {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment("default");
    let (text, base) = {
        let mut txn = src.transact_mut();
        let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
        let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("hi"));
        (text, txn.encode_update_v1())
    };
    let dst = new_document();
    let _ = record(&dst, &[("default", RootKind::XmlFragment)], &base);
    let edit = {
        let mut txn = src.transact_mut();
        text.format(&mut txn, 0, 2, Attrs::from([("bold".into(), true.into())]));
        txn.encode_update_v1()
    };
    let text_id = {
        let branch: &Branch = text.as_ref();
        branch.id()
    };
    let changes = record(&dst, &[("default", RootKind::XmlFragment)], &edit);
    assert_eq!(changes.changed_roots, vec!["default".to_owned()]);
    assert!(changes.changed.contains(&text_id));
    assert!(changes.deleted.is_empty());
}
