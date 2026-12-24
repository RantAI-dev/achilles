//! Cross-crate Workspace storage hooks. Generic over the connection so this
//! crate keeps no sqlx; implementations are `impl X<sqlx::PgConnection> for Y`
//! and holders store `Arc<dyn X<PgConnection>>`.
//!
//! The canonical lock order is
//! `organizations (FOR KEY SHARE) -> teams -> workspace_assets -> workspace_spaces -> crdt head row -> blob_multipart_uploads -> workspace_org_storage -> workspace_upload_reservations -> blobs -> workspace_blob_refs`.
//! Every transaction touching more than one of these takes them in that order.
//! An `org_members` row locked `FOR SHARE`, to judge a person again at the write, comes after
//! `organizations` and before `teams` and `workspace_spaces`.
//! A transaction that deleted a pin, an image registration or a version row never waits afterwards
//! for `workspace_org_storage` or a blob: `blob.reclaim` holds the blob row while its foreign key
//! check waits for that delete, and the holder of the storage row may be waiting for that blob.
//!
//! Any `Err` from a hook leaves the caller's transaction unusable for further
//! statements: the caller rolls the whole transaction back. Error messages are
//! for the server log only; callers map a hook error to a registered code and
//! never put its text in a response.

use uuid::Uuid;

use crate::asset_kind::AssetKind;
use crate::request_id::RequestId;

pub use crate::meetings::BoxFuture;

/// Who a workspace hook acts for. `user_id: None` means the server (a scheduled job).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HookActor {
    pub user_id: Option<Uuid>,
    pub is_guest: bool,
    pub request_id: Option<RequestId>,
}

impl HookActor {
    /// The server itself, as a scheduled job runs.
    #[must_use]
    pub fn system() -> Self {
        Self {
            user_id: None,
            is_guest: false,
            request_id: None,
        }
    }
}

/// Why one storage hook step failed. The message is for the server log only;
/// `is_retryable` marks a failure a fresh transaction may clear: anything except a refusal of the
/// data (SQLSTATE class 22, 23, 27 or P0) or a value that cannot be decoded.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("{hook} failed: {message}")]
pub struct StorageHookError {
    pub hook: &'static str,
    pub message: String,
    pub is_retryable: bool,
}

/// Bytes another crate stores for an org that count toward the Workspace org
/// quota. Read-only: it takes no row lock and never touches
/// `workspace_org_storage`, so a caller may invoke it while holding that row
/// `FOR UPDATE` and in daily reconciliation. Runs on the caller's connection
/// inside the caller's transaction and must not begin, commit, or open a
/// second connection.
pub trait StorageQuotaContributor<C>: Send + Sync {
    fn name(&self) -> &'static str;
    fn used_bytes<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
    ) -> BoxFuture<'a, Result<u64, StorageHookError>>;
}

/// Runs inside the purge transaction of one asset, after the caller locked
/// the `workspace_assets` row `FOR UPDATE` and checked the legal hold, before
/// that row is deleted. `lock_before_storage` runs before the caller locks
/// `workspace_org_storage`, `purge_asset` after it.
/// A CRDT write that touches the asset row, including an insert whose
/// foreign key to `workspace_assets` takes `FOR KEY SHARE` on it, locks that
/// row first (`SELECT ... FROM workspace_assets ... FOR SHARE`) and only
/// then the head row.
/// `purge_asset` deletes the implementation's own rows for the asset and
/// schedules `blob.reclaim` for blobs it alone held. It locks the blobs those
/// rows name `FOR KEY SHARE`, in id order, before its first delete of a row
/// that refers to a blob. It takes no other lock that can wait: a row the
/// canonical order puts before `workspace_org_storage` is locked in
/// `lock_before_storage`, and the empty default suits only a hook without such
/// rows. An error from either method rolls back that asset's purge. Both run on
/// the caller's connection inside the caller's transaction and must not begin,
/// commit, or open a second connection.
pub trait AssetPurgeHook<C>: Send + Sync {
    fn name(&self) -> &'static str;
    /// Takes the implementation's locks that the canonical order puts before
    /// `workspace_org_storage`. It writes nothing.
    fn lock_before_storage<'a>(
        &'a self,
        _conn: &'a mut C,
        _org_id: Uuid,
        _asset_id: Uuid,
        _kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>> {
        Box::pin(async { Ok(()) })
    }
    fn purge_asset<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        asset_id: Uuid,
        kind: AssetKind,
    ) -> BoxFuture<'a, Result<(), StorageHookError>>;
}

