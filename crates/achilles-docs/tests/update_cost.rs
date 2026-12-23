#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    reason = "tests"
)]
//! The work of one document update is bounded. Updates of honest clients pass the handler as the
//! server builds it; a handler with a small limit shows what a refusal answers and leaves behind.

mod cost_support;

use std::path::PathBuf;

use achilles_crdt::{CompactionExtractor, HandlerViolation, new_document};
use achilles_doc_codec::{pm_to_markdown, validate_y_fragment};
use achilles_docs::convert::fragment_to_ynodes;
use cost_support::*;
use yrs::types::Attrs;
use yrs::undo::UndoManager;
use yrs::updates::decoder::Decode;
use yrs::{Any, Doc, OffsetKind, Options, ReadTxn, Text, Transact, Update, XmlFragment};

/// The most top-level blocks a document may hold.
const MOST_BLOCKS: u32 = 40_000;
/// The largest update the room takes, in bytes.
const MOST_UPDATE_BYTES: usize = 1_048_576;

#[tokio::test]
async fn the_stored_documents_of_these_tests_are_what_a_client_types() {
    let texts = ["one", "two", "three"];
    let author = Writer::joined(1, &[]);
    for at in 0..3 {
        author.paragraphs(at, 1, &texts);
    }
    assert_eq!(typed(&[1], 3, &texts), state_of(&author.doc));

    let second = Writer::joined(2, &state_of(&author.doc));
    for at in 3..6 {
        second.paragraphs(at, 1, &texts);
    }
    let both = Room::over(handler(), &typed(&[1, 2], 3, &texts));
    assert_eq!(content(&both.doc), content(&second.doc));
    assert!(both.doc.transact().state_vector() == second.doc.transact().state_vector());
}

#[tokio::test]
async fn a_long_paste_into_a_long_document_passes() {
    let stored = typed(&[1], 20_000, &["a line of text"]);
    let mut room = Room::over(handler(), &stored);
    let editor = Writer::joined(2, &stored);

    let paste = editor.paragraphs(10_000, 5_000, &["a pasted line"]);
    assert!(paste.len() <= MOST_UPDATE_BYTES);
    room.accept(&paste, "a paste in the middle");

    assert_eq!(blocks(&room.doc), 25_000);
}

#[tokio::test]
async fn a_long_paste_between_the_paragraphs_of_another_client_passes() {
    let stored = typed(&[1], 20_000, &["a line of text"]);
    let mut room = Room::over(handler(), &stored);
    let other = Writer::joined(2, &stored);
    room.accept(
        &other.paragraphs(10_000, 1, &["above"]),
        "the first neighbour",
    );
    room.accept(
        &other.paragraphs(10_001, 1, &["below"]),
        "the second neighbour",
    );
    let editor = Writer::joined(3, &state_of(&room.doc));

    let paste = editor.paragraphs(10_001, 5_000, &["a pasted line"]);
    assert!(paste.len() <= MOST_UPDATE_BYTES);
    room.accept(&paste, "a paste between another client's paragraphs");

    assert_eq!(blocks(&room.doc), 25_002);
}

/// Selects all and deletes in a document at the block limit, then undo, redo and undo again.
fn delete_all_and_back(sessions: u32, texts: &[&str]) {
    let authors: Vec<u64> = (0..u64::from(sessions))
        .map(|session| session + 2)
        .collect();
    let stored = typed(&authors, MOST_BLOCKS / sessions, texts);
    let editor = Writer::joined(1, &stored);
    assert_eq!(blocks(&editor.doc), MOST_BLOCKS);
    let mut room = Room::over(handler(), &stored);
    let mut undo: UndoManager<()> = undo_manager(&editor);

    let delete = editor.edit(|root, txn| root.remove_range(txn, 0, MOST_BLOCKS));
    room.accept(&delete, "delete everything");
    assert_eq!(blocks(&room.doc), 0);

    for (step, left) in [
        ("undo", MOST_BLOCKS),
        ("redo", 0),
        ("undo again", MOST_BLOCKS),
    ] {
        let done = if step == "redo" {
            undo.redo_blocking()
        } else {
            undo.undo_blocking()
        };
        assert!(done, "{step}");
        let update = editor.sent();
        room.accept(&update, step);
        assert_eq!(blocks(&room.doc), left, "{step}");
    }
}

#[tokio::test]
async fn delete_everything_and_its_undo_pass_with_one_text_from_one_session() {
    delete_all_and_back(1, &["a line of text"]);
}

#[tokio::test]
async fn delete_everything_and_its_undo_pass_with_four_texts_from_one_session() {
    delete_all_and_back(1, &["one", "two", "three", "four"]);
}

#[tokio::test]
async fn delete_everything_and_its_undo_pass_with_one_text_from_forty_sessions() {
    delete_all_and_back(40, &["a line of text"]);
}

