//! Hook notified inside the admin transaction when an org membership changes active status.

use std::future::Future;
use std::pin::Pin;

use sqlx::PgConnection;
use thiserror::Error;
use uuid::Uuid;

/// Boxed future so [`MembershipHook`] stays object-safe without `async-trait`.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Error returned by a [`MembershipHook`] when downstream transactional work fails.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[error("membership hook failed: {0}")]
pub struct MembershipHookError(pub String);

/// Notified inside the same database transaction when an org membership is deactivated or
/// reactivated.
pub trait MembershipHook: Send + Sync {
    /// Records downstream work (such as chat outbox rows) on `tx` before commit.
    fn membership_changed<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        org_id: Uuid,
        user_id: Uuid,
        is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>>;

    /// Called once after the transaction that ran [`Self::membership_changed`] commits, so the hook
    /// can wake whatever delivers the rows it wrote. Not called when the transaction rolls back.
    fn committed(&self) {}
}

/// Default no-op [`MembershipHook`] used when downstream listeners (such as chat) are not wired.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopMembershipHook;

impl MembershipHook for NoopMembershipHook {
    fn membership_changed<'a>(
        &'a self,
        _tx: &'a mut PgConnection,
        _org_id: Uuid,
        _user_id: Uuid,
        _is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>> {
        Box::pin(async { Ok(()) })
    }
}
