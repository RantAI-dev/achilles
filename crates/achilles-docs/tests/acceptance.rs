#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! achilles-docs acceptance tests (W4-3 PR A, plan items 3 to 7). The fixtures in tests/fixtures are
//! Yjs v1 updates written by gen.ts, with the expected ProseMirror JSON beside each valid one. Every
//! test panics in todo!() until the build lands the converter and DocsHandler. Written before the
//! build; do not edit to make a test pass.

use std::any::Any;
use std::collections::BTreeSet;
use std::path::PathBuf;

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    ApplyError, ChangeRecorder, CompactionExtractor, CrdtAssetHandler, HandlerLimits,
    HandlerViolation, RootKind, WireUpdate,
};
use achilles_doc_codec::{PmNode, Repairs, YNode, y_to_pm};
use achilles_docs::DocsHandler;
use achilles_docs::convert::{ConvertError, block_at, block_ids, fragment_to_ynodes};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{Doc, Transact, Update, XmlElementPrelim, XmlElementRef, XmlFragment};

/// The root every Docs update writes to.
const ROOT: &str = "default";

/// The valid fixtures, each with the blob ids its content references.
const VALID: &[(&str, &[&str])] = &[
    ("paragraph-plain", &[]),
    ("heading-level-2", &[]),
    ("marks-bold-link", &[]),
    ("table-small", &[]),
    (
        "image-blob-valid",
        &["0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90"],
    ),
];

/// The fixtures that a recorded apply into an empty document refuses as structural.
const INVALID: &[&str] = &[
    "image-blob-scheme-invalid",
    "script-element-invalid",
    "content-any-before-paragraph-invalid",
    "root-map-key-invalid",
    "other-root-create-invalid",
];

const BLOB_A: &str = "0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d90";

fn fixture(name: &str) -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name);
    std::fs::read(&path).unwrap_or_else(|err| panic!("read {}: {err}", path.display()))
}

fn update(name: &str) -> Update {
    Update::decode_v1(&fixture(name)).unwrap()
}

/// The handler under test. No test here reaches the database, so the pool never connects.
fn handler() -> DocsHandler {
    let pool = PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap();
    DocsHandler::new(pool)
}

/// The room pipeline for one update's bytes: wire decode, `check_update`, recorded apply,
/// `validate_changes`. A refusal at any stage is that stage's violation.
fn validate_apply(
    handler: &DocsHandler,
    doc: &Doc,
    state: &mut Box<dyn Any + Send>,
    bytes: &[u8],
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let wire = WireUpdate::decode(bytes).map_err(|_| HandlerViolation::Structural)?;
    handler.check_update(doc, &wire, &mut **state)?;
    let mut recorder = ChangeRecorder::start(doc, handler.roots());
    recorder
        .apply(doc, Update::decode_v1(bytes).unwrap())
        .unwrap();
    let changes = recorder.finish();
    handler.validate_changes(doc, &changes, &mut **state)
}

/// The base of the node-count tests: ten blockquotes of 19,999 rules each, so 200,000 nodes (a
/// blockquote counts one, a rule one). Returns the source document, its first blockquote (the
/// edits extend it), and the base update.
fn wide_base() -> (Doc, XmlElementRef, Vec<u8>) {
    let src = Doc::new();
    let fragment = src.get_or_insert_xml_fragment(ROOT);
    let mut txn = src.transact_mut();
    let mut first = None;
    for block in 0..10 {
        let quote = fragment.push_back(&mut txn, XmlElementPrelim::empty("blockquote"));
        // push_front, not push_back: push_back rescans the children on every insert, and
        // 19,999 of them per quote made this builder quadratic (105 s). The rules are
        // identical, so reversing their order changes neither the document nor its size.
        for _ in 0..19_999 {
            quote.push_front(&mut txn, XmlElementPrelim::empty("horizontalRule"));
        }
        if block == 0 {
            first = Some(quote);
        }
    }
    let base = txn.encode_update_v1();
    drop(txn);
    (src, first.unwrap(), base)
}

