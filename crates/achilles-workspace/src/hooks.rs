//! The storage-hook registry (`WorkspaceHooks`) and the asset-create guard port.

use std::sync::Arc;

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::{
    AssetDuplicateHook, AssetPurgeHook, HookActor, LegalHoldGuard, NoopLegalHoldGuard,
    NoopUploadReservationReleaser, StorageHookError, StorageQuotaContributor,
    UploadReservationReleaser,
};
use achilles_perm::BoxFuture;
use sqlx::PgConnection;
use uuid::Uuid;

/// Where a new asset row comes from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AssetCreateSource {
    New,
    Duplicate { source_asset_id: Uuid },
}

/// One asset create a registered [`AssetCreateGuard`] judges before the row is inserted.
pub struct AssetCreateRequest<'a> {
    pub org_id: Uuid,
    pub kind: AssetKind,
    pub space_id: Option<Uuid>,
    pub source: AssetCreateSource,
    pub actor: &'a HookActor,
}

/// Why a guard refused a create. Non-exhaustive: later rows add refusals.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AssetCreateRefusal {
    StorageLimitReached,
}

/// Judges an asset create inside the caller's transaction, before the row exists. Refusing
/// rolls the create back as `409 conflict` (later rows refine the code).
///
/// With source `Duplicate` the guard runs before the duplicate hook takes a CRDT head. So the guard
/// takes no lock on `workspace_org_storage` or on any later row of the canonical order (the module
/// doc of `achilles_core::workspace_hooks`). It checks read-only, like `CrdtQuotaContributor`.
/// Otherwise a duplicate (org storage, then the head) and a compaction (the head, then
/// `release_pinned` on org storage) deadlock.
pub trait AssetCreateGuard: Send + Sync {
    fn check<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        req: &'a AssetCreateRequest<'a>,
    ) -> BoxFuture<'a, Result<Result<(), AssetCreateRefusal>, StorageHookError>>;
}

/// Default: allows everything, `Ok(Ok(()))`.
#[derive(Clone, Copy, Debug, Default)]
pub struct NoopAssetCreateGuard;

impl AssetCreateGuard for NoopAssetCreateGuard {
    fn check<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _req: &'a AssetCreateRequest<'a>,
    ) -> BoxFuture<'a, Result<Result<(), AssetCreateRefusal>, StorageHookError>> {
        Box::pin(async { Ok(Ok(())) })
    }
}

/// Why building a [`WorkspaceHooks`] failed.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceHooksError {
    /// Two registered duplicate hooks both handle this kind; exactly one may.
    #[error("two asset duplicate hooks handle asset kind {0:?}")]
    DuplicateKind(AssetKind),
}

/// The registered storage hooks. Built through [`WorkspaceHooksBuilder`]; the defaults are
/// no-ops, so a hooks value with nothing registered allows, copies, purges and holds nothing.
/// No kind is closed by default: boot registers the kinds it refuses to create.
#[derive(Clone)]
pub struct WorkspaceHooks {
    quota_contributors: Vec<Arc<dyn StorageQuotaContributor<PgConnection>>>,
    purge_hooks: Vec<Arc<dyn AssetPurgeHook<PgConnection>>>,
    duplicate_hooks: Vec<Arc<dyn AssetDuplicateHook<PgConnection>>>,
    legal_hold_guard: Arc<dyn LegalHoldGuard<PgConnection>>,
    reservation_releaser: Arc<dyn UploadReservationReleaser<PgConnection>>,
    asset_create_guard: Arc<dyn AssetCreateGuard>,
    storage_quota_bytes: Option<u64>,
    closed_kinds: Vec<AssetKind>,
}

impl Default for WorkspaceHooks {
    fn default() -> Self {
        Self {
            quota_contributors: Vec::new(),
            purge_hooks: Vec::new(),
            duplicate_hooks: Vec::new(),
            legal_hold_guard: Arc::new(NoopLegalHoldGuard),
            reservation_releaser: Arc::new(NoopUploadReservationReleaser),
            asset_create_guard: Arc::new(NoopAssetCreateGuard),
            storage_quota_bytes: None,
            closed_kinds: Vec::new(),
        }
    }
}

impl WorkspaceHooks {
    #[must_use]
    pub fn builder() -> WorkspaceHooksBuilder {
        WorkspaceHooksBuilder::default()
    }

    #[must_use]
    pub fn quota_contributors(&self) -> &[Arc<dyn StorageQuotaContributor<PgConnection>>] {
        &self.quota_contributors
    }

    #[must_use]
    pub fn purge_hooks(&self) -> &[Arc<dyn AssetPurgeHook<PgConnection>>] {
        &self.purge_hooks
    }

    /// The one registered duplicate hook that handles `kind`, if any.
    #[must_use]
    pub fn duplicate_hook_for(
        &self,
        kind: AssetKind,
    ) -> Option<&Arc<dyn AssetDuplicateHook<PgConnection>>> {
        self.duplicate_hooks.iter().find(|hook| hook.handles(kind))
    }

    #[must_use]
    pub fn legal_hold_guard(&self) -> &Arc<dyn LegalHoldGuard<PgConnection>> {
        &self.legal_hold_guard
    }

    #[must_use]
    pub fn reservation_releaser(&self) -> &Arc<dyn UploadReservationReleaser<PgConnection>> {
        &self.reservation_releaser
    }

    #[must_use]
    pub fn asset_create_guard(&self) -> &Arc<dyn AssetCreateGuard> {
        &self.asset_create_guard
    }

    /// The org storage quota in bytes attach and thumbnail commits judge against, when boot
    /// registered one. `None` means no limit was wired there (tests with default hooks).
    #[must_use]
    pub const fn storage_quota_bytes(&self) -> Option<u64> {
        self.storage_quota_bytes
    }

