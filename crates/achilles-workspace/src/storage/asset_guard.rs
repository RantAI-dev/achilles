//! The asset-create guard that refuses a new or duplicated Doc, Sheet, Slide, Form or Base when the
//! org is full. W4-2c slice A stub.

use achilles_core::workspace_hooks::StorageHookError;
use achilles_perm::BoxFuture;
use sqlx::PgConnection;

use super::Contributors;
use crate::hooks::{AssetCreateGuard, AssetCreateRefusal, AssetCreateRequest};

/// Refuses `New` and `Duplicate` of every kind except `file` when the org's used bytes reach its
/// limit. Registered in `WorkspaceHooks` at boot.
pub struct QuotaAssetCreateGuard;

impl QuotaAssetCreateGuard {
    /// A guard for an org quota of `limit_bytes`, counting `contributors` as well as the ledger.
    #[must_use]
    pub fn new(_limit_bytes: u64, _contributors: Contributors) -> Self {
        unimplemented!("W4-2c slice A")
    }
}

impl AssetCreateGuard for QuotaAssetCreateGuard {
    fn check<'a>(
        &'a self,
        _conn: &'a mut PgConnection,
        _req: &'a AssetCreateRequest<'a>,
    ) -> BoxFuture<'a, Result<Result<(), AssetCreateRefusal>, StorageHookError>> {
        unimplemented!("W4-2c slice A")
    }
}
