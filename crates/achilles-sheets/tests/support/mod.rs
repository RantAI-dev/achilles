//! Shared by the Sheets acceptance tests: the room pipeline, a builder of sheet updates on the shared
//! v1 encoder, and the base document the refusal tests start from.
#![allow(dead_code, reason = "shared: each test binary uses a subset")]

#[path = "../../../achilles-crdt/tests/support/encoder.rs"]
pub mod encoder;

use std::any::Any;
use std::collections::BTreeSet;

use achilles_crdt::{ChangeRecorder, CrdtAssetHandler, HandlerViolation, WireUpdate};
use achilles_sheet_codec::Workbook;
use achilles_sheets::{SheetsHandler, project};
pub use encoder::{AnySpec, BlockSpec, ContentSpec, RawBlock, UpdateSpec};
use yrs::updates::decoder::Decode;
use yrs::{Doc, ReadTxn, StateVector, Transact, Update};

/// The violation most refusals carry.
pub const S: HandlerViolation = HandlerViolation::Structural;
/// The client the base documents are written by, as the server's import writes them.
pub const SERVER: u64 = 2;
/// The client of the updates under test.
pub const CLIENT: u64 = 43;

// ---- The room

/// One room: a document, the handler, and the state built from the document.
pub struct Room {
    pub handler: SheetsHandler,
    pub doc: Doc,
    pub state: Box<dyn Any + Send>,
}

impl Room {
    pub fn empty() -> Self {
        Self::of(SheetsHandler::new(), achilles_crdt::new_document())
    }

    /// The room of a document that is already stored.
    pub fn load(bytes: &[u8]) -> Self {
        Self::of(SheetsHandler::new(), loaded(bytes))
    }

    pub fn of(handler: SheetsHandler, doc: Doc) -> Self {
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
    /// apply changed something, validate. A sheet never references a blob.
    pub fn run(&mut self, bytes: &[u8]) -> Result<(), HandlerViolation> {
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
            return Ok(());
        }
        let blobs = self
            .handler
            .validate_changes(&self.doc, &changes, &mut *self.state)?;
        assert_eq!(blobs, BTreeSet::new(), "a sheet references no blob");
        Ok(())
    }

    pub fn project(&self) -> Workbook {
        project(&self.doc).unwrap()
    }

    pub fn snapshot(&self) -> Vec<u8> {
        state_of(&self.doc)
    }
}

pub fn loaded(bytes: &[u8]) -> Doc {
    let doc = achilles_crdt::new_document();
    doc.transact_mut()
        .apply_update(Update::decode_v1(bytes).unwrap())
        .unwrap();
    doc
}

pub fn state_of(doc: &Doc) -> Vec<u8> {
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}

/// The blocks a document holds, as its encoded state lists them.
pub fn block_count(doc: &Doc) -> usize {
    WireUpdate::decode(&state_of(doc))
        .unwrap()
        .iter_blocks()
        .count()
}

/// The projection of one stored document.
pub fn workbook_of(bytes: &[u8]) -> Workbook {
    project(&loaded(bytes)).unwrap()
}

// ---- Any values

pub fn text(value: &str) -> AnySpec {
    AnySpec::Text(value.to_owned())
}

pub fn int(value: i64) -> AnySpec {
    AnySpec::Int(value)
}

pub fn float(value: f64) -> AnySpec {
    AnySpec::Float64(value)
}

pub fn map(entries: &[(&str, AnySpec)]) -> AnySpec {
    AnySpec::Map(
        entries
            .iter()
            .map(|(key, value)| ((*key).to_owned(), value.clone()))
            .collect(),
    )
}

/// One entry of an entry list: `[key, value]`.
pub fn entry(key: &str, value: AnySpec) -> AnySpec {
    AnySpec::Array(vec![text(key), value])
}

/// An array formula cell.
pub fn array(formula: &str, to: &str) -> AnySpec {
    map(&[("f", text(formula)), ("to", text(to))])
}

pub fn any(values: Vec<AnySpec>) -> ContentSpec {
    ContentSpec::Any(values)
}

