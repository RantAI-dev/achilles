use uuid::Uuid;

use crate::error::PermError;
use crate::service::{BoxFuture, PermissionService};
use crate::types::{ObjectRef, ObjectType, OrgId, Relation, Subject, Tuple};

/// The reference implementation: the same rules as [`crate::PgPermissionService`], over tuples
/// held in memory. Tests compare the two.
#[derive(Debug, Default)]
pub struct MemoryPermissionService {}

impl MemoryPermissionService {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds `tuples` to `org`, with the same write guard as [`crate::PgTupleWriter::write`]: one
    /// rejected tuple rejects the whole batch. An existing tuple is not an error.
    pub fn write(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        let _ = (org, tuples);
        Err(PermError::Storage("not implemented yet".to_owned()))
    }

    /// Removes `tuples` from `org`. A missing tuple is not an error.
    pub fn delete(&self, org: OrgId, tuples: &[Tuple]) -> Result<(), PermError> {
        let _ = (org, tuples);
        Err(PermError::Storage("not implemented yet".to_owned()))
    }
}

impl PermissionService for MemoryPermissionService {
    fn check<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        let _ = (org, subject, relation, object);
        Box::pin(async { Err(PermError::Storage("not implemented yet".to_owned())) })
    }

    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        let _ = (org, subject, relation, object_type);
        Box::pin(async { Err(PermError::Storage("not implemented yet".to_owned())) })
    }
}
