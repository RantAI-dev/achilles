//! A seeded property test without a new crate (W4-3): a small PRNG
//! makes random valid edits on two documents, played through the room pipeline, and
//! random byte flips of their updates. Valid edits are accepted, no flip panics, and
//! every accepted flip leaves a document a rebuilt room state does not call poisoned.

use std::collections::BTreeSet;

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate, new_document};
use sqlx::PgPool;
use uuid::Uuid;
use yrs::updates::decoder::Decode;
use yrs::{
    Doc, ReadTxn, Text, Transact, Update, XmlElementPrelim, XmlFragment, XmlFragmentRef, XmlOut,
    XmlTextPrelim,
};

use crate::ROOT;
use crate::handler::DocsHandler;
use crate::room_state::{DocsRoomState, build};

const S: HandlerViolation = HandlerViolation::Structural;

fn handler() -> DocsHandler {
    let pool = PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap();
    DocsHandler::new(pool)
}

/// splitmix64: enough randomness for a seeded generator, and it fits in a test file.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, bound: usize) -> usize {
        (self.next() % bound.max(1) as u64) as usize
    }
}

fn apply_pipeline(
    handler: &DocsHandler,
    doc: &Doc,
    state: &mut DocsRoomState,
    bytes: &[u8],
) -> Result<BTreeSet<Uuid>, HandlerViolation> {
    let wire = WireUpdate::decode(bytes).map_err(|_| S)?;
    handler.check_update(doc, &wire, state)?;
    let mut recorder = ChangeRecorder::start(doc, handler.roots());
    recorder
        .apply(doc, Update::decode_v1(bytes).map_err(|_| S)?)
        .map_err(|_| S)?;
    let changes = recorder.finish();
    handler.validate_changes(doc, &changes, state)
}

/// One random valid edit on `src`, returned as its update. `paragraphs` tracks the texts
/// the generator created, in fragment order, so edits land on real items.
fn random_edit(
    rng: &mut Rng,
    src: &Doc,
    fragment: &XmlFragmentRef,
    paragraphs: &mut Vec<yrs::XmlTextRef>,
) -> Vec<u8> {
    let op = rng.below(5);
    let mut txn = src.transact_mut();
    match op {
        0 => {
            let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("x"));
            paragraphs.push(text);
        }
        1 if !paragraphs.is_empty() => {
            let text = &paragraphs[rng.below(paragraphs.len())];
            let len = text.len(&txn);
            let at = (rng.below(3) as u32).min(len);
            text.insert(&mut txn, at, "y");
        }
        2 if !paragraphs.is_empty() => {
            let index = rng.below(paragraphs.len());
            fragment.remove(&mut txn, index as u32);
            paragraphs.remove(index);
        }
        3 if !paragraphs.is_empty() => {
            let text = &paragraphs[rng.below(paragraphs.len())];
            // y-tiptap writes {} for an empty mark, never true.
            let empty_mark = yrs::Any::Map(std::sync::Arc::new(std::collections::HashMap::new()));
            let attrs = yrs::types::Attrs::from([("bold".into(), empty_mark)]);
            text.insert_with_attributes(&mut txn, 0, "z", attrs);
        }
        _ => {
            let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("h"));
            paragraphs.push(text);
        }
    }
    txn.encode_update_v1()
}

fn flip(rng: &mut Rng, bytes: &[u8]) -> Vec<u8> {
    let mut out = bytes.to_vec();
    if out.is_empty() {
        return out;
    }
    let flips = 1 + rng.below(3);
    for _ in 0..flips {
        let at = rng.below(out.len());
        let mask = 1_u8 << rng.below(8);
        if let Some(byte) = out.get_mut(at) {
            *byte ^= mask;
        }
    }
    if rng.below(4) == 0 && out.len() > 1 {
        out.truncate(rng.below(out.len()));
    }
    out
}