pub fn one(value: AnySpec) -> ContentSpec {
    ContentSpec::Any(vec![value])
}

pub const ARRAY_TYPE: ContentSpec = ContentSpec::TypeOther(0);
pub const MAP_TYPE: ContentSpec = ContentSpec::TypeOther(1);

/// `prefix1` to `prefixN`.
pub fn series(prefix: &str, count: usize) -> Vec<String> {
    (1..=count).map(|i| format!("{prefix}{i}")).collect()
}

// ---- The builder

pub type Id = (u64, u32);

/// Where a list's items go: a root or a parent type, and the last clock already in it.
#[derive(Debug, Clone)]
pub struct List {
    pub parent: Result<Id, &'static str>,
    pub tail: Option<Id>,
}

impl List {
    pub fn root(name: &'static str) -> Self {
        Self {
            parent: Err(name),
            tail: None,
        }
    }

    pub fn of(parent: Id) -> Self {
        Self {
            parent: Ok(parent),
            tail: None,
        }
    }
}

/// One client's update, block by block.
pub struct Draft {
    client: u64,
    clock: u32,
    start: u32,
    blocks: Vec<RawBlock>,
    pub deletes: Vec<(u64, Vec<(u32, u32)>)>,
}

impl Draft {
    pub fn new(client: u64) -> Self {
        Self::at(client, 0)
    }

    pub fn at(client: u64, start: u32) -> Self {
        Self {
            client,
            clock: start,
            start,
            blocks: Vec::new(),
            deletes: Vec::new(),
        }
    }

    /// The clock the next block gets.
    pub fn clock(&self) -> u32 {
        self.clock
    }

    pub fn push(&mut self, block: RawBlock) -> Id {
        let id = (self.client, self.clock);
        self.clock += block.len();
        self.blocks.push(block);
        id
    }

    pub fn add(&mut self, spec: BlockSpec) -> Id {
        self.push(RawBlock::item(spec))
    }

    pub fn root(&mut self, root: &str, content: ContentSpec) -> Id {
        self.add(BlockSpec::root(content, root))
    }

    pub fn root_key(&mut self, root: &str, key: &str, content: ContentSpec) -> Id {
        self.add(BlockSpec::root(content, root).with_parent_sub(key))
    }

    pub fn child(&mut self, parent: Id, content: ContentSpec) -> Id {
        self.add(BlockSpec::child(parent, content))
    }

    pub fn key(&mut self, parent: Id, key: &str, content: ContentSpec) -> Id {
        self.add(BlockSpec::child(parent, content).with_parent_sub(key))
    }

    /// Appends at the end of a list and returns the id of the first clock of the new item.
    pub fn append(&mut self, list: &mut List, content: ContentSpec) -> Id {
        let spec = match (list.tail, list.parent) {
            (Some(left), _) => BlockSpec::inherited(left, content),
            (None, Ok(parent)) => BlockSpec::child(parent, content),
            (None, Err(root)) => BlockSpec::root(content, root),
        };
        let id = self.add(spec);
        list.tail = Some((self.client, self.clock - 1));
        id
    }

    pub fn delete(&mut self, id: Id, len: u32) {
        match self.deletes.iter_mut().find(|(client, _)| *client == id.0) {
            Some((_, ranges)) => ranges.push((id.1, len)),
            None => self.deletes.push((id.0, vec![(id.1, len)])),
        }
    }

    pub fn update(&self) -> UpdateSpec {
        let mut update = UpdateSpec::one_client(self.client, self.start, self.blocks.clone());
        if self.blocks.is_empty() {
            update.clients.clear();
        }
        let mut deletes = self.deletes.clone();
        for (_, ranges) in &mut deletes {
            ranges.sort_unstable();
        }
        update.with_deletes(deletes)
    }

    pub fn bytes(&self) -> Vec<u8> {
        self.update().encode()
    }
}

// ---- Sheets

