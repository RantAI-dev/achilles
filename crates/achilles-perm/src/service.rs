use std::future::Future;
use std::pin::Pin;

use sqlx::PgConnection;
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

    /// Like [`PermissionService::check`], but reading through `conn` instead of the service's
    /// own pool: a caller already holding a transaction connection asks on that connection, so
    /// it never waits for a second pool connection while holding the first. The default calls
    /// `check`, which is right where there is no pool to spare (the in-memory service); the
    /// PostgreSQL service overrides it and shares one body with `check`, on the same SQL.
    fn check_on<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object: &'a ObjectRef,
    ) -> BoxFuture<'a, Result<bool, PermError>> {
        self.check(org, subject, relation, object)
    }

    /// The ids of every `object_type` object on which `check` is true, sorted ascending, without
    /// duplicates.
    fn list_objects<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>>;

    /// Like [`PermissionService::list_objects`], but reading through `conn` instead of the
    /// service's own pool: a caller already holding a transaction connection lists on that
    /// connection, so it never waits for a second pool connection while holding the first.
    /// The default calls `list_objects`, which is right where there is no pool to spare (the
    /// in-memory service); the PostgreSQL service overrides it and shares one body with
    /// `list_objects`, on the same SQL.
    fn list_objects_on<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        self.list_objects(org, subject, relation, object_type)
    }

    /// Like `list_objects`, except a `parent` step never leaves a node of `object_type`. Equal to
    /// `list_objects` when objects of that type never have a `parent` child of the same type, which
    /// holds for Spaces (flat). The PostgreSQL service also reads a chat relation that is not
    /// inherited from direct tuples only: nothing writes a userset on a `conversation`.
    fn list_objects_shallow<'a>(
        &'a self,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        self.list_objects(org, subject, relation, object_type)
    }

    /// Like [`PermissionService::list_objects_shallow`], but reading through `conn` instead
    /// of the service's own pool: a caller already holding a transaction connection lists on
    /// that connection, so it never waits for a second pool connection while holding the
    /// first. The default calls `list_objects_shallow`, which is right where there is no
    /// pool to spare (the in-memory service); the PostgreSQL service overrides it and
    /// shares one body with `list_objects_shallow`, on the same SQL.
    fn list_objects_shallow_on<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        org: OrgId,
        subject: &'a Subject,
        relation: &'a Relation,
        object_type: &'a ObjectType,
    ) -> BoxFuture<'a, Result<Vec<Uuid>, PermError>> {
        self.list_objects_shallow(org, subject, relation, object_type)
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
