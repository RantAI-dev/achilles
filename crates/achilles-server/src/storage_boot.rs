//! The Workspace storage boot wiring: the CRDT quota contributor and the hook registry the
//! server registers, built here so tests call the exact functions boot calls.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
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
/// hook, and the org storage limit attach judges against. Documents, sheets and slides are
/// closed here and nowhere else in production: no create, copy, restore or import makes one.
pub fn workspace_hooks(
    quota_limit: u64,
    contributors: &Contributors,
) -> Result<WorkspaceHooks, WorkspaceHooksError> {
    build(
        quota_limit,
        contributors,
        [AssetKind::Doc, AssetKind::Sheet, AssetKind::Slide],
    )
}

/// The boot registry with no kind closed, for tests of the closed ways themselves.
#[doc(hidden)]
pub fn workspace_hooks_for_test(
    quota_limit: u64,
    contributors: &Contributors,
) -> Result<WorkspaceHooks, WorkspaceHooksError> {
    build(quota_limit, contributors, [])
}

fn build(
    quota_limit: u64,
    contributors: &Contributors,
    closed_kinds: impl IntoIterator<Item = AssetKind>,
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
        .with_closed_kinds(closed_kinds)
        .build()
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn boot_hooks_close_exactly_doc_sheet_and_slide() {
        let contributors = quota_contributors();
        let hooks = workspace_hooks(1_000_000, &contributors).unwrap();
        assert!(hooks.is_closed(AssetKind::Doc));
        assert!(hooks.is_closed(AssetKind::Sheet));
        assert!(hooks.is_closed(AssetKind::Slide));
        assert!(!hooks.is_closed(AssetKind::File));
        assert!(!hooks.is_closed(AssetKind::Form));
        assert!(!hooks.is_closed(AssetKind::Base));
        let mut closed: Vec<&str> = hooks
            .closed_kinds()
            .iter()
            .map(|kind| kind.as_str())
            .collect();
        closed.sort_unstable();
        assert_eq!(closed, ["doc", "sheet", "slide"]);
    }

    #[test]
    fn test_hooks_close_no_kind() {
        let contributors = quota_contributors();
        let hooks = workspace_hooks_for_test(1_000_000, &contributors).unwrap();
        assert!(hooks.closed_kinds().is_empty());
        for kind in AssetKind::ALL {
            assert!(!hooks.is_closed(kind), "{}", kind.as_str());
        }
    }
}