/// The nine nested types of a sheet, in the order the builder makes them.
pub const NESTED: [&str; 9] = [
    "rows",
    "cols",
    "deletedRows",
    "deletedCols",
    "rowProps",
    "colProps",
    "cells",
    "cellStyles",
    "merges",
];

/// Where a built sheet's parts are. `rows` is the list of batches, `row_batch` the last batch.
#[derive(Debug, Clone)]
pub struct SheetIds {
    pub map: Id,
    pub nested: [Id; 9],
    pub merges: Id,
    pub lists: [List; 8],
    pub batches: [List; 8],
    /// The first batch of each list.
    pub first: [Id; 8],
}

/// Positions in [`SheetIds::lists`] and [`SheetIds::batches`].
pub const ROWS: usize = 0;
pub const COLS: usize = 1;
pub const DELETED_ROWS: usize = 2;
pub const DELETED_COLS: usize = 3;
pub const ROW_PROPS: usize = 4;
pub const COL_PROPS: usize = 5;
pub const CELLS: usize = 6;
pub const CELL_STYLES: usize = 7;

/// The content of one sheet. Empty lists still get one batch.
#[derive(Debug, Clone, Default)]
pub struct SheetSpec {
    pub id: String,
    pub name: Option<String>,
    pub rows: Vec<String>,
    pub cols: Vec<String>,
    pub deleted_rows: Vec<String>,
    pub deleted_cols: Vec<String>,
    pub row_props: Vec<AnySpec>,
    pub col_props: Vec<AnySpec>,
    pub cells: Vec<AnySpec>,
    pub cell_styles: Vec<AnySpec>,
    pub merges: Vec<(String, String)>,
    /// Items per batch; 0 means the server's limit of 8,192.
    pub batch: usize,
}

impl SheetSpec {
    pub fn new(id: &str, rows: usize, cols: usize) -> Self {
        Self {
            id: id.to_owned(),
            name: Some(id.to_uppercase()),
            rows: series("r", rows),
            cols: series("c", cols),
            ..Self::default()
        }
    }

    pub fn named(mut self, name: &str) -> Self {
        self.name = Some(name.to_owned());
        self
    }

    pub fn cell(mut self, key: &str, value: AnySpec) -> Self {
        self.cells.push(entry(key, value));
        self
    }

    pub fn merge(mut self, first: &str, last: &str) -> Self {
        self.merges.push((first.to_owned(), last.to_owned()));
        self
    }

    pub fn delete_rows(mut self, ids: &[&str]) -> Self {
        self.deleted_rows
            .extend(ids.iter().map(|id| (*id).to_owned()));
        self
    }

    pub fn delete_cols(mut self, ids: &[&str]) -> Self {
        self.deleted_cols
            .extend(ids.iter().map(|id| (*id).to_owned()));
        self
    }
}

/// Writes `sheets[spec.id]` with its nine nested types, its name, its batches and its merges. It
/// does not touch `order`.
pub fn add_sheet(draft: &mut Draft, spec: &SheetSpec) -> SheetIds {
    let sheet = draft.root_key("sheets", &spec.id, MAP_TYPE);
    let nested = std::array::from_fn(|i| {
        let content = if NESTED[i] == "merges" {
            MAP_TYPE
        } else {
            ARRAY_TYPE
        };
        draft.key(sheet, NESTED[i], content)
    });
    let merges = nested[8];
    let mut lists: [List; 8] = std::array::from_fn(|i| List::of(nested[i]));
    if let Some(name) = &spec.name {
        draft.key(sheet, "name", one(text(name)));
    }
    let ids = |all: &[String]| all.iter().map(|id| text(id)).collect::<Vec<_>>();
    let contents = [
        ids(&spec.rows),
        ids(&spec.cols),
        ids(&spec.deleted_rows),
        ids(&spec.deleted_cols),
        spec.row_props.clone(),
        spec.col_props.clone(),
        spec.cells.clone(),
        spec.cell_styles.clone(),
    ];
    let limit = if spec.batch == 0 { 8_192 } else { spec.batch };
    let mut batches: [List; 8] = std::array::from_fn(|_| List::root("order"));
    let mut first = [(0, 0); 8];
    for (i, values) in contents.into_iter().enumerate() {
        let mut chunks: Vec<Vec<AnySpec>> = values.chunks(limit).map(<[AnySpec]>::to_vec).collect();
        if chunks.is_empty() {
            chunks.push(Vec::new());
        }
        for (n, chunk) in chunks.into_iter().enumerate() {
            let batch = draft.append(&mut lists[i], ARRAY_TYPE);
            if n == 0 {
                first[i] = batch;
            }
            batches[i] = List::of(batch);
            if !chunk.is_empty() {
                draft.append(&mut batches[i], any(chunk));
            }
        }
    }
    for (first_corner, last_corner) in &spec.merges {
        draft.key(merges, first_corner, one(text(last_corner)));
    }
    SheetIds {
        map: sheet,
        nested,
        merges,
        lists,
        batches,
        first,
    }
}

