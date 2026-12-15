use std::future::Future;
use std::pin::Pin;

use uuid::Uuid;

use crate::error::PermError;
use crate::types::{ObjectRef, ObjectType, OrgId, Relation, Subject};

/// A boxed future, so `PermissionService` stays object safe without `async-trait`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The one question every module asks before it shows or changes anything.
///
/// The signature is final from W1. Every error is `Err`, and an `Err` never means "allowed".
pub trait PermissionService: Send + Sync {
    /// Whether `subject` has `relation` on `object` inside `org`.
    fn check<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>>;

    /// The ids of every `object_type` object on which `check` is true, sorted ascending, without
    /// duplicates.
    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>>;

    /// Like `list_objects`, except a `parent` step never leaves a node of `object_type`. Equal to
    /// `list_objects` when objects of that type never have a `parent` child of the same type, which
    /// holds for Spaces (flat).
    fn list_objects_shallow<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        self.list_objects(org, subject, relation, object_type)
    }
}

/// `Ok(())` only when `check` is true; `Err(PermError::Denied)` when it is false, and the store's
/// error otherwise, so a caller that uses `?` can never fall through on a failure.
pub async fn require(
    svc: &dyn PermissionService,
    org: OrgId,
    subject: &Subject,
    relation: &Relation,
    object: &ObjectRef,
) -> Result<(), PermError> {
    if svc.check(org, subject, relation, object).await? {
        Ok(())
    } else {
        Err(PermError::Denied)
    }
}
