//! The change recorder (W4-3 PR A, revised in A2). It creates the declared roots, applies one
//! update in one committed transaction, and reports the roots that apply changed, the nested
//! branches it touched, and its delete set. The lists are read after `commit()`: yrs fills
//! the changed-branch list only there, and it lists every ancestor of a changed branch up to
//! its root. No deep observers are registered: computing event paths sorts events by walking
//! ancestors, which is quadratic in the number of changed siblings, and the delta views read
//! Format items as ordinary children, shifting every later index.

use std::collections::BTreeSet;

use yrs::branch::BranchID;
use yrs::{Doc, IdSet, ReadTxn, Transact, Update};

use super::{ApplyError, Changes, RootKind};

/// Records what an apply changes. `start` creates the declared roots. `apply` applies one
/// update in one transaction and commits it. `finish` returns the changes.
pub struct ChangeRecorder {
    changed_roots: BTreeSet<String>,
    new_roots: BTreeSet<String>,
    changed: BTreeSet<BranchID>,
    deleted: IdSet,
}

impl ChangeRecorder {
    /// Creates each declared root with its kind.
    pub fn start(doc: &Doc, roots: &[(&'static str, RootKind)]) -> Self {
        for &(name, kind) in roots {
            match kind {
                RootKind::XmlFragment => {
                    doc.get_or_insert_xml_fragment(name);
                }
                RootKind::Map => {
                    doc.get_or_insert_map(name);
                }
                RootKind::Array => {
                    doc.get_or_insert_array(name);
                }
                RootKind::Text => {
                    doc.get_or_insert_text(name);
                }
            };
        }
        Self {
            changed_roots: BTreeSet::new(),
            new_roots: BTreeSet::new(),
            changed: BTreeSet::new(),
            deleted: IdSet::new(),
        }
    }

    /// Applies `update` in one transaction and commits it. `Pending` when the update leaves
    /// blocks or deletes waiting on predecessors that are not in the document.
    pub fn apply(&mut self, doc: &Doc, update: Update) -> Result<(), ApplyError> {
        let before = type_untyped_roots(doc);
        let mut txn = doc.transact_mut();
        txn.apply_update(update).map_err(|_| ApplyError::Refused)?;
        txn.commit();
        let mut changed_roots: BTreeSet<String> = BTreeSet::new();
        let mut changed: BTreeSet<BranchID> = BTreeSet::new();
        for branch in txn.changed_parent_types() {
            match branch.id() {
                BranchID::Root(name) => {
                    changed_roots.insert(name.to_string());
                }
                nested @ BranchID::Nested(_) => {
                    changed.insert(nested);
                }
            }
        }
        let after: BTreeSet<String> = txn.root_refs().map(|(name, _)| name.to_owned()).collect();
        self.new_roots = after.difference(&before).cloned().collect();
        // A root the apply created has items in it, so it changed too; yrs does not list it
        // because an untyped root produces no event.
        changed_roots.extend(self.new_roots.iter().cloned());
        self.changed_roots = changed_roots;
        self.changed = changed;
        self.deleted = txn.delete_set().clone();
        let store = txn.store();
        if store.pending_update().is_some() || store.pending_ds().is_some() {
            return Err(ApplyError::Pending);
        }
        Ok(())
    }

    /// The changes of the applied update.
    pub fn finish(self) -> Changes {
        Changes {
            changed_roots: self.changed_roots.into_iter().collect(),
            new_roots: self.new_roots.into_iter().collect(),
            changed: self.changed.into_iter().collect(),
            deleted: self.deleted,
        }
    }
}

/// Returns the root names before an apply, and gives every untyped root the type Map. A root
/// this replica has not read as a typed root is untyped, and yrs makes no event for it: its
/// changes would go unseen in the changed-branch list without the repair. The type is not
/// encoded, so the document's bytes do not change.
fn type_untyped_roots(doc: &Doc) -> BTreeSet<String> {
    let (names, untyped) = {
        let txn = doc.transact();
        let mut names = BTreeSet::new();
        let mut untyped = Vec::new();
        for (name, out) in txn.root_refs() {
            if matches!(out, yrs::Out::UndefinedRef(_)) {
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
