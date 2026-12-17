//! The asset-create guard that refuses a new or duplicated Doc, Sheet, Slide, Form or Base when the
//! org is full. A Drive file is never refused here: attach checks the quota itself, under the org
//! row lock, so a reservation that filled the quota exactly can still attach (Decision 11).

use achilles_core::asset_kind::AssetKind;
use achilles_core::workspace_hooks::StorageHookError;
use achilles_perm::BoxFuture;
use sqlx::PgConnection;

use super::Contributors;
use super::failure::hook_failure;
use super::ledger::{read_row, used_total};
use crate::hooks::{AssetCreateGuard, AssetCreateRefusal, AssetCreateRequest};

/// Refuses `New` and `Duplicate` of every kind except `file` when the org's used bytes reach its
/// limit. A duplicate of a Doc writes new snapshot bytes, so it is refused too. Registered in
/// `WorkspaceHooks` at boot.
pub struct QuotaAssetCreateGuard {
    limit_bytes: u64,
    contributors: Contributors,
}

impl QuotaAssetCreateGuard {
    /// A guard for an org quota of `limit_bytes`, counting `contributors` as well as the ledger.
    #[must_use]
    pub fn new(limit_bytes: u64, contributors: Contributors) -> Self {
        Self {
            limit_bytes,
            contributors,
        }
    }
}

impl AssetCreateGuard for QuotaAssetCreateGuard {
    fn check<'a>(
        &'a self,
        conn: &'a mut PgConnection,
        req: &'a AssetCreateRequest<'a>,
    ) -> BoxFuture<'a, Result<Result<(), AssetCreateRefusal>, StorageHookError>> {
        Box::pin(async move {
            if req.kind == AssetKind::File {
                return Ok(Ok(()));
            }
            // No row lock: a create that only reads the ledger must not queue behind an upload.
            let storage = read_row(conn, req.org_id).await.map_err(hook_failure)?;
            let used = used_total(conn, req.org_id, &storage, &self.contributors).await?;
            if used >= self.limit_bytes {
                return Ok(Err(AssetCreateRefusal::StorageLimitReached));
            }
            Ok(Ok(()))
        })
    }
}
