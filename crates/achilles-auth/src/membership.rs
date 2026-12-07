//! Hook notified inside the admin transaction when an org membership changes active status.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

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

/// Runs several [`MembershipHook`]s as one (W3-0a): chat today, calls and meetings later.
///
/// `membership_changed` runs the hooks in the order they were added, on the same transaction, and
/// stops at the first error, which the caller turns into a rollback. `committed` reaches every hook.
#[derive(Clone, Default)]
pub struct CompositeMembershipHook {
    hooks: Vec<Arc<dyn MembershipHook>>,
}

impl CompositeMembershipHook {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds `hook` after the ones already added.
    #[must_use]
    pub fn with(mut self, hook: Arc<dyn MembershipHook>) -> Self {
        self.hooks.push(hook);
        self
    }
}

impl MembershipHook for CompositeMembershipHook {
    fn membership_changed<'a>(
        &'a self,
        tx: &'a mut PgConnection,
        org_id: Uuid,
        user_id: Uuid,
        is_active: bool,
    ) -> BoxFuture<'a, Result<(), MembershipHookError>> {
        Box::pin(async move {
            for hook in &self.hooks {
                hook.membership_changed(&mut *tx, org_id, user_id, is_active)
                    .await?;
            }
            Ok(())
        })
    }

    fn committed(&self) {
        for hook in &self.hooks {
            hook.committed();
        }
    }
}