#[tokio::test]
async fn valid_fixtures_convert_to_their_expected_pm_json_with_no_repairs() {
    for (name, _) in VALID {
        let doc = achilles_crdt::new_document();
        doc.transact_mut()
            .apply_update(update(&format!("{name}.bin")))
            .unwrap();
        let fragment = doc.get_or_insert_xml_fragment(ROOT);
        let txn = doc.transact();
        let nodes = fragment_to_ynodes(&fragment, &txn).unwrap();
        let (pm, repairs) = y_to_pm(&nodes).unwrap();
        let expected: PmNode =
            serde_json::from_slice(&fixture(&format!("{name}.pm.json"))).unwrap();
        assert_eq!(pm, expected, "fixture {name}");
        assert_eq!(repairs, Repairs::default(), "fixture {name}");
    }
}

#[tokio::test]
async fn valid_fixtures_validate_and_return_the_blob_ids_they_reference() {
    let handler = handler();
    for (name, blobs) in VALID {
        let doc = achilles_crdt::new_document();
        let mut state = handler.room_state(&doc);
        let expected: BTreeSet<Uuid> = blobs
            .iter()
            .map(|id| Uuid::parse_str(id).unwrap())
            .collect();
        assert_eq!(
            validate_apply(&handler, &doc, &mut state, &fixture(&format!("{name}.bin"))),
            Ok(expected),
            "fixture {name}"
        );
    }
}

#[tokio::test]
async fn invalid_fixtures_are_refused_as_structural() {
    let handler = handler();
    for name in INVALID {
        let doc = achilles_crdt::new_document();
        let mut state = handler.room_state(&doc);
        assert_eq!(
            validate_apply(&handler, &doc, &mut state, &fixture(&format!("{name}.bin"))),
            Err(HandlerViolation::Structural),
            "fixture {name}"
        );
    }
}

#[tokio::test]
async fn a_write_to_an_undeclared_root_is_refused_once_the_root_exists() {
    let handler = handler();
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(update("other-root-create-invalid.bin"))
        .unwrap();
    let mut state = handler.room_state(&doc);
    let mut recorder = ChangeRecorder::start(&doc, handler.roots());
    recorder
        .apply(&doc, update("other-root-change-invalid.bin"))
        .unwrap();
    let changes = recorder.finish();
    // The root is not declared, so no branch is recorded for it; it still shows as changed,
    // and not new. The loaded document already holds it, so the room state is poisoned and
    // the check refuses the change before any apply in the room pipeline.
    assert_eq!(changes.changed_roots, vec!["other".to_owned()]);
    assert!(changes.new_roots.is_empty());
    let wire = WireUpdate::decode(&fixture("other-root-change-invalid.bin")).unwrap();
    assert_eq!(
        handler.check_update(&doc, &wire, &mut *state),
        Err(HandlerViolation::Structural)
    );
}

#[tokio::test]
async fn an_update_with_a_missing_predecessor_is_pending_in_an_empty_document() {
    let handler = handler();
    let doc = achilles_crdt::new_document();
    let mut recorder = ChangeRecorder::start(&doc, handler.roots());
    let result = recorder.apply(&doc, update("gap-internal-skip.bin"));
    assert_eq!(result, Err(ApplyError::Pending));
}

#[tokio::test]
async fn a_content_any_child_fails_conversion_even_beside_a_valid_sibling() {
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(update("content-any-before-paragraph-invalid.bin"))
        .unwrap();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    let txn = doc.transact();
    assert_eq!(block_ids(&fragment, &txn).len(), 2);
    assert_eq!(block_at(&fragment, 0, &txn), Err(ConvertError::Unsupported));
    let second = block_at(&fragment, 1, &txn).unwrap().unwrap();
    assert!(matches!(&second.node, YNode::Element { name, .. } if name == "paragraph"));
    assert!(block_at(&fragment, 2, &txn).unwrap().is_none());
    assert_eq!(
        fragment_to_ynodes(&fragment, &txn),
        Err(ConvertError::Unsupported)
    );
}

