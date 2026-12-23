//! A handler whose cost the test names and whose apply the test holds. A writer is the client id
//! of the peer that made an update: the test sets the cost, the gate and the panic by writer.

use std::any::Any;
use std::cell::Cell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};

use achilles_core::asset_kind::AssetKind;
use achilles_crdt::{
    BlobCheckError, BoxFuture, Changes, CompactionExtractor, CrdtAssetHandler, ExtractError,
    ExtractedContent, HandlerLimits, HandlerViolation, RootKind, WireUpdate,
};
use tokio::sync::watch;
use uuid::Uuid;
use yrs::updates::encoder::Encode;
use yrs::{Doc, ReadTxn, Transact};

use crate::support::TestHandler;

/// The least cost that needs a server slot, one past the room's bound of an ordinary edit.
pub const HEAVY: u64 = (1 << 20) + 1;

thread_local! {
    /// The writer `check_update` saw, for the `validate_changes` of the same blocking call.
    static WRITER: Cell<u64> = const { Cell::new(0) };
}

#[derive(Default)]
struct Plan {
    costs: HashMap<u64, u64>,
    held: HashSet<u64>,
    panics: HashSet<u64>,
    /// Every gate is open from now on: the test is over.
    open: bool,
}

/// What the handler saw, in order.
#[derive(Debug, Clone, Default)]
pub struct Seen {
    /// The writer and the document's state vector of each check.
    pub checks: Vec<(u64, Vec<u8>)>,
    /// The writer of each apply, as it started.
    pub applies: Vec<u64>,
    pub running: usize,
    pub most_at_once: usize,
}

pub struct GateHandler {
    rules: TestHandler,
    plan: Mutex<Plan>,
    opened: Condvar,
    seen: watch::Sender<Seen>,
}

impl GateHandler {
    pub fn new() -> Self {
        Self {
            rules: TestHandler::new(),
            plan: Mutex::new(Plan::default()),
            opened: Condvar::new(),
            seen: watch::channel(Seen::default()).0,
        }
    }

    /// The updates of `writer` cost `cost`; any other writer's cost 1.
    pub fn cost(&self, writer: u64, cost: u64) {
        self.plan().costs.insert(writer, cost);
    }

    pub fn heavy(&self, writer: u64) {
        self.cost(writer, HEAVY);
    }

    /// The apply of `writer` stays running until `open`.
    pub fn hold(&self, writer: u64) {
        self.plan().held.insert(writer);
    }

    pub fn open(&self, writer: u64) {
        self.plan().held.remove(&writer);
        self.opened.notify_all();
    }

    pub fn open_all(&self) {
        self.plan().open = true;
        self.opened.notify_all();
    }

    /// The next apply of `writer` panics once its gate opens.
    pub fn panic_on(&self, writer: u64) {
        self.plan().panics.insert(writer);
    }

    pub fn seen(&self) -> Seen {
        self.seen.borrow().clone()
    }

    pub fn applies(&self) -> Vec<u64> {
        self.seen.borrow().applies.clone()
    }

    pub fn checks_of(&self, writer: u64) -> usize {
        let seen = self.seen.borrow();
        seen.checks.iter().filter(|(who, _)| *who == writer).count()
    }

    pub fn watch(&self) -> watch::Receiver<Seen> {
        self.seen.subscribe()
    }

    fn plan(&self) -> MutexGuard<'_, Plan> {
        self.plan.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl CompactionExtractor for GateHandler {
    fn kind(&self) -> AssetKind {
        AssetKind::Doc
    }

    fn extract(&self, doc: &Doc) -> Result<ExtractedContent, ExtractError> {
        self.rules.extract(doc)
    }
}

impl CrdtAssetHandler for GateHandler {
    fn limits(&self) -> HandlerLimits {
        self.rules.limits()
    }

    fn roots(&self) -> &'static [(&'static str, RootKind)] {
        self.rules.roots()
    }

    fn room_state(&self, doc: &Doc) -> Box<dyn Any + Send> {
        self.rules.room_state(doc)
    }

    fn check_update(
        &self,
        doc: &Doc,
        update: &WireUpdate,
        _state: &mut (dyn Any + Send),
    ) -> Result<u64, HandlerViolation> {
        let writer = update.iter_blocks().next().map_or(0, |b| b.id.client);
        WRITER.set(writer);
        let sv = doc.transact().state_vector().encode_v1();
        self.seen.send_modify(|seen| seen.checks.push((writer, sv)));
        Ok(self.plan().costs.get(&writer).copied().unwrap_or(1))
    }

    fn validate_changes(
        &self,
        doc: &Doc,
        changes: &Changes,
        state: &mut (dyn Any + Send),
    ) -> Result<BTreeSet<Uuid>, HandlerViolation> {
        let writer = WRITER.get();
        self.seen.send_modify(|seen| {
            seen.applies.push(writer);
            seen.running += 1;
            seen.most_at_once = seen.most_at_once.max(seen.running);
        });
        let mut plan = self.plan();
        while !plan.open && plan.held.contains(&writer) {
            plan = self
                .opened
                .wait(plan)
                .unwrap_or_else(PoisonError::into_inner);
        }
        let panics = plan.panics.remove(&writer);
        drop(plan);
        self.seen.send_modify(|seen| seen.running -= 1);
        if panics {
            panic!("the gate handler panics on purpose");
        }
        self.rules.validate_changes(doc, changes, state)
    }

    fn check_blobs<'a>(
        &'a self,
        org_id: Uuid,
        ids: &'a BTreeSet<Uuid>,
    ) -> BoxFuture<'a, Result<(), BlobCheckError>> {
        self.rules.check_blobs(org_id, ids)
    }
}
