//! The Workspace org storage ledger and quota guard (docs/ARCHITECTURE.md §4.3).
//!
//! Quota of one org: `used = active_blob_bytes + trashed_blob_bytes + reserved_bytes + Σ contributor`.
//! The ledger row is `workspace_org_storage`; `workspace_blob_refs` holds one row per blob that a
//! Drive file version or thumbnail references, and `workspace_upload_reservations` holds the
//! uploads not attached yet.
//!
//! Lock order, in every transaction that takes more than one of these:
//! `organizations (FOR KEY SHARE) -> workspace_assets -> access rows -> blob_multipart_uploads ->
//! workspace_org_storage -> workspace_upload_reservations -> blobs -> workspace_blob_refs ->
//! scheduled_jobs`. The access rows are the membership, team, Space, group and chat rows, in the
//! order of `share_links::gate`. Rows of `blobs` and `workspace_blob_refs` are taken in blob id
//! order. A reclaim job is a plain insert that waits on no row, so a path may write one earlier.
//! The org storage row is always taken with `INSERT ... ON CONFLICT (org_id) DO NOTHING` and then
//! `SELECT ... FOR UPDATE`, and never across S3 I/O.
//!
//! Every writer of `workspace_blob_refs`, `workspace_file_versions` or a file asset's
//! `trashed_at` locks the org's `workspace_org_storage` row `FOR UPDATE` before it writes its ledger
//! delta. W4-2d must follow this rule, and the daily reconciliation depends on it. A pin or unpin of
//! a version (`files::versions`) is the one exception: it stops after the access rows, because it
//! changes no number. Every writer of
//! a version row also holds its file's `workspace_assets` row, locked or inserted in the same
//! transaction, so no writer locks a version row by itself. But a `DELETE FROM blobs` does, without
//! the file: its foreign key check takes `FOR KEY SHARE` on the version rows that refer to the blob,
//! and waits for one that is being deleted. A cancelled upload and the upload of a new version try
//! that delete while they hold the org storage row. So a transaction takes the org storage row before it deletes a version row. The
//! hourly pass that deletes old versions (`files::versions`) locks the organization row, then the
//! file `FOR UPDATE`, chooses the versions, and only then takes the org storage row, because every
//! upload of the organization waits for that row.
//!
//! Doc and Slide image uploads reserve through the same upload-init route. Compaction
//! releases the reservation through [`PgUploadReservationReleaser`]. W4-2d passes the same releaser
//! to the `CrdtStore` constructor at boot. Registering an image on a Doc or Slide
//! ([`crate::files::images`]) reserves a blob that nothing counts yet.
//!
//! Every function here runs on the caller's connection, inside the caller's transaction, and never
//! begins or commits one, except [`prune_expired_committed`], [`retry_after_prune`] and
//! [`reconcile_org`], which use the pool on purpose. Every reclaim goes through
//! `achilles_blobs::schedule_blob_reclaim` or `schedule_blob_reclaims`, which wait the 24 hour
//! grace period.

use std::sync::Arc;

use achilles_core::workspace_hooks::StorageQuotaContributor;
use sqlx::PgConnection;

mod asset_guard;
mod blob_guard;
pub(crate) mod failure;
mod ledger;
mod prune;
mod purge_trash;
mod read;
mod reconcile;
mod retry;

pub use asset_guard::QuotaAssetCreateGuard;
pub use blob_guard::{PgBlobQuotaGuard, PgUploadReservationReleaser};
pub use ledger::{
    OrgStorage, RefDelta, apply_ref_delta, apply_ref_deltas, lock_org_storage, take_reservation,
    used_bytes,
};
pub(crate) use ledger::{lock_organization_row, read_row, reserve_uncounted};
pub use prune::{PruneOutcome, prune_expired, prune_expired_committed};
pub(crate) use purge_trash::wait_for_shutdown;
pub use purge_trash::{
    PURGE_TRASH_FIRST_DELAY, PURGE_TRASH_INTERVAL, PURGE_TRASH_PAGE_SQL, PurgeTrashReport,
    run_purge_trash_loop, run_purge_trash_once,
};
pub use read::WorkspaceStorage;
pub use reconcile::{
    LedgerCorrection, ReconcileOutcome, STORAGE_RECONCILE_FIRST_DELAY, STORAGE_RECONCILE_INTERVAL,
    STORAGE_RECONCILE_RETRY_DELAY, STORAGE_RECONCILE_UNLOCK_TIMEOUT, reconcile_org,
    run_storage_reconcile_loop, run_storage_reconcile_loop_with_page_size,
    run_storage_reconcile_once,
};
pub use retry::{
    IsRetryable, IsStorageLimit, retry_after_prune, retry_once_before, retry_retryable,
    retry_retryable_within,
};

/// The storage quota contributors registered at boot, shared by every guard and the reconciler.
pub type Contributors = Arc<[Arc<dyn StorageQuotaContributor<PgConnection>>]>;
