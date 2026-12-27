//! Shared by the Slides acceptance tests: the room pipeline, a yrs client of a deck that makes the
//! things the rules name, and the stored deck the tests start from.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

#[path = "../../../achilles-crdt/tests/support/encoder.rs"]
pub mod encoder;

use std::any::Any as State;
use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex};

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate};
use achilles_slides::{SlidesHandler, counts, is_poisoned, structure};
use serde_json::{Value, json};
use uuid::Uuid;
use yrs::branch::{Branch, BranchID};
use yrs::updates::decoder::Decode;
use yrs::{
    Any, ClientID, Doc, Map, MapPrelim, MapRef, OffsetKind, Options, Origin, Out, ReadTxn,
    StateVector, Transact, TransactionMut, Update, XmlElementRef, XmlFragment, XmlFragmentPrelim,
    XmlFragmentRef, XmlOut, XmlTextPrelim, XmlTextRef,
};

pub const S: HandlerViolation = HandlerViolation::Structural;
/// The client the stored deck is written by, as the server's import writes it.
pub const SERVER: u64 = 2;
/// The client of the updates under test.
pub const CLIENT: u64 = 43;
/// The client of the honest update that follows a refusal.
pub const OTHER: u64 = 44;

/// The origin of an edit a person can undo.
pub const EDIT: &str = "edit";
const REMOTE: &str = "remote";

// ---- The room

/// One room: a document, the handler, and the state built from the document.
pub struct Room {
    pub handler: SlidesHandler,
    pub doc: Doc,
    pub state: Box<dyn State + Send>,
}

impl Room {
    pub fn empty() -> Self {
        Self::of(achilles_crdt::new_document())
    }

    /// The room of a document that is already stored.
    pub fn load(bytes: &[u8]) -> Self {
        let doc = achilles_crdt::new_document();
        doc.transact_mut()
            .apply_update(Update::decode_v1(bytes).unwrap())
            .unwrap();
        Self::of(doc)
    }

    pub fn of(doc: Doc) -> Self {
        let handler = SlidesHandler::new();
        let state = handler.room_state(&doc);
        Self {
            handler,
            doc,
            state,
        }
    }

    /// `check_update` alone, for assertions that name the stage that refuses.
    pub fn check(&mut self, bytes: &[u8]) -> Result<(), HandlerViolation> {
        let wire = WireUpdate::decode(bytes).map_err(|_| S)?;
        self.handler
            .check_update(&self.doc, &wire, &mut *self.state)
            .map(drop)
    }

    /// The room pipeline for one update, as achilles-collab runs it: check, apply, and, when the
    /// apply changed something, validate. Returns the blobs the update references.
    pub fn run(&mut self, bytes: &[u8]) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        self.check(bytes)?;
        let before = self.doc.transact().state_vector();
        let mut recorder = ChangeRecorder::start(&self.doc, self.handler.roots());
        recorder
            .apply(&self.doc, Update::decode_v1(bytes).unwrap())
            .unwrap();
        let changes = recorder.finish();
        let after = self.doc.transact().state_vector();
        if before == after
            && changes.changed_roots.is_empty()
            && changes.new_roots.is_empty()
            && changes.changed.is_empty()
            && changes.deleted.is_empty()
        {
            return Ok(BTreeSet::new());
        }
        self.handler
            .validate_changes(&self.doc, &changes, &mut *self.state)
    }

    pub fn snapshot(&self) -> Vec<u8> {
        state_of(&self.doc)
    }

    pub fn structure(&self) -> Vec<String> {
        structure(&*self.state)
    }

    pub fn counts(&self) -> Vec<String> {
        counts(&*self.state)
    }

    pub fn poisoned(&self) -> bool {
        is_poisoned(&*self.state)
    }
}

