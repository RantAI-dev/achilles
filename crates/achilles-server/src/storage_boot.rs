//! The Workspace storage boot wiring: the CRDT quota contributor and the hook registry the
//! server registers, built here so tests call the exact functions boot calls.

use std::sync::Arc;

use achilles_core::workspace_hooks::NoopLegalHoldGuard;
use achilles_workspace::WorkspaceHooks;
use achilles_workspace::WorkspaceHooksError;
use achilles_workspace::storage::{
    Contributors, PgUploadReservationReleaser, QuotaAssetCreateGuard,
};

/// The quota contributors every guard and the storage read share, from the one boot list in
/// `storage_quota`.
pub fn quota_contributors() -> Contributors {
    Arc::from(crate::storage_quota::boot_contributors())
}

/// The Workspace hook registry boot registers: the quota guard for creates, the reservation
/// releaser compaction calls, both duplicate hooks, the quota contributors, the CRDT purge
/// hook, and the org storage limit attach judges against.
pub fn workspace_hooks(
    quota_limit: u64,
    contributors: &Contributors,
) -> Result<WorkspaceHooks, WorkspaceHooksError> {
    // The hooks register the same contributor instances the guards judge with.
    let (_, builder) = crate::storage_quota::wire(contributors, WorkspaceHooks::builder());
    builder
        .with_asset_create_guard(Arc::new(QuotaAssetCreateGuard::new(
            quota_limit,
            contributors.clone(),
        )))
        .with_reservation_releaser(Arc::new(PgUploadReservationReleaser))
        .with_storage_quota_bytes(quota_limit)
        .with_duplicate_hook(Arc::new(achilles_crdt::CrdtDuplicateHook::default()))
        .with_duplicate_hook(Arc::new(achilles_workspace::files::DriveDuplicateHook))
        .with_purge_hook(Arc::new(achilles_crdt::CrdtPurgeHook))
        // W8-3 replaces the no-op legal hold guard with the real hold check.
        .with_legal_hold_guard(Arc::new(NoopLegalHoldGuard))
        .build()
}