#[tokio::test]
async fn an_edit_in_block_two_validates_only_that_block() {
    let handler = handler();
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(update("three-blocks-base.bin"))
        .unwrap();
    let mut state = handler.room_state(&doc);
    let wire = WireUpdate::decode(&fixture("three-blocks-edit-block-2.bin")).unwrap();
    handler.check_update(&doc, &wire, &mut *state).unwrap();
    let mut recorder = ChangeRecorder::start(&doc, handler.roots());
    recorder
        .apply(&doc, update("three-blocks-edit-block-2.bin"))
        .unwrap();
    let changes = recorder.finish();
    let fragment = doc.get_or_insert_xml_fragment(ROOT);
    let txn = doc.transact();
    let block_ids = block_ids(&fragment, &txn);
    assert_eq!(block_ids.len(), 3);
    assert!(
        changes
            .changed
            .contains(&yrs::branch::BranchID::Nested(block_ids[1])),
        "block two is among the changed branches"
    );
    assert!(
        !changes
            .changed
            .contains(&yrs::branch::BranchID::Nested(block_ids[0])),
        "block one is not among the changed branches"
    );
    assert!(
        !changes
            .changed
            .contains(&yrs::branch::BranchID::Nested(block_ids[2])),
        "block three is not among the changed branches"
    );
    // Blocks one and three are images that reference blobs. Only block two is validated, so neither
    // reference comes back.
    assert_eq!(
        handler.validate_changes(&doc, &changes, &mut *state),
        Ok(BTreeSet::new())
    );
}

#[tokio::test]
async fn the_node_total_is_refused_past_200000_and_a_deletion_is_not() {
    let handler = handler();
    let (src, first, base) = wide_base();
    let delete = {
        let mut txn = src.transact_mut();
        first.remove_range(&mut txn, 0, 1);
        txn.encode_update_v1()
    };
    let add = {
        let mut txn = src.transact_mut();
        first.push_back(&mut txn, XmlElementPrelim::empty("horizontalRule"));
        txn.encode_update_v1()
    };
    // Each check starts from the base document, so the two edits do not stack.
    let check = |edit: &[u8]| {
        let doc = achilles_crdt::new_document();
        doc.transact_mut()
            .apply_update(Update::decode_v1(&base).unwrap())
            .unwrap();
        let mut state = handler.room_state(&doc);
        let wire = WireUpdate::decode(edit).unwrap();
        handler.check_update(&doc, &wire, &mut *state).unwrap();
        let mut recorder = ChangeRecorder::start(&doc, handler.roots());
        recorder
            .apply(&doc, Update::decode_v1(edit).unwrap())
            .unwrap();
        let changes = recorder.finish();
        handler.validate_changes(&doc, &changes, &mut *state)
    };
    // 199,999 nodes after the deletion: accepted.
    assert_eq!(check(&delete), Ok(BTreeSet::new()));
    // 200,001 nodes after the addition: refused.
    assert_eq!(check(&add), Err(HandlerViolation::TooManyNodes));
}

#[tokio::test]
async fn extract_returns_the_plain_text_and_the_blob_ids_of_the_document() {
    let handler = handler();
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(update("paragraph-plain.bin"))
        .unwrap();
    doc.transact_mut()
        .apply_update(update("image-blob-valid.bin"))
        .unwrap();
    let content = handler.extract(&doc).unwrap();
    assert_eq!(content.text, "Hello world");
    assert_eq!(
        content.blob_ids,
        BTreeSet::from([Uuid::parse_str(BLOB_A).unwrap()])
    );
}

#[tokio::test]
async fn the_docs_limits_are_one_mib_per_update_and_eight_mib_per_document() {
    assert_eq!(
        handler().limits(),
        HandlerLimits {
            max_update_bytes: 1_048_576,
            max_document_bytes: 8_388_608,
        }
    );
}

#[tokio::test]
async fn the_docs_handler_is_the_doc_kind_and_reads_the_default_fragment_root() {
    let handler = handler();
    assert_eq!(handler.kind(), AssetKind::Doc);
    assert_eq!(handler.roots(), &[("default", RootKind::XmlFragment)][..]);
}
