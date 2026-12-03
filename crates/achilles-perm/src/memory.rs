use std::collections::{BTreeMap, BTreeSet};
use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

use uuid::Uuid;

use crate::error::PermError;
use crate::policy::{self, ReadPath};
use crate::service::{BoxFuture, PermissionService};
use crate::types::{ObjectRef, ObjectType, OrgId, Relation, Subject, Tuple, TupleSubject};

/// The reference implementation: the same rules as [`crate::PgPermissionService`], over tuples
/// held in memory. Tests compare the two, so it stays deliberately simple.
#[derive(Debug, Default)]
pub struct MemoryPermissionService {
    /// Tuples per org. Locked because `PermissionService` is `Send + Sync`; a poisoned lock means
    /// the store cannot answer, so it maps to [`PermError::Storage`] like any other failure.
    tuples: RwLock<BTreeMap<OrgId, BTreeSet<Tuple>>>,
}

impl MemoryPermissionService {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds `tuples` to `org`, with the same write guard as [`crate::PgTupleWriter::write`]: one
    /// rejected tuple rejects the whole batch. An existing tuple is not an error.
    pub fn write(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        policy::check_batch(tuples)?;
        let mut store = self.lock_write()?;
        store.entry(org).or_default().extend(tuples.iter().cloned());
        Ok(())
    }

    /// Removes `tuples` from `org`. A missing tuple is not an error.
    pub fn delete(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        policy::check_batch(tuples)?;
        let mut store = self.lock_write()?;
        if let Some(tuples_of_org) = store.get_mut(&org) {
            for tuple in tuples {
                tuples_of_org.remove(tuple);
            }
        }
        Ok(())
    }

    fn lock_write(
        &self,
    ) -> Result<RwLockWriteGuard<'_, BTreeMap<OrgId, BTreeSet<Tuple>>>, PermError> {
        self.tuples
            .write()
            .map_err(|_| PermError::Storage("the in-memory tuple store is poisoned".to_owned()))
    }

    fn lock_read(
        &self,
    ) -> Result<RwLockReadGuard<'_, BTreeMap<OrgId, BTreeSet<Tuple>>>, PermError> {
        self.tuples
            .read()
            .map_err(|_| PermError::Storage("the in-memory tuple store is poisoned".to_owned()))
    }
}

/// The flat evaluator: a direct tuple names the subject, or exactly one userset hop when `hop`
/// allows it. Object-subject tuples grant nothing; subject type is part of identity, because the
/// tuples are compared whole.
fn evaluates(
    tuples: &BTreeSet<Tuple>,
    subject: &Subject,
    relation: &Relation,
    object: &ObjectRef,
    hop: bool,
) -> bool {
    let direct = Tuple {
        object: object.clone(),
        relation: relation.clone(),
        subject: TupleSubject::Subject(*subject),
    };
    if tuples.contains(&direct) {
        return true;
    }
    if !hop {
        return false;
    }
    tuples.iter().any(|tuple| {
        let TupleSubject::Userset(userset) = &tuple.subject else {
            return false;
        };
        tuple.object == *object
            && tuple.relation == *relation
            && tuples.contains(&Tuple {
                object: userset.object.clone(),
                relation: userset.relation.clone(),
                subject: TupleSubject::Subject(*subject),
            })
    })
}

impl PermissionService for MemoryPermissionService {
    fn check<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        Box::pin(async move {
            match policy::read_path(subject, object.object_type()) {
                ReadPath::Deny => Ok(false),
                path => {
                    let store = self.lock_read()?;
                    Ok(store.get(&org).is_some_and(|tuples| {
                        evaluates(tuples, subject, relation, object, policy::hop_allowed(path))
                    }))
                }
            }
        })
    }

    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        Box::pin(async move {
            let path = policy::read_path(subject, object_type);
            if path == ReadPath::Deny {
                return Ok(Vec::new());
            }
            let hop = policy::hop_allowed(path);
            let store = self.lock_read()?;
            let Some(tuples) = store.get(&org) else {
                return Ok(Vec::new());
            };
            let mut ids: Vec<Uuid> = tuples
                .iter()
                .filter(|tuple| tuple.object.object_type() == object_type)
                .map(|tuple| tuple.object.id())
                .collect();
            ids.sort_unstable();
            ids.dedup();
            ids.retain(|id| {
                let Ok(object) = ObjectRef::new(object_type.clone(), *id) else {
                    // Unreachable: every stored id passed the ObjectRef constructor on write.
                    return false;
                };
                evaluates(tuples, subject, relation, &object, hop)
            });
            Ok(ids)
        })
    }
}