pub fn state_of(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

// ---- A client

pub struct Roots {
    pub settings: MapRef,
    pub images: MapRef,
    pub pages: MapRef,
}

impl Roots {
    pub fn page(&self, txn: &impl ReadTxn, page: &str) -> MapRef {
        map_at(txn, &self.pages, page)
    }

    pub fn elements(&self, txn: &impl ReadTxn, page: &str) -> MapRef {
        map_at(txn, &self.page(txn, page), "elements")
    }

    pub fn element(&self, txn: &impl ReadTxn, page: &str, element: &str) -> MapRef {
        map_at(txn, &self.elements(txn, page), element)
    }

    /// A page of the stored deck, the row `r1`, the cell `r1:c1:n1`, or an element of `s1`.
    pub fn thing(&self, txn: &impl ReadTxn, name: &str) -> MapRef {
        match name {
            "m1" | "l1" | "s1" => self.page(txn, name),
            "row" => map_at(txn, &self.table(txn, "rows"), "r1"),
            "cell" => map_at(txn, &self.table(txn, "cells"), "r1:c1:n1"),
            element => self.element(txn, "s1", element),
        }
    }

    /// The `rows`, `cols` or `cells` of the table `t1` of the slide `s1`.
    pub fn table(&self, txn: &impl ReadTxn, key: &str) -> MapRef {
        map_at(txn, &self.element(txn, "s1", "t1"), key)
    }

    /// The text body of an element of the slide `s1`.
    pub fn body(&self, txn: &impl ReadTxn, element: &str) -> XmlFragmentRef {
        body_at(txn, &self.element(txn, "s1", element), "body")
    }
}

/// One person's copy of a deck, as a browser holds it, and the updates it sends.
pub struct Client {
    pub doc: Doc,
    pub roots: Roots,
    sent: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Client {
    pub fn new(id: u64, stored: &[u8]) -> Self {
        let mut options = Options::with_client_id(ClientID::new(id));
        options.offset_kind = OffsetKind::Utf16;
        let doc = Doc::with_options(options);
        let roots = Roots {
            settings: doc.get_or_insert_map("settings"),
            images: doc.get_or_insert_map("images"),
            pages: doc.get_or_insert_map("pages"),
        };
        let sent: Arc<Mutex<Vec<Vec<u8>>>> = Arc::default();
        let out = sent.clone();
        doc.observe_update_v1("sent", move |txn, event| {
            if txn.origin() != Some(&Origin::from(REMOTE)) {
                out.lock().unwrap().push(event.update.clone());
            }
        })
        .unwrap();
        let client = Self { doc, roots, sent };
        if !stored.is_empty() {
            client.receive(stored);
        }
        client
    }

    pub fn receive(&self, update: &[u8]) {
        self.doc
            .transact_mut_with(REMOTE)
            .apply_update(Update::decode_v1(update).unwrap())
            .unwrap();
    }

    /// The updates made here since the last call, in order.
    pub fn drain(&self) -> Vec<Vec<u8>> {
        std::mem::take(&mut *self.sent.lock().unwrap())
    }

    /// One transaction, and the update it sends. One that changes nothing sends the empty update.
    pub fn edit(&self, change: impl FnOnce(&mut TransactionMut<'_>, &Roots)) -> Vec<u8> {
        self.transact(EDIT, change)
    }

    /// [`Client::edit`] under another origin, which an undo manager may leave alone.
    pub fn transact(
        &self,
        origin: &str,
        change: impl FnOnce(&mut TransactionMut<'_>, &Roots),
    ) -> Vec<u8> {
        {
            let mut txn = self.doc.transact_mut_with(origin);
            change(&mut txn, &self.roots);
        }
        let mut sent = self.drain();
        assert!(sent.len() <= 1, "one transaction, one update");
        sent.pop().unwrap_or_else(|| vec![0, 0])
    }
}

// ---- Values

pub fn any(value: &Value) -> Any {
    match value {
        Value::Null => Any::Null,
        Value::Bool(flag) => Any::Bool(*flag),
        Value::Number(number) => Any::Number(number.as_f64().unwrap().into()),
        Value::String(text) => Any::String(text.as_str().into()),
        Value::Array(items) => Any::Array(items.iter().map(any).collect::<Vec<_>>().into()),
        Value::Object(entries) => Any::Map(Arc::new(
            entries
                .iter()
                .map(|(key, value)| (key.clone(), any(value)))
                .collect::<HashMap<_, _>>(),
        )),
    }
}

pub fn colors() -> Value {
    let names = [
        "dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5",
        "accent6", "hlink", "folHlink",
    ];
    Value::Object(
        names
            .map(|name| (name.to_owned(), json!("#102030")))
            .into_iter()
            .collect(),
    )
}

pub fn picture(n: u8) -> Value {
    json!([format!("/v1/blobs/{}", blob(n)), 640, 480])
}

pub fn blob(n: u8) -> Uuid {
    Uuid::from_u128(0x0191_a0a0_0000_7000_8000_0000_0000_0000 + u128::from(n))
}

// ---- Things

/// What stands at one key of a new thing.
#[derive(Debug, Clone)]
pub enum Put {
    Value(Value),
    Map,
    /// A text body with one empty paragraph.
    Body,
}

pub type Entries = Vec<(&'static str, Put)>;

pub fn val(value: Value) -> Put {
    Put::Value(value)
}

pub fn without(mut entries: Entries, key: &str) -> Entries {
    entries.retain(|(name, _)| *name != key);
    entries
}

pub fn with(entries: Entries, key: &'static str, put: Put) -> Entries {
    let mut entries = without(entries, key);
    entries.push((key, put));
    entries
}

/// Every required key of a page of this type.
pub fn page_entries(page_type: &str) -> Entries {
    let mut entries = vec![
        ("type", val(json!(page_type))),
        ("pos", val(json!("a"))),
        ("elements", Put::Map),
    ];
    match page_type {
        "slide" => entries.extend([("parent", val(json!("l1"))), ("notes", Put::Body)]),
        "layout" => entries.push(("parent", val(json!("m1")))),
        _ => entries.extend([
            ("colors", val(colors())),
            ("fonts", val(json!({"major": "Inter", "minor": "Inter"}))),
        ]),
    }
    entries
}

/// Every required key of an element of this kind, with `ph` and no `frame` for a placeholder.
pub fn element_entries(kind: &str, placeholder: bool) -> Entries {
    let mut entries = vec![("kind", val(json!(kind))), ("pos", val(json!("a")))];
    entries.push(if placeholder {
        ("ph", val(json!(["body", 1])))
    } else {
        ("frame", val(json!([0, 0, 100, 100])))
    });
    match kind {
        "text" => entries.push(("body", Put::Body)),
        "shape" => entries.extend([("geom", val(json!("rect"))), ("body", Put::Body)]),
        "image" if !placeholder => entries.push(("image", val(json!("img1")))),
        "table" => entries.extend([("rows", Put::Map), ("cols", Put::Map), ("cells", Put::Map)]),
        _ => {}
    }
    entries
}

pub fn track_entries() -> Entries {
    vec![("pos", val(json!("a"))), ("size", val(json!(100)))]
}

pub fn cell_entries() -> Entries {
    vec![("body", Put::Body)]
}

pub fn set(txn: &mut TransactionMut<'_>, map: &MapRef, key: &str, put: Put) {
    match put {
        Put::Value(value) => {
            map.insert(txn, key, any(&value));
        }
        Put::Map => {
            map.insert(txn, key, MapPrelim::default());
        }
        Put::Body => {
            let body = map.insert(txn, key, XmlFragmentPrelim::default());
            add_paragraph(txn, &body);
        }
    }
}

/// A new thing under `id` with these keys.
pub fn make(txn: &mut TransactionMut<'_>, parent: &MapRef, id: &str, entries: Entries) -> MapRef {
    let map = parent.insert(txn, id, MapPrelim::default());
    for (key, put) in entries {
        set(txn, &map, key, put);
    }
    map
}

pub fn map_at(txn: &impl ReadTxn, map: &MapRef, key: &str) -> MapRef {
    match map.get(txn, key) {
        Some(Out::YMap(map)) => map,
        other => panic!("no Map at {key}: {other:?}"),
    }
}

pub fn body_at(txn: &impl ReadTxn, map: &MapRef, key: &str) -> XmlFragmentRef {
    match map.get(txn, key) {
        Some(Out::YXmlFragment(body)) => body,
        other => panic!("no body at {key}: {other:?}"),
    }
}

pub fn add_paragraph(txn: &mut TransactionMut<'_>, body: &XmlFragmentRef) -> XmlElementRef {
    body.push_back(txn, yrs::XmlElementPrelim::empty("paragraph"))
}

pub fn paragraph(txn: &impl ReadTxn, body: &XmlFragmentRef, index: u32) -> XmlElementRef {
    match body.get(txn, index) {
        Some(XmlOut::Element(element)) => element,
        _ => panic!("no paragraph {index}"),
    }
}

/// The first run of text of a paragraph, made if it has none.
pub fn run_of(txn: &mut TransactionMut<'_>, paragraph: &XmlElementRef) -> XmlTextRef {
    let found = (0..paragraph.len(txn)).find_map(|i| match paragraph.get(txn, i) {
        Some(XmlOut::Text(text)) => Some(text),
        _ => None,
    });
    found.unwrap_or_else(|| paragraph.push_back(txn, XmlTextPrelim::new("")))
}

/// The id of a shared type, for an update written block by block.
pub fn id_of(shared: &impl AsRef<Branch>) -> (u64, u32) {
    match shared.as_ref().id() {
        BranchID::Nested(id) => (id.client.get(), id.clock),
        BranchID::Root(name) => panic!("a root has no id: {name}"),
    }
}

/// The id of the first paragraph of `e1` in the stored deck.
pub fn paragraph_id() -> (u64, u32) {
    let client = base().client();
    let txn = client.doc.transact();
    id_of(&paragraph(&txn, &client.roots.body(&txn, "e1"), 0))
}

/// The id of its run of text.
pub fn run_id() -> (u64, u32) {
    let client = base().client();
    let txn = client.doc.transact();
    match paragraph(&txn, &client.roots.body(&txn, "e1"), 0).get(&txn, 0) {
        Some(XmlOut::Text(run)) => id_of(&run),
        _ => panic!("no run"),
    }
}

// ---- The deck the tests start from

/// A master `m1`, a layout `l1` and a slide `s1` with a text `e1` that says "Hello", a placeholder
/// `h1` with a frame, a picture `p1`, a shape `sh1`, a line `ln1` and a table `t1` of rows `r1` and
/// `r2`, column `c1` and one cell each. `img1` is the one entry of `images`.
pub fn deck() -> Vec<u8> {
    let server = Client::new(SERVER, &[]);
    server.edit(|txn, roots| {
        roots
            .settings
            .insert(txn, "size", any(&json!([12_192_000, 6_858_000])));
        roots.images.insert(txn, "img1", any(&picture(1)));
        make(txn, &roots.pages, "m1", page_entries("master"));
        make(txn, &roots.pages, "l1", page_entries("layout"));
        let slide = make(txn, &roots.pages, "s1", page_entries("slide"));
        let elements = map_at(txn, &slide, "elements");

        let text = make(txn, &elements, "e1", element_entries("text", false));
        let body = body_at(txn, &text, "body");
        let first = paragraph(txn, &body, 0);
        first.push_back(txn, XmlTextPrelim::new("Hello"));

        let holder = element_entries("text", true);
        let frame = val(json!([0, 0, 10, 10]));
        make(txn, &elements, "h1", with(holder, "frame", frame));
        make(txn, &elements, "p1", element_entries("image", false));
        make(txn, &elements, "sh1", element_entries("shape", false));
        make(txn, &elements, "ln1", element_entries("line", false));

        let table = make(txn, &elements, "t1", element_entries("table", false));
        let rows = map_at(txn, &table, "rows");
        make(txn, &rows, "r1", track_entries());
        make(txn, &rows, "r2", track_entries());
        let cols = map_at(txn, &table, "cols");
        make(txn, &cols, "c1", track_entries());
        let cells = map_at(txn, &table, "cells");
        make(txn, &cells, "r1:c1:n1", cell_entries());
        make(txn, &cells, "r2:c1:n2", cell_entries());
    });
    state_of(&server.doc)
}

// ---- The refusal tests

pub struct Base {
    pub bytes: Vec<u8>,
}

pub fn base() -> Base {
    Base { bytes: deck() }
}

impl Base {
    pub fn room(&self) -> Room {
        Room::load(&self.bytes)
    }

    pub fn client(&self) -> Client {
        Client::new(CLIENT, &self.bytes)
    }

    /// The update a client of the stored deck sends for one transaction.
    pub fn edit(&self, change: impl FnOnce(&mut TransactionMut<'_>, &Roots)) -> Vec<u8> {
        self.client().edit(change)
    }

    /// An honest edit of another person. It must still pass after a refusal, which proves that
    /// nothing of the refused update was staged.
    pub fn probe(&self) -> Vec<u8> {
        Client::new(OTHER, &self.bytes).edit(|txn, roots| {
            let slide = roots.page(txn, "s1");
            slide.insert(txn, "name", "After");
        })
    }

    /// `check_update` refuses the update, the document and the state are unchanged, and the next
    /// honest update passes.
    pub fn refused(&self, update: &[u8], case: &str) {
        let mut room = self.room();
        let before = (room.snapshot(), room.structure());
        assert_eq!(room.check(update), Err(S), "{case}");
        assert_eq!((room.snapshot(), room.structure()), before, "{case}");
        assert_eq!(
            room.run(&self.probe()),
            Ok(BTreeSet::new()),
            "{case}: the honest update after"
        );
    }

    /// The blocks of the update pass, and the applied document is refused: the room takes
    /// nothing more and is built again from what is stored.
    pub fn refused_after_apply(&self, update: &[u8], case: &str) {
        let mut room = self.room();
        assert_eq!(room.check(update), Ok(()), "{case}: refused before");
        assert_eq!(room.run(update), Err(S), "{case}");
        assert!(room.poisoned(), "{case}");
        assert_eq!(room.run(&self.probe()), Err(S), "{case}: the room goes on");
    }

    /// The update passes, and a room built from what is then stored holds the same structure.
    pub fn accepted(&self, update: &[u8], case: &str) {
        let mut room = self.room();
        room.run(update)
            .unwrap_or_else(|violation| panic!("{case}: {violation:?}"));
        let again = Room::load(&room.snapshot());
        assert!(!again.poisoned(), "{case}: the stored document is refused");
        assert_eq!(room.structure(), again.structure(), "{case}");
    }
}