    /// The kinds no create, copy, restore or import may bring into being here.
    #[must_use]
    pub fn closed_kinds(&self) -> &[AssetKind] {
        &self.closed_kinds
    }

    /// Whether `kind` is closed here, so no new asset of it may be created.
    #[must_use]
    pub fn is_closed(&self, kind: AssetKind) -> bool {
        self.closed_kinds.contains(&kind)
    }
}

/// Builder for [`WorkspaceHooks`], with no-op defaults.
#[derive(Default)]
pub struct WorkspaceHooksBuilder {
    quota_contributors: Vec<Arc<dyn StorageQuotaContributor<PgConnection>>>,
    purge_hooks: Vec<Arc<dyn AssetPurgeHook<PgConnection>>>,
    duplicate_hooks: Vec<Arc<dyn AssetDuplicateHook<PgConnection>>>,
    legal_hold_guard: Option<Arc<dyn LegalHoldGuard<PgConnection>>>,
    reservation_releaser: Option<Arc<dyn UploadReservationReleaser<PgConnection>>>,
    asset_create_guard: Option<Arc<dyn AssetCreateGuard>>,
    storage_quota_bytes: Option<u64>,
    closed_kinds: Vec<AssetKind>,
}

impl WorkspaceHooksBuilder {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn with_quota_contributor(
        mut self,
        contributor: Arc<dyn StorageQuotaContributor<PgConnection>>,
    ) -> Self {
        self.quota_contributors.push(contributor);
        self
    }

    #[must_use]
    pub fn with_purge_hook(mut self, hook: Arc<dyn AssetPurgeHook<PgConnection>>) -> Self {
        self.purge_hooks.push(hook);
        self
    }

    #[must_use]
    pub fn with_duplicate_hook(mut self, hook: Arc<dyn AssetDuplicateHook<PgConnection>>) -> Self {
        self.duplicate_hooks.push(hook);
        self
    }

    #[must_use]
    pub fn with_legal_hold_guard(mut self, guard: Arc<dyn LegalHoldGuard<PgConnection>>) -> Self {
        self.legal_hold_guard = Some(guard);
        self
    }

    #[must_use]
    pub fn with_reservation_releaser(
        mut self,
        releaser: Arc<dyn UploadReservationReleaser<PgConnection>>,
    ) -> Self {
        self.reservation_releaser = Some(releaser);
        self
    }

    #[must_use]
    pub fn with_asset_create_guard(mut self, guard: Arc<dyn AssetCreateGuard>) -> Self {
        self.asset_create_guard = Some(guard);
        self
    }

    /// Registers the org storage quota attach and thumbnail commits judge against. Boot passes
    /// the same limit the quota guard and the asset-create guard judge with.
    #[must_use]
    pub const fn with_storage_quota_bytes(mut self, limit_bytes: u64) -> Self {
        self.storage_quota_bytes = Some(limit_bytes);
        self
    }

    /// Closes `kinds`: no create, copy, restore or import brings one into being here.
    #[must_use]
    pub fn with_closed_kinds(mut self, kinds: impl IntoIterator<Item = AssetKind>) -> Self {
        self.closed_kinds.extend(kinds);
        self
    }

    /// Builds the registry, refusing two duplicate hooks that handle the same asset kind.
    pub fn build(self) -> Result<WorkspaceHooks, WorkspaceHooksError> {
        for kind in AssetKind::ALL {
            let handling = self
                .duplicate_hooks
                .iter()
                .filter(|hook| hook.handles(kind))
                .count();
            if handling > 1 {
                return Err(WorkspaceHooksError::DuplicateKind(kind));
            }
        }
        Ok(WorkspaceHooks {
            quota_contributors: self.quota_contributors,
            purge_hooks: self.purge_hooks,
            duplicate_hooks: self.duplicate_hooks,
            legal_hold_guard: self
                .legal_hold_guard
                .unwrap_or_else(|| Arc::new(NoopLegalHoldGuard)),
            reservation_releaser: self
                .reservation_releaser
                .unwrap_or_else(|| Arc::new(NoopUploadReservationReleaser)),
            asset_create_guard: self
                .asset_create_guard
                .unwrap_or_else(|| Arc::new(NoopAssetCreateGuard)),
            storage_quota_bytes: self.storage_quota_bytes,
            closed_kinds: self.closed_kinds,
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, reason = "tests")]
mod tests {
    use super::*;

    #[test]
    fn no_kind_is_closed_by_default() {
        let hooks = WorkspaceHooks::default();
        assert!(hooks.closed_kinds().is_empty());
        for kind in AssetKind::ALL {
            assert!(!hooks.is_closed(kind), "{}", kind.as_str());
        }
        let built = WorkspaceHooks::builder().build().unwrap();
        assert!(built.closed_kinds().is_empty());
    }

    #[test]
    fn registered_closed_kinds_answer_true() {
        let hooks = WorkspaceHooks::builder()
            .with_closed_kinds([AssetKind::Doc, AssetKind::Sheet])
            .build()
            .unwrap();
        assert!(hooks.is_closed(AssetKind::Doc));
        assert!(hooks.is_closed(AssetKind::Sheet));
        assert!(!hooks.is_closed(AssetKind::Slide));
        assert!(!hooks.is_closed(AssetKind::File));
        assert!(!hooks.is_closed(AssetKind::Form));
        assert!(!hooks.is_closed(AssetKind::Base));
        assert_eq!(
            hooks.closed_kinds(),
            [AssetKind::Doc, AssetKind::Sheet].as_slice()
        );
    }
}
