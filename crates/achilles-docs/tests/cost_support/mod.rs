//! A room of the Docs handler and the clients that write to it, for the tests of the bound on the
//! work of one document update.

use std::any::Any;
use std::sync::{Arc, Mutex, PoisonError};

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate, new_document};
use achilles_doc_codec::{PmNode, y_to_pm};
use achilles_docs::DocsHandler;
use achilles_docs::convert::fragment_to_ynodes;
use sqlx::PgPool;
use yrs::types::Attrs;
use yrs::undo::{Options as UndoOptions, UndoManager};
use yrs::updates::decoder::Decode;
use yrs::{
    Any as Value, ClientID, Doc, OffsetKind, Options, ReadTxn, StateVector, Transact,
    TransactionMut, Update, XmlElementPrelim, XmlElementRef, XmlFragment, XmlFragmentRef, XmlOut,
    XmlTextPrelim, XmlTextRef,
};

pub const ROOT: &str = "default";
/// The origin of what a client receives, so that its undo manager leaves it alone.
const REMOTE: &str = "remote";

pub fn pool() -> PgPool {
    PgPool::connect_lazy("postgres://achilles:achilles@127.0.0.1:1/unused").unwrap()
}

/// The handler as the server builds it.
pub fn handler() -> DocsHandler {
    DocsHandler::new(pool())
}

/// A handler with a small limit on the work of one update.
pub fn limited(limit: u64) -> DocsHandler {
    DocsHandler::with_cost_limit(pool(), limit)
}

pub fn client_doc(client: u64) -> Doc {
    Doc::with_options(Options {
        client_id: ClientID::new(client),
        offset_kind: OffsetKind::Utf16,
        ..Default::default()
    })
}

/// Applies an update a client received.
pub fn receive(doc: &Doc, update: &[u8]) {
    let update = Update::decode_v1(update).unwrap();
    doc.transact_mut_with(REMOTE).apply_update(update).unwrap();
}

pub fn state_of(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

pub fn root_of(doc: &Doc) -> XmlFragmentRef {
    doc.get_or_insert_xml_fragment(ROOT)
}

pub fn blocks(doc: &Doc) -> u32 {
    let root = root_of(doc);
    root.len(&doc.transact())
}

/// The document as ProseMirror nodes.
pub fn content(doc: &Doc) -> PmNode {
    let root = root_of(doc);
    let txn = doc.transact();
    let nodes = fragment_to_ynodes(&root, &txn).unwrap();
    y_to_pm(&nodes).unwrap().0
}

/// Inserts a paragraph that holds one XmlText for each string of `texts`.
pub fn paragraph(
    root: &XmlFragmentRef,
    txn: &mut TransactionMut,
    at: u32,
    texts: &[&str],
) -> XmlElementRef {
    let block = root.insert(txn, at, XmlElementPrelim::empty("paragraph"));
    for text in texts {
        block.push_back(txn, XmlTextPrelim::new(*text));
    }
    block
}

/// The text of the paragraph at `at`.
pub fn text_of(root: &XmlFragmentRef, txn: &impl ReadTxn, at: u32) -> XmlTextRef {
    let Some(XmlOut::Element(block)) = root.get(txn, at) else {
        panic!("no paragraph at {at}");
    };
    let Some(XmlOut::Text(text)) = block.get(txn, 0) else {
        panic!("no text in the paragraph at {at}");
    };
    text
}

/// A mark without attributes, put on or taken off.
pub fn mark(name: &str, on: bool) -> Attrs {
    let value = if on {
        Value::Map(Default::default())
    } else {
        Value::Null
    };
    Attrs::from([(name.into(), value)])
}

/// A small seeded generator, so that a random session can be run again.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    /// A number below `bound`, which is at least 1.
    pub fn below(&mut self, bound: u32) -> u32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        u32::try_from(self.0 % u64::from(bound)).unwrap()
    }
}

/// An undo manager of one client's document. Each user action is a step of its own.
pub fn undo_manager(writer: &Writer) -> UndoManager<()> {
    let mut undo = UndoManager::with_options(UndoOptions {
        capture_timeout_millis: 0,
        ..Default::default()
    });
    undo.expand_scope(&writer.doc, &writer.root);
    undo
}

