//! The Workspace org storage ledger and quota guard (W4-2c, docs/ARCHITECTURE.md §4.3).
//!
//! W4-2c slice A stub: the public surface below is the plan's, and every body is
//! `unimplemented!("W4-2c slice A")`. The acceptance tests in `tests/storage/` and
//! `achilles-crdt`'s `tests/acceptance/` fail at run time until slice A fills the bodies.
//!
//! Lock order: `workspace_assets -> blob_multipart_uploads -> workspace_org_storage ->
//! workspace_upload_reservations -> blobs -> workspace_blob_refs`. Every writer of
//! `workspace_blob_refs`, `workspace_file_versions` or a file asset's `trashed_at` locks the
//! org's `workspace_org_storage` row `FOR UPDATE` before it writes its ledger delta.

#![allow(
    clippy::unimplemented,
    reason = "W4-2c slice A stub; every body is written by slice A"
)]

use std::sync::Arc;

use achilles_core::workspace_hooks::StorageQuotaContributor;
use sqlx::PgConnection;

mod asset_guard;
mod blob_guard;
mod ledger;
mod prune;
mod retry;

pub use asset_guard::QuotaAssetCreateGuard;
pub use blob_guard::{PgBlobQuotaGuard, PgUploadReservationReleaser};
pub use ledger::{OrgStorage, apply_ref_delta, lock_org_storage, used_bytes};
pub use prune::{PruneOutcome, prune_expired, prune_expired_committed};
pub use retry::{IsStorageLimit, retry_after_prune};

/// The storage quota contributors registered at boot, shared by every guard and the reconciler.
pub type Contributors = Arc<[Arc<dyn StorageQuotaContributor<PgConnection>>]>;