/// Returns the subset of `object_ids` under legal hold, with no duplicates;
/// order is not significant. `object_type` is the perm object type (`"asset"`
/// in W4). Wired for real in W8-3, whose hold writer must lock each held
/// `workspace_assets` row (`FOR KEY SHARE` or stronger) so a hold placed
/// while a purge holds the row `FOR UPDATE` waits for it. Runs on the caller's connection inside
/// the caller's transaction and must not begin, commit, or open a second
/// connection.
pub trait LegalHoldGuard<C>: Send + Sync {
    fn held<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        object_type: &'a str,
        object_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>>;
}

/// The default without legal holds wired: nothing is ever held.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopLegalHoldGuard;

impl<C: Send> LegalHoldGuard<C> for NoopLegalHoldGuard {
    fn held<'a>(
        &'a self,
        _conn: &'a mut C,
        _org_id: Uuid,
        _object_type: &'a str,
        _object_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<Vec<Uuid>, StorageHookError>> {
        Box::pin(async { Ok(vec![]) })
    }
}

/// Releases Workspace upload reservations for blobs a CRDT compaction just
/// pinned. The caller invokes this inside its compaction transaction right
/// before inserting `crdt_snapshot_blob_pins`, possibly while holding the
/// CRDT head row, so it takes zero locks on `workspace_org_storage` when
/// none of `blob_ids` has a reservation. It is idempotent and returns the
/// bytes released. Runs on the caller's connection inside the caller's
/// transaction and must not begin, commit, or open a second connection.
pub trait UploadReservationReleaser<C>: Send + Sync {
    fn release_pinned<'a>(
        &'a self,
        conn: &'a mut C,
        org_id: Uuid,
        blob_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<u64, StorageHookError>>;
}

/// The default without Workspace upload reservations wired: nothing to release.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopUploadReservationReleaser;

impl<C: Send> UploadReservationReleaser<C> for NoopUploadReservationReleaser {
    fn release_pinned<'a>(
        &'a self,
        _conn: &'a mut C,
        _org_id: Uuid,
        _blob_ids: &'a [Uuid],
    ) -> BoxFuture<'a, Result<u64, StorageHookError>> {
        Box::pin(async { Ok(0) })
    }
}

/// One asset duplicate. The new `workspace_assets` row already exists (same
/// kind, new owner, new id). The caller holds the organization `FOR KEY SHARE`,
/// then the source row `FOR SHARE`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetDuplicate {
    pub org_id: Uuid,
    pub source_asset_id: Uuid,
    pub new_asset_id: Uuid,
    pub kind: AssetKind,
    pub actor: HookActor,
}

/// Copies the content of one asset kind on duplicate (for a Drive file, its
/// current version, reusing blob ids). Exactly one registered hook may
/// handle a kind. Runs on the caller's connection inside the caller's
/// transaction and must not begin, commit, or open a second connection.
pub trait AssetDuplicateHook<C>: Send + Sync {
    fn name(&self) -> &'static str;
    fn handles(&self, kind: AssetKind) -> bool;
    fn duplicate<'a>(
        &'a self,
        conn: &'a mut C,
        dup: &'a AssetDuplicate,
    ) -> BoxFuture<'a, Result<(), StorageHookError>>;
}

#[cfg(test)]
#[allow(clippy::panic, reason = "tests")]
mod tests {

    use super::*;
    use crate::test_support::ready;

    #[test]
    fn system_actor_has_no_user() {
        let actor = HookActor::system();
        assert_eq!(actor.user_id, None);
        assert!(!actor.is_guest);
        assert_eq!(actor.request_id, None);
    }

    #[test]
    fn noop_legal_hold_guard_holds_nothing() {
        let guard = NoopLegalHoldGuard;
        let mut conn = ();
        let ids = [Uuid::nil()];
        assert_eq!(
            ready(guard.held(&mut conn, Uuid::nil(), "asset", &ids)),
            Ok(vec![])
        );
    }

    #[test]
    fn noop_upload_reservation_releaser_releases_nothing() {
        let releaser = NoopUploadReservationReleaser;
        let mut conn = ();
        let ids = [Uuid::nil()];
        assert_eq!(
            ready(releaser.release_pinned(&mut conn, Uuid::nil(), &ids)),
            Ok(0)
        );
    }
}