#[tokio::test]
async fn valid_edits_are_accepted_and_flips_never_panic_or_poison() {
    let handler = handler();
    for seed in [1_u64, 7, 42, 99] {
        let mut rng = Rng(seed);
        let src = new_document();
        let fragment = src.get_or_insert_xml_fragment(ROOT);
        let dst = new_document();
        let mut state = build(&dst);
        let mut paragraphs: Vec<yrs::XmlTextRef> = Vec::new();
        let mut history: Vec<Vec<u8>> = Vec::new();
        // Seed one paragraph through a tracked edit.
        let seed_update = {
            let mut txn = src.transact_mut();
            let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("seed"));
            paragraphs.push(text);
            txn.encode_update_v1()
        };
        assert_eq!(
            apply_pipeline(&handler, &dst, &mut state, &seed_update),
            Ok(BTreeSet::new()),
            "seed {seed} seed update"
        );
        history.push(seed_update);
        // Random valid edits, accepted one by one.
        for step in 0..40 {
            let update = random_edit(&mut rng, &src, &fragment, &mut paragraphs);
            assert_eq!(
                apply_pipeline(&handler, &dst, &mut state, &update),
                Ok(BTreeSet::new()),
                "seed {seed} step {step}"
            );
            history.push(update);
        }
        // Random flips of earlier updates, each on a fresh copy of the source document.
        let full_state = {
            let txn = src.transact();
            txn.encode_state_as_update_v1(&yrs::StateVector::default())
        };
        for round in 0..60 {
            let base = &history[rng.below(history.len())];
            let bytes = flip(&mut rng, base);
            let copy = new_document();
            copy.transact_mut()
                .apply_update(Update::decode_v1(&full_state).unwrap())
                .unwrap();
            let mut copy_state = build(&copy);
            if copy_state.poisoned {
                continue;
            }
            let accepted = apply_pipeline(&handler, &copy, &mut copy_state, &bytes).is_ok();
            if accepted {
                assert!(
                    !build(&copy).poisoned,
                    "seed {seed} round {round}: accepted flip poisoned the document"
                );
            }
        }
        // One edit that sends true as a mark value: the codec refuses it, so the
        // pipeline must refuse it too. Kept last because the source document now
        // holds the refused mark and would rebuild as poisoned.
        let (mark_text, mark_base) = {
            let mut txn = src.transact_mut();
            let paragraph = fragment.push_back(&mut txn, XmlElementPrelim::empty("paragraph"));
            let text = paragraph.push_back(&mut txn, XmlTextPrelim::new("m"));
            (text, txn.encode_update_v1())
        };
        assert_eq!(
            apply_pipeline(&handler, &dst, &mut state, &mark_base),
            Ok(BTreeSet::new()),
            "seed {seed} mark paragraph"
        );
        let true_edit = {
            let mut txn = src.transact_mut();
            let len = mark_text.len(&txn);
            let attrs = yrs::types::Attrs::from([("bold".into(), yrs::Any::Bool(true))]);
            mark_text.insert_with_attributes(&mut txn, len, "!", attrs);
            txn.encode_update_v1()
        };
        assert_eq!(
            apply_pipeline(&handler, &dst, &mut state, &true_edit),
            Err(S),
            "seed {seed} true mark value"
        );
    }
}

/// Every paragraph text of `doc`, in fragment order: the texts `random_edit` may target,
/// whichever client created them.
fn paragraph_texts(doc: &Doc) -> Vec<yrs::XmlTextRef> {
    let txn = doc.transact();
    let fragment = txn.get_xml_fragment(ROOT).unwrap();
    let mut out = Vec::new();
    for child in fragment.children(&txn) {
        if let XmlOut::Element(element) = child {
            for inner in element.children(&txn) {
                if let XmlOut::Text(text) = inner {
                    out.push(text);
                }
            }
        }
    }
    out
}

#[tokio::test]
async fn two_clients_editing_in_turns_and_exchanging_updates_are_accepted() {
    let handler = handler();
    for seed in [1_u64, 7, 42] {
        let mut rng = Rng(seed);
        let server = new_document();
        let mut state = build(&server);
        let editors = [new_document(), new_document()];
        let fragments = [
            editors[0].get_or_insert_xml_fragment(ROOT),
            editors[1].get_or_insert_xml_fragment(ROOT),
        ];
        for turn in 0..24_usize {
            let me = turn % 2;
            let other = 1 - me;
            let mut texts = paragraph_texts(&editors[me]);
            let update = random_edit(&mut rng, &editors[me], &fragments[me], &mut texts);
            assert_eq!(
                apply_pipeline(&handler, &server, &mut state, &update),
                Ok(BTreeSet::new()),
                "seed {seed} turn {turn}"
            );
            editors[other]
                .transact_mut()
                .apply_update(Update::decode_v1(&update).unwrap())
                .unwrap();
        }
        let expected = {
            let txn = editors[0].transact();
            txn.encode_state_as_update_v1(&yrs::StateVector::default())
        };
        for doc in [&editors[1], &server] {
            let got = {
                let txn = doc.transact();
                txn.encode_state_as_update_v1(&yrs::StateVector::default())
            };
            assert_eq!(got, expected, "seed {seed} documents converge");
        }
    }
}