#[tokio::test]
async fn delete_everything_and_its_undo_pass_with_four_texts_from_forty_sessions() {
    delete_all_and_back(40, &["one", "two", "three", "four"]);
}

#[tokio::test]
async fn a_day_of_offline_edits_passes_and_the_queue_sent_again_costs_nothing() {
    let stored = typed(&[1], 10_000, &["a line of text"]);
    let mut room = Room::over(handler(), &stored);
    let editor = Writer::joined(2, &stored);
    let mut undo = undo_manager(&editor);
    let mut rng = Rng::new(7);
    let mut queue = Vec::new();

    for step in 0..600_u32 {
        let at = rng.below(blocks(&editor.doc));
        let update = match step % 6 {
            0 => editor.edit(|root, txn| {
                let text = text_of(root, txn, at);
                let end = text.len(txn);
                text.insert(txn, end, " more");
            }),
            1 => editor.edit(|root, txn| {
                text_of(root, txn, at).insert(txn, 0, "x");
            }),
            2 => editor.paragraphs(at, 1 + rng.below(3), &["written offline"]),
            3 => editor.edit(|root, txn| root.remove_range(txn, at, 1)),
            4 => editor.edit(|root, txn| {
                text_of(root, txn, at).format(txn, 0, 1, mark("bold", true));
            }),
            _ => {
                assert!(undo.undo_blocking());
                editor.sent()
            }
        };
        queue.push(update);
    }

    for update in &queue {
        room.accept(update, "the queue in order");
    }
    assert_eq!(content(&room.doc), content(&editor.doc));

    // The acknowledgements were lost, so the client sends the whole queue once more.
    let before = room.stored();
    room.handler = limited(0);
    for update in &queue {
        assert_eq!(room.run(update), Ok(false), "an update sent again");
    }
    assert!(room.stored() == before, "the document is as it was");
}

#[tokio::test]
async fn a_normal_edit_in_the_largest_document_passes() {
    let stored = typed(&[1], MOST_BLOCKS - 1, &["a line of text"]);
    let mut room = Room::over(handler(), &stored);
    let editor = Writer::joined(2, &stored);

    let typed = editor.edit(|root, txn| {
        text_of(root, txn, 20_000).insert(txn, 3, "x");
    });
    room.accept(&typed, "a typed character");
    room.accept(&editor.paragraphs(20_000, 1, &["a new line"]), "a new line");
    let bold = editor.edit(|root, txn| {
        text_of(root, txn, 30_000).format(txn, 2, 4, mark("bold", true));
    });
    room.accept(&bold, "a word in bold");
}

/// A document of 200 paragraphs, for the refusals.
fn small_document() -> Vec<u8> {
    let author = Writer::joined(1, &[]);
    author.paragraphs(0, 200, &["one two three"]);
    state_of(&author.doc)
}

/// The smallest limit at which the room accepts `update`.
fn smallest_limit(room: &mut Room, update: &[u8]) -> u64 {
    let (mut low, mut high) = (0_u64, 1_u64 << 40);
    room.handler = limited(high);
    assert_eq!(room.check(update), Ok(()));
    while low < high {
        let limit = low + (high - low) / 2;
        room.handler = limited(limit);
        match room.check(update) {
            Ok(()) => high = limit,
            Err(HandlerViolation::TooCostly) => low = limit + 1,
            Err(other) => panic!("an ordinary update was refused as {other:?}"),
        }
    }
    room.handler = handler();
    low
}

/// `update` passes at its smallest limit. One unit lower it is refused, the document stays as it
/// was, and the next ordinary edit passes.
fn passes_and_fails_by_one_unit(stored: &[u8], update: &[u8]) {
    let limit = smallest_limit(&mut Room::over(handler(), stored), update);
    assert!(limit > 0, "the update counts as work");

    let mut room = Room::over(limited(limit), stored);
    room.accept(update, "at the limit");

    let mut room = Room::over(limited(limit - 1), stored);
    let before = room.stored();
    assert_eq!(room.run(update), Err(HandlerViolation::TooCostly));
    assert!(room.stored() == before, "the document is as it was");

    let other = Writer::joined(3, stored);
    let typed = other.edit(|root, txn| {
        text_of(root, txn, 0).insert(txn, 3, "x");
    });
    room.accept(&typed, "the next ordinary edit");
}

#[tokio::test]
async fn an_ordinary_delete_past_the_limit_is_refused() {
    let stored = small_document();
    let editor = Writer::joined(2, &stored);
    let delete = editor.edit(|root, txn| root.remove_range(txn, 50, 100));

    passes_and_fails_by_one_unit(&stored, &delete);
}