/// An unsigned number as Yjs writes it.
pub fn number(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push((value & 0x7f) as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn string(out: &mut Vec<u8>, value: &str) {
    number(out, value.len() as u64);
    out.extend_from_slice(value.as_bytes());
}

/// The state of a document that `clients` typed one after another, each adding `count`
/// paragraphs at the end. These are the bytes yrs gives for the same typing; it is written
/// here because yrs walks the whole list for each paragraph it appends. ASCII texts only.
pub fn typed(clients: &[u64], count: u32, texts: &[&str]) -> Vec<u8> {
    // Info bytes: what the item holds, and whether it names a left origin.
    const TYPE: u8 = 0x07;
    const STRING: u8 = 0x04;
    const AFTER: u8 = 0x80;
    let id = |out: &mut Vec<u8>, client: u64, clock: u64| {
        number(out, client);
        number(out, clock);
    };
    let mut out = Vec::new();
    number(&mut out, clients.len() as u64);
    let mut previous: Option<(u64, u64)> = None;
    for &client in clients {
        let characters: usize = texts.iter().map(|text| text.len()).sum();
        let blocks = 1 + 2 * texts.len();
        number(&mut out, u64::from(count) * blocks as u64);
        number(&mut out, client);
        number(&mut out, 0);
        let mut clock = 0;
        for _ in 0..count {
            let paragraph = clock;
            match previous {
                None => {
                    out.extend_from_slice(&[TYPE, 1]);
                    string(&mut out, ROOT);
                }
                Some((client, clock)) => {
                    out.push(TYPE | AFTER);
                    id(&mut out, client, clock);
                }
            }
            out.push(3);
            string(&mut out, "paragraph");
            previous = Some((client, paragraph));
            clock += 1;
            let mut before = None;
            for text in texts {
                match before {
                    None => {
                        out.extend_from_slice(&[TYPE, 0]);
                        id(&mut out, client, paragraph);
                    }
                    Some(left) => {
                        out.push(TYPE | AFTER);
                        id(&mut out, client, left);
                    }
                }
                out.push(6);
                out.extend_from_slice(&[STRING, 0]);
                id(&mut out, client, clock);
                string(&mut out, text);
                before = Some(clock);
                clock += 1 + text.len() as u64;
            }
        }
        debug_assert_eq!(
            clock,
            u64::from(count) * (1 + texts.len() + characters) as u64
        );
    }
    number(&mut out, 0);
    out
}

/// A room and what the pipeline does with one update of a member.
pub struct Room {
    pub handler: DocsHandler,
    pub doc: Doc,
    state: Box<dyn Any + Send>,
}

impl Room {
    /// A room over `doc`, with the state `handler` builds from it.
    pub fn over_doc(handler: DocsHandler, doc: Doc) -> Self {
        let state = handler.room_state(&doc);
        Self {
            handler,
            doc,
            state,
        }
    }

    /// A room that loaded the stored document `stored`.
    pub fn over(handler: DocsHandler, stored: &[u8]) -> Self {
        let doc = new_document();
        doc.transact_mut()
            .apply_update(Update::decode_v1(stored).unwrap())
            .unwrap();
        Self::over_doc(handler, doc)
    }

    pub fn check(&mut self, bytes: &[u8]) -> Result<(), HandlerViolation> {
        let wire = WireUpdate::decode(bytes).unwrap();
        self.handler
            .check_update(&self.doc, &wire, &mut *self.state)
            .map(drop)
    }

    /// Check, apply and validate. `Ok(false)` is an update that changed nothing, which the
    /// pipeline does not validate.
    pub fn run(&mut self, bytes: &[u8]) -> Result<bool, HandlerViolation> {
        self.check(bytes)?;
        let before = self.doc.transact().state_vector();
        let mut recorder = ChangeRecorder::start(&self.doc, self.handler.roots());
        recorder
            .apply(&self.doc, Update::decode_v1(bytes).unwrap())
            .expect("an update of a client applies cleanly");
        let changes = recorder.finish();
        if before == self.doc.transact().state_vector()
            && changes.changed_roots.is_empty()
            && changes.new_roots.is_empty()
            && changes.changed.is_empty()
            && changes.deleted.is_empty()
        {
            return Ok(false);
        }
        self.handler
            .validate_changes(&self.doc, &changes, &mut *self.state)?;
        Ok(true)
    }

    pub fn accept(&mut self, bytes: &[u8], what: &str) {
        assert_eq!(self.run(bytes).err(), None, "{what}");
    }

    /// The encoded state and state vector.
    pub fn stored(&self) -> (Vec<u8>, StateVector) {
        (state_of(&self.doc), self.doc.transact().state_vector())
    }
}

/// A client: its document and the updates it has not sent yet.
pub struct Writer {
    pub doc: Doc,
    pub root: XmlFragmentRef,
    outbox: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Writer {
    /// A client that has loaded `stored`, which is empty for a new document.
    pub fn joined(client: u64, stored: &[u8]) -> Self {
        let doc = client_doc(client);
        let root = root_of(&doc);
        if !stored.is_empty() {
            receive(&doc, stored);
        }
        let outbox = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&outbox);
        doc.observe_update_v1("outbox", move |txn, event| {
            if txn.origin() != Some(&yrs::Origin::from(REMOTE)) {
                sink.lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(event.update.clone());
            }
        })
        .unwrap();
        Self { doc, root, outbox }
    }

    /// Everything not sent yet, in the order the document made it.
    pub fn unsent(&self) -> Vec<Vec<u8>> {
        std::mem::take(&mut *self.outbox.lock().unwrap_or_else(PoisonError::into_inner))
    }

    /// The one update not sent yet.
    pub fn sent(&self) -> Vec<u8> {
        let mut unsent = self.unsent();
        assert_eq!(unsent.len(), 1, "one user action is one update");
        unsent.remove(0)
    }

    /// Makes one change in one transaction and gives its update.
    pub fn edit(&self, change: impl FnOnce(&XmlFragmentRef, &mut TransactionMut)) -> Vec<u8> {
        self.unsent();
        change(&self.root, &mut self.doc.transact_mut());
        self.sent()
    }

    /// Writes `count` paragraphs from index `at` in one transaction.
    pub fn paragraphs(&self, at: u32, count: u32, texts: &[&str]) -> Vec<u8> {
        self.edit(|root, txn| {
            for index in at..at + count {
                paragraph(root, txn, index, texts);
            }
        })
    }
}
