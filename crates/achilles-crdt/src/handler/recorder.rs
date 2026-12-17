//! The change recorder (W4-3 PR A, plan item 2). It observes the declared roots of a document,
//! applies one update in one committed transaction, and reports the paths and roots that apply
//! changed. The changed roots are read after `commit()`: yrs fills that list only there, and it
//! lists every ancestor of a changed branch up to its root, so each root is always in it.

use std::collections::{BTreeSet, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use yrs::types::{Change, Event, Events, PathSegment};
use yrs::{
    ArrayRef, BranchID, DeepObservable, Doc, MapRef, Origin, Out, ReadTxn, TextRef, Transact,
    TransactionMut, Update, XmlFragmentRef,
};

use super::{ApplyError, ChangedPath, Changes, PathSeg, RootKind};

type Sink = Mutex<Vec<ChangedPath>>;

/// Records what an apply changes. `start` observes the declared roots. `apply` applies one update in
/// one transaction, commits it, and reads the changed branches while the transaction is still open:
/// yrs fills that list only at commit. `finish` returns the changes and releases the observers.
pub struct ChangeRecorder {
    key: Origin,
    observed: Vec<Observed>,
    sink: Arc<Sink>,
    changed_roots: BTreeSet<String>,
    new_roots: BTreeSet<String>,
}

impl ChangeRecorder {
    /// Creates each declared root with its kind and observes it.
    pub fn start(doc: &Doc, roots: &[(&'static str, RootKind)]) -> Self {
        let key = next_key();
        let sink: Arc<Sink> = Arc::new(Mutex::new(Vec::new()));
        let mut observed = Vec::with_capacity(roots.len());
        for &(name, kind) in roots {
            let target = match kind {
                RootKind::XmlFragment => Observed::Fragment(doc.get_or_insert_xml_fragment(name)),
                RootKind::Map => Observed::Map(doc.get_or_insert_map(name)),
                RootKind::Array => Observed::Array(doc.get_or_insert_array(name)),
                RootKind::Text => Observed::Text(doc.get_or_insert_text(name)),
            };
            target.observe(&key, name, &sink);
            observed.push(target);
        }
        Self {
            key,
            observed,
            sink,
            changed_roots: BTreeSet::new(),
            new_roots: BTreeSet::new(),
        }
    }

    /// Applies `update` in one transaction and commits it. `Pending` when the update leaves blocks
    /// or deletes waiting on predecessors that are not in the document.
    pub fn apply(&mut self, doc: &Doc, update: Update) -> Result<(), ApplyError> {
        let before = type_untyped_roots(doc);
        lock(&self.sink).clear();
        let mut txn = doc.transact_mut();
        txn.apply_update(update).map_err(|_| ApplyError::Refused)?;
        txn.commit();
        let mut changed: BTreeSet<String> = txn
            .changed_parent_types()
            .iter()
            .filter_map(|branch| match branch.id() {
                BranchID::Root(name) => Some(name.to_string()),
                BranchID::Nested(_) => None,
            })
            .collect();
        let after = root_names(&txn);
        self.new_roots = after.difference(&before).cloned().collect();
        // A root the apply created has items in it, so it changed too; yrs does not list it
        // because an untyped root produces no event.
        changed.extend(self.new_roots.iter().cloned());
        self.changed_roots = changed;
        let store = txn.store();
        if store.pending_update().is_some() || store.pending_ds().is_some() {
            return Err(ApplyError::Pending);
        }
        Ok(())
    }

    /// The changes of the applied update.
    pub fn finish(mut self) -> Changes {
        let collected = std::mem::take(&mut *lock(&self.sink));
        let mut seen = HashSet::new();
        let paths = collected
            .into_iter()
            .filter(|path| seen.insert(path.clone()))
            .collect();
        Changes {
            paths,
            changed_roots: std::mem::take(&mut self.changed_roots)
                .into_iter()
                .collect(),
            new_roots: std::mem::take(&mut self.new_roots).into_iter().collect(),
        }
    }
}

impl Drop for ChangeRecorder {
    // A recorder that is dropped without `finish` (an error path) must not leave its observers on
    // the document: the next recorder on the same root would see this one's events too.
    fn drop(&mut self) {
        for observed in &self.observed {
            observed.unobserve(&self.key);
        }
    }
}

/// One declared root, typed by the kind it was created as.
enum Observed {
    Fragment(XmlFragmentRef),
    Map(MapRef),
    Array(ArrayRef),
    Text(TextRef),
}

impl Observed {
    fn observe(&self, key: &Origin, root: &'static str, sink: &Arc<Sink>) {
        let key = key.clone();
        let sink = Arc::clone(sink);
        match self {
            Observed::Fragment(r) => {
                r.observe_deep(key, move |txn, events| record(root, &sink, txn, events));
            }
            Observed::Map(r) => {
                r.observe_deep(key, move |txn, events| record(root, &sink, txn, events));
            }
            Observed::Array(r) => {
                r.observe_deep(key, move |txn, events| record(root, &sink, txn, events));
            }
            Observed::Text(r) => {
                r.observe_deep(key, move |txn, events| record(root, &sink, txn, events));
            }
        }
    }

    fn unobserve(&self, key: &Origin) {
        match self {
            Observed::Fragment(r) => {
                r.unobserve_deep(key.clone());
            }
            Observed::Map(r) => {
                r.unobserve_deep(key.clone());
            }
            Observed::Array(r) => {
                r.unobserve_deep(key.clone());
            }
            Observed::Text(r) => {
                r.unobserve_deep(key.clone());
            }
        }
    }
}

fn record(root: &'static str, sink: &Sink, txn: &TransactionMut, events: &Events<'_>) {
    let mut paths = lock(sink);
    for event in events.iter() {
        collect(root, event, txn, &mut paths);
    }
}

/// Adds one event's target, and for a list-like target each inserted child position.
fn collect(root: &'static str, event: &Event, txn: &TransactionMut, out: &mut Vec<ChangedPath>) {
    let base: Vec<PathSeg> = event.path().into_iter().map(path_seg).collect();
    let keys_changed = match event {
        Event::XmlFragment(e) => !e.keys(txn).is_empty(),
        Event::XmlText(e) => !e.keys(txn).is_empty(),
        Event::Map(e) => !e.keys(txn).is_empty(),
        _ => false,
    };
    out.push(ChangedPath {
        root: root.to_owned(),
        path: base.clone(),
        keys_changed,
    });
    let changes: Option<&[Change]> = match event {
        Event::XmlFragment(e) => Some(e.delta(txn)),
        Event::Array(e) => Some(e.delta(txn)),
        _ => None,
    };
    let Some(changes) = changes else {
        return;
    };
    let mut position = 0_u32;
    for change in changes {
        match change {
            Change::Added(values) => {
                for _ in values {
                    let mut path = base.clone();
                    path.push(PathSeg::Index(position));
                    out.push(ChangedPath {
                        root: root.to_owned(),
                        path,
                        keys_changed: false,
                    });
                    position += 1;
                }
            }
            Change::Retain(count) => position += *count,
            Change::Removed(_) => {}
        }
    }
}

fn path_seg(segment: PathSegment) -> PathSeg {
    match segment {
        PathSegment::Key(key) => PathSeg::Key(key.to_string()),
        PathSegment::Index(index) => PathSeg::Index(index),
    }
}

fn root_names(txn: &impl ReadTxn) -> BTreeSet<String> {
    txn.root_refs().map(|(name, _)| name.to_owned()).collect()
}

/// Returns the root names before an apply, and gives every untyped root the type Map. An update
/// never carries a root's type, so a root this replica has not read as a typed root is untyped,
/// and yrs makes no event for an untyped root: without the type its changes would go unseen. The
/// type is not encoded, so the document's bytes do not change.
fn type_untyped_roots(doc: &Doc) -> BTreeSet<String> {
    let (names, untyped) = {
        let txn = doc.transact();
        let mut names = BTreeSet::new();
        let mut untyped = Vec::new();
        for (name, out) in txn.root_refs() {
            if matches!(out, Out::UndefinedRef(_)) {
                untyped.push(name.to_owned());
            }
            names.insert(name.to_owned());
        }
        (names, untyped)
    };
    for name in untyped {
        doc.get_or_insert_map(name);
    }
    names
}

fn lock(sink: &Sink) -> MutexGuard<'_, Vec<ChangedPath>> {
    // A panicking observer leaves the paths it had pushed; the apply that panicked is a violation
    // anyway, so the poisoned guard is read rather than the panic repeated.
    sink.lock().unwrap_or_else(PoisonError::into_inner)
}

static NEXT_RECORDER: AtomicU64 = AtomicU64::new(0);

/// A distinct observer key per recorder, so one recorder's `unobserve` never removes another's.
fn next_key() -> Origin {
    let id = NEXT_RECORDER.fetch_add(1, Ordering::Relaxed);
    Origin::from(format!("achilles-crdt-recorder-{id}"))
}
