use sqlx::PgPool;
use uuid::Uuid;

use crate::error::PermError;
use crate::service::{BoxFuture, PermissionService};
use crate::types::{ObjectRef, ObjectType, OrgId, Relation, Subject};

/// The production [`PermissionService`], reading `permission_tuples`.
#[derive(Clone, Debug)]
pub struct PgPermissionService {
    pool: PgPool,
}

impl PgPermissionService {
    #[must_use]
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }
}

impl PermissionService for PgPermissionService {
    fn check<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        let _ = (&self.pool, org, subject, relation, object);
        Box::pin(async { Err(PermError::Storage("not implemented yet".to_owned())) })
    }

    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        let _ = (&self.pool, org, subject, relation, object_type);
        Box::pin(async { Err(PermError::Storage("not implemented yet".to_owned())) })
    }
}