#[tokio::test]
async fn an_ordinary_insert_past_the_limit_is_refused() {
    let stored = small_document();
    let editor = Writer::joined(2, &stored);
    let insert = editor.paragraphs(100, 100, &["a pasted line"]);

    passes_and_fails_by_one_unit(&stored, &insert);
}

#[tokio::test]
async fn an_ordinary_format_change_past_the_limit_is_refused() {
    let stored = small_document();
    let editor = Writer::joined(2, &stored);
    let bold = editor.edit(|root, txn| {
        for at in 0..100 {
            text_of(root, txn, at).format(txn, 4, 3, mark("bold", true));
        }
    });

    passes_and_fails_by_one_unit(&stored, &bold);
}

#[tokio::test]
async fn a_stored_document_past_the_limit_as_one_update_still_loads_and_can_be_edited() {
    let author = Writer::joined(1, &[]);
    author.paragraphs(0, 500, &["a line of text"]);
    author.edit(|root, txn| {
        text_of(root, txn, 250).format(txn, 2, 4, mark("bold", true));
    });
    let stored = state_of(&author.doc);
    let limit = 2_000;
    assert_eq!(
        Room::over_doc(limited(limit), new_document()).run(&stored),
        Err(HandlerViolation::TooCostly),
        "the content is past the limit as one update"
    );

    let mut room = Room::over(limited(limit), &stored);
    assert_eq!(
        room.check(&[0, 0]),
        Ok(()),
        "the room state is not poisoned"
    );
    let editor = Writer::joined(2, &stored);
    let typed = editor.edit(|root, txn| {
        text_of(root, txn, 0).insert(txn, 1, "x");
    });
    room.accept(&typed, "an edit of the loaded document");
}

/// An update that holds no block, only these delete ranges of one client.
fn delete_only(client: u64, ranges: &[(u64, u64)]) -> Vec<u8> {
    let mut out = Vec::new();
    for value in [0, 1, client, ranges.len() as u64] {
        number(&mut out, value);
    }
    for (start, len) in ranges {
        number(&mut out, *start);
        number(&mut out, *len);
    }
    out
}

#[tokio::test]
async fn a_delete_counts_the_same_whether_or_not_it_names_the_children() {
    let author = Writer::joined(1, &[]);
    author.paragraphs(0, 100, &["words"]);
    let stored = state_of(&author.doc);
    // A paragraph, its text and five characters take seven clocks.
    let every_other = (0..50_u64).map(|at| at * 14);
    let parents: Vec<(u64, u64)> = every_other.clone().map(|clock| (clock, 1)).collect();
    let children: Vec<(u64, u64)> = every_other.map(|clock| (clock, 7)).collect();
    let (parents, children) = (delete_only(1, &parents), delete_only(1, &children));
    let editor = author.edit(|root, txn| {
        for at in (0..50).rev() {
            root.remove(txn, 2 * at);
        }
    });
    assert_eq!(children, editor, "what a client sends names the children");

    let named = smallest_limit(&mut Room::over(handler(), &stored), &children);
    let unnamed = smallest_limit(&mut Room::over(handler(), &stored), &parents);
    assert!(named > 0, "the delete counts as work");
    assert_eq!(unnamed, named);

    let mut with = Room::over(limited(named), &stored);
    let mut without = Room::over(limited(named), &stored);
    with.accept(&children, "children named");
    without.accept(&parents, "parents only");
    assert_eq!(content(&with.doc), content(&without.doc));
}

/// Update sequences that real Yjs wrote (`fixtures/gen.ts`): delete all with undo and redo, a
/// paste and a format change.
#[tokio::test]
async fn yjs_clients_pass_step_by_step() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/cost");
    let manifest = std::fs::read(dir.join("manifest.json")).expect("cost manifest");
    let groups: serde_json::Value = serde_json::from_slice(&manifest).unwrap();
    let groups = groups.as_array().unwrap();
    assert_eq!(groups.len(), 3);

    for group in groups {
        let name = group["name"].as_str().unwrap();
        let mut room = Room::over_doc(handler(), new_document());
        for step in group["steps"].as_array().unwrap() {
            let file = step.as_str().unwrap();
            let bytes = std::fs::read(dir.join(file)).expect("fixture step");
            room.accept(&bytes, &format!("{name}: {file}"));
        }
        let expected = group["blocks"].as_u64().unwrap();
        assert_eq!(u64::from(blocks(&room.doc)), expected, "{name}");
    }
}

fn server_doc(cleanup_formatting: bool) -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        cleanup_formatting,
        ..Default::default()
    })
}

fn link() -> Attrs {
    let attrs = [
        ("href", Any::from("https://example.com")),
        ("target", Any::from("_blank")),
        ("rel", Any::from("noopener noreferrer nofollow")),
    ];
    let attrs = attrs.map(|(key, value)| (key.to_owned(), value));
    Attrs::from([(
        "link".into(),
        Any::from(std::collections::HashMap::from(attrs)),
    )])
}

