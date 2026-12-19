use std::collections::{BTreeMap, BTreeSet, VecDeque};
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
        self.tuples.write().map_err(|_| PermError::Storage {
            cause: "the in-memory tuple store is poisoned".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })
    }

    fn lock_read(
        &self,
    ) -> Result<RwLockReadGuard<'_, BTreeMap<OrgId, BTreeSet<Tuple>>>, PermError> {
        self.tuples.read().map_err(|_| PermError::Storage {
            cause: "the in-memory tuple store is poisoned".to_owned(),
            retry: achilles_core::error::RetryClass::Refused,
        })
    }
}

/// Forward BFS closure from `subject`'s direct tuples (depth 0) up to [`policy::MAX_DEPTH`]
/// edges, tracking minimum depth per `(ObjectRef, Relation)`.
fn reachable_nodes(
    tuples: &BTreeSet<Tuple>,
    subject: &Subject,
    path: ReadPath,
) -> BTreeMap<(ObjectRef, Relation), usize> {
    let guest_only = match path {
        ReadPath::Deny => return BTreeMap::new(),
        ReadPath::DirectAndParent => true,
        ReadPath::Recursive => false,
    };

    let mut depths: BTreeMap<(ObjectRef, Relation), usize> = BTreeMap::new();
    let mut queue: VecDeque<((ObjectRef, Relation), usize)> = VecDeque::new();
    let mut userset_edges: BTreeMap<(&ObjectRef, &Relation), Vec<(&ObjectRef, &Relation)>> =
        BTreeMap::new();
    let mut parent_children: BTreeMap<&ObjectRef, Vec<&ObjectRef>> = BTreeMap::new();

    for tuple in tuples {
        match &tuple.subject {
            TupleSubject::Subject(tuple_subject) if tuple_subject == subject => {
                if guest_only && policy::is_org_team_or_group(tuple.object.object_type().as_str()) {
                    continue;
                }
                let node = (tuple.object.clone(), tuple.relation.clone());
                if !depths.contains_key(&node) {
                    depths.insert(node.clone(), 0);
                    queue.push_back((node, 0));
                }
            }
            TupleSubject::Userset(userset) if !guest_only => {
                userset_edges
                    .entry((&userset.object, &userset.relation))
                    .or_default()
                    .push((&tuple.object, &tuple.relation));
            }
            TupleSubject::Object(parent_obj) if tuple.relation.as_str() == "parent" => {
                if !guest_only || !policy::is_org_team_or_group(tuple.object.object_type().as_str())
                {
                    parent_children
                        .entry(parent_obj)
                        .or_default()
                        .push(&tuple.object);
                }
            }
            TupleSubject::Subject(_) | TupleSubject::Userset(_) | TupleSubject::Object(_) => {}
        }
    }

    while let Some(((node_obj, node_rel), depth)) = queue.pop_front() {
        if depth >= policy::MAX_DEPTH {
            continue;
        }
        let next_depth = depth + 1;

        if !guest_only && let Some(targets) = userset_edges.get(&(&node_obj, &node_rel)) {
            for (next_obj, next_rel) in targets {
                let next = ((*next_obj).clone(), (*next_rel).clone());
                if !depths.contains_key(&next) {
                    depths.insert(next.clone(), next_depth);
                    queue.push_back((next, next_depth));
                }
            }
        }

        if policy::is_inherited(&node_rel)
            && let Some(children) = parent_children.get(&node_obj)
        {
            for child_obj in children {
                let next = ((*child_obj).clone(), node_rel.clone());
                if !depths.contains_key(&next) {
                    depths.insert(next.clone(), next_depth);
                    queue.push_back((next, next_depth));
                }
            }
        }
    }

    depths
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
            let path = policy::read_path(subject, object.object_type());
            if path == ReadPath::Deny {
                return Ok(false);
            }
            let store = self.lock_read()?;
            let Some(tuples) = store.get(&org) else {
                return Ok(false);
            };
            let reachable = reachable_nodes(tuples, subject, path);
            Ok(reachable.contains_key(&(object.clone(), relation.clone())))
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
            let store = self.lock_read()?;
            let Some(tuples) = store.get(&org) else {
                return Ok(Vec::new());
            };
            let reachable = reachable_nodes(tuples, subject, path);
            let mut ids: Vec<Uuid> = reachable
                .into_keys()
                .filter(|(obj, rel)| obj.object_type() == object_type && rel == relation)
                .map(|(obj, _)| obj.id())
                .collect();
            ids.sort_unstable();
            ids.dedup();
            Ok(ids)
        })
    }
}
