//! Hook notified inside the contacts transaction when an external contact pair is closed.

use sqlx::PgConnection;
use thiserror::Error;
use uuid::Uuid;

use crate::membership::BoxFuture;

/// SQL expression for the advisory lock key of the external contact pair between the user ids
/// `a` and `b`, in either order. The contacts service takes it exclusively around every change to
/// the pair; calls take it shared before reading the pair, so a call start never interleaves with
/// a block or remove.
#[must_use]
pub fn contact_pair_lock_key_sql(a: &str, b: &str) -> String {
    format!(
        "hashtextextended('contact:' || least({a}::uuid, {b}::uuid)::text || ':' || greatest({a}::uuid, {b}::uuid)::text, 0)"
    )
}

/// Error returned by a [`ContactPairHook`] when downstream transactional work fails.
#[derive(Clone, Debug, PartialEq, Eq, Error)]
#[error("contact pair hook failed: {0}")]
pub struct ContactPairHookError(pub String);

/// Notified inside the same database transaction when an external contact pair is closed
/// (blocked, or an accepted contact is removed).
pub trait ContactPairHook: Send + Sync {
    /// Records downstream work on `conn` before commit. `a` and `b` are `(org_id, user_id)` pairs,
    /// with `a` as the acting user.
    fn pair_closed<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        a: (Uuid, Uuid),
        b: (Uuid, Uuid),
    ) -> BoxFuture<'a, Result<(), ContactPairHookError>>;

    /// Called once after the transaction that ran [`Self::pair_closed`] commits, so the hook can
    /// wake whatever delivers the rows it wrote. Not called when the transaction rolls back.
    fn committed(&self) {}
}

/// Default no-op [`ContactPairHook`] used when downstream listeners (such as calls) are not wired.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopContactPairHook;

impl ContactPairHook for NoopContactPairHook {
    fn pair_closed<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _a: (Uuid, Uuid),
        _b: (Uuid, Uuid),
    ) -> BoxFuture<'a, Result<(), ContactPairHookError>> {
        Box::pin(async { Ok(()) })
    }
}