/// A stored document holding these sheets in tab order, and these styles.
pub struct Built {
    pub bytes: Vec<u8>,
    pub order: List,
    pub sheets: Vec<SheetIds>,
}

pub fn build(sheets: &[SheetSpec], styles: &[(&str, AnySpec)]) -> Built {
    let mut draft = Draft::new(SERVER);
    let mut order = List::root("order");
    if !sheets.is_empty() {
        draft.append(
            &mut order,
            any(sheets.iter().map(|s| text(&s.id)).collect()),
        );
    }
    let ids = sheets
        .iter()
        .map(|spec| add_sheet(&mut draft, spec))
        .collect();
    for (id, style) in styles {
        draft.root_key("styles", id, one(style.clone()));
    }
    Built {
        bytes: draft.bytes(),
        order,
        sheets: ids,
    }
}

// ---- The base of the refusal tests

/// Sheet `s1` of 5 rows and 3 columns holding `r1:c1` = 1 and `r2:c1` = "a", and the style `st1`.
pub struct Base {
    pub bytes: Vec<u8>,
    pub order: List,
    pub sheet: SheetIds,
}

pub fn base() -> Base {
    let spec = SheetSpec::new("s1", 5, 3)
        .named("Budget")
        .cell("r1:c1", int(1))
        .cell("r2:c1", text("a"));
    let mut built = build(&[spec], &[("st1", map(&[("bold", AnySpec::Bool(true))]))]);
    Base {
        bytes: built.bytes,
        order: built.order,
        sheet: built.sheets.remove(0),
    }
}

impl Base {
    pub fn room(&self) -> Room {
        Room::load(&self.bytes)
    }

    /// Appends one item into the last batch of the list at `which`.
    pub fn push(&self, draft: &mut Draft, which: usize, content: ContentSpec) -> Id {
        draft.append(&mut self.sheet.batches[which].clone(), content)
    }

    /// An update of the client under test that appends one value into the list at `which`.
    pub fn value(&self, which: usize, value: AnySpec) -> Draft {
        let mut draft = Draft::new(CLIENT);
        self.push(&mut draft, which, one(value));
        draft
    }

    /// An honest edit of the client under test: it writes a cell. It must still pass after a
    /// refusal, which proves that nothing of the refused update was staged.
    pub fn probe(&self) -> Vec<u8> {
        self.value(CELLS, entry("r3:c1", int(5))).bytes()
    }

    /// `check_update` refuses the update, the document is unchanged, and the next honest update
    /// passes.
    pub fn refused(&self, draft: &Draft, expected: HandlerViolation, case: &str) {
        let mut room = self.room();
        let before = room.snapshot();
        assert_eq!(room.check(&draft.bytes()), Err(expected), "{case}");
        assert_eq!(room.snapshot(), before, "{case}: the document changed");
        assert_eq!(
            room.run(&self.probe()),
            Ok(()),
            "{case}: the honest update after"
        );
    }

    pub fn accepted(&self, draft: &Draft, case: &str) {
        assert_eq!(self.room().run(&draft.bytes()), Ok(()), "{case}");
    }
}