/// A stored document and the updates two clients wrote on it at once, with marks that overlap.
/// Each client's updates are in order.
fn overlapping_marks() -> (Vec<u8>, [Vec<Vec<u8>>; 2]) {
    let author = Writer::joined(1, &[]);
    author.paragraphs(0, 3, &["alpha beta gamma delta epsilon"]);
    author.edit(|root, txn| {
        text_of(root, txn, 2).format(txn, 0, 10, mark("italic", true));
    });
    let stored = state_of(&author.doc);

    let format = |writer: &Writer, at: u32, from: u32, len: u32, attrs: Attrs| {
        writer.edit(|root, txn| text_of(root, txn, at).format(txn, from, len, attrs))
    };
    let first = Writer::joined(2, &stored);
    let second = Writer::joined(3, &stored);
    let first = vec![
        format(&first, 0, 0, 12, mark("bold", true)),
        format(&first, 0, 6, 12, mark("italic", true)),
        format(&first, 0, 3, 5, mark("bold", false)),
        format(&first, 1, 0, 20, link()),
        format(&first, 2, 0, 10, mark("italic", false)),
        format(&first, 1, 0, 4, mark("underline", true)),
    ];
    let second = vec![
        format(&second, 0, 4, 14, mark("bold", true)),
        format(&second, 0, 0, 22, mark("italic", true)),
        format(&second, 0, 2, 8, mark("italic", false)),
        format(&second, 1, 5, 20, mark("strike", true)),
        format(&second, 2, 0, 8, mark("italic", false)),
        // Both put the same mark on the same words.
        format(&second, 1, 0, 4, mark("underline", true)),
    ];
    (stored, [first, second])
}

/// Both lists, one update of each in turn, `leading` first.
fn in_turns(lists: &[Vec<Vec<u8>>; 2], leading: usize) -> impl Iterator<Item = &[u8]> {
    (0..6).flat_map(move |at| [leading, 1 - leading].map(|list| lists[list][at].as_slice()))
}

/// A room over `doc` with the stored document and every update, in turns.
fn formatted(doc: Doc, leading: usize) -> Room {
    let (stored, updates) = overlapping_marks();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&stored).unwrap())
        .unwrap();
    let mut room = Room::over_doc(handler(), doc);
    for update in in_turns(&updates, leading) {
        room.accept(update, "a format change");
    }
    room
}

/// What the server reads from a document: search text, blob ids, ProseMirror nodes, the Markdown
/// export and what the codec's validation says.
fn read(room: &Room) -> impl PartialEq + std::fmt::Debug {
    let extracted = room.handler.extract(&room.doc).unwrap();
    let pm = content(&room.doc);
    let markdown = pm_to_markdown(&pm).unwrap();
    let root = root_of(&room.doc);
    let txn = room.doc.transact();
    let nodes = fragment_to_ynodes(&root, &txn).unwrap();
    let valid = validate_y_fragment(&nodes);
    (
        extracted.text,
        extracted.blob_ids,
        serde_json::to_value(&pm).unwrap(),
        markdown,
        format!("{valid:?}"),
    )
}

fn deleted(doc: &Doc) -> yrs::IdSet {
    doc.transact().snapshot().delete_set
}

#[tokio::test]
async fn format_clean_up_changes_nothing_the_server_reads() {
    let kept = formatted(server_doc(false), 0);
    let cleaned = formatted(server_doc(true), 0);

    assert!(
        deleted(&kept.doc) != deleted(&cleaned.doc),
        "the updates give the clean-up something to do"
    );
    assert_eq!(read(&kept), read(&cleaned));
    for mut room in [kept, cleaned] {
        assert_eq!(room.check(&[0, 0]), Ok(()));
        let mut reloaded = Room::over(handler(), &state_of(&room.doc));
        assert_eq!(reloaded.check(&[0, 0]), Ok(()), "it loads again");
    }
}

#[tokio::test]
async fn the_server_document_adds_no_deletes_of_its_own() {
    let server = formatted(new_document(), 0);
    let kept = formatted(server_doc(false), 0);

    assert!(deleted(&server.doc) == deleted(&kept.doc));
}

#[tokio::test]
async fn the_same_updates_in_another_order_give_equal_content() {
    let one = formatted(server_doc(false), 0);
    let two = formatted(server_doc(false), 1);

    assert_eq!(read(&one), read(&two));
    assert!(one.doc.transact().state_vector() == two.doc.transact().state_vector());
    let one = Room::over(handler(), &state_of(&one.doc));
    let two = Room::over(handler(), &state_of(&two.doc));
    assert_eq!(read(&one), read(&two));
}
